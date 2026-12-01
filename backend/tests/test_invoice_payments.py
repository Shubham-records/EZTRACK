"""Regression tests for invoice & pending-balance payment Decimal handling."""

from datetime import datetime, timezone
from decimal import Decimal
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, make_csrf_headers, set_rls_gym
from models import Invoice
from routers.invoices import map_invoice_response


async def test_pending_balance_partial_then_full_payment(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
):
    headers = make_csrf_headers(gym_a.owner_token)

    # 1. Create a pending balance
    create_resp = await client.post(
        "/api/invoices/pending",
        headers=headers,
        json={
            "entityType": "external",
            "entityName": "John Pending",
            "amount": 1500.50,
            "notes": "Equipment balance",
        },
    )
    assert create_resp.status_code == 200, create_resp.text
    created = create_resp.json()
    pending_id = created["id"]
    assert created["status"] == "pending"
    assert created["amount"] == pytest.approx(1500.50)
    assert created["paidAmount"] == pytest.approx(0.0)

    # 2. Pay part of it via /api/invoices/pending/{id}/pay
    part_resp = await client.post(
        f"/api/invoices/pending/{pending_id}/pay",
        headers=headers,
        json={"amount": 500.25, "paymentMode": "UPI", "notes": "First installment"},
    )
    assert part_resp.status_code == 200, part_resp.text
    part_body = part_resp.json()
    assert part_body["status"] == "PARTIAL"
    assert part_body["total"] == pytest.approx(1500.50)
    assert part_body["paidAmount"] == pytest.approx(500.25)
    assert part_body["balance"] == pytest.approx(1000.25)

    # 3. Pay the rest via /api/invoices/pending/{id}/pay
    rest_resp = await client.post(
        f"/api/invoices/pending/{pending_id}/pay",
        headers=headers,
        json={"amount": 1000.25, "paymentMode": "CASH", "notes": "Final settlement"},
    )
    assert rest_resp.status_code == 200, rest_resp.text
    rest_body = rest_resp.json()
    assert rest_body["status"] == "PAID"
    assert rest_body["total"] == pytest.approx(1500.50)
    assert rest_body["paidAmount"] == pytest.approx(1500.50)
    assert rest_body["balance"] == pytest.approx(0.0)

    # Verify DB persisted values remain Decimal and match
    await set_rls_gym(db_session, gym_a.id)
    inv_row = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(pending_id)))
    ).scalar_one()
    assert isinstance(inv_row.paidAmount, Decimal)
    assert inv_row.paidAmount == Decimal("1500.50")
    assert inv_row.status == "PAID"

    # Payment history reflects both payments
    hist_resp = await client.get(
        f"/api/invoices/{pending_id}/payment-history",
        headers=gym_a.owner_headers,
    )
    assert hist_resp.status_code == 200, hist_resp.text
    history = hist_resp.json()
    assert len(history) == 2
    assert [h["amount"] for h in history] == pytest.approx([500.25, 1000.25])


async def test_normal_invoice_partial_payment(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
):
    headers = make_csrf_headers(gym_a.owner_token)

    # 1. Create a normal invoice in PENDING status
    create_resp = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Jane Customer",
            "items": [
                {"description": "Annual Plan", "quantity": 1, "rate": 2000.0, "amount": 2000.0}
            ],
            "status": "PENDING",
            "paymentMode": "CASH",
        },
    )
    assert create_resp.status_code == 201, create_resp.text
    created = create_resp.json()
    invoice_id = created["id"]
    assert created["status"] == "PENDING"
    assert created["paidAmount"] == pytest.approx(0.0)
    assert created["balance"] == pytest.approx(2000.0)

    # 2. Pay it partially via /api/invoices/{id}/pay
    pay_resp = await client.post(
        f"/api/invoices/{invoice_id}/pay",
        headers=headers,
        json={"amount": 750.50, "paymentMode": "CARD", "notes": "Partial card payment"},
    )
    assert pay_resp.status_code == 200, pay_resp.text
    pay_body = pay_resp.json()
    assert pay_body["status"] == "PARTIAL"
    assert pay_body["total"] == pytest.approx(2000.0)
    assert pay_body["paidAmount"] == pytest.approx(750.50)
    assert pay_body["balance"] == pytest.approx(1249.50)

    # Verify DB state and dashboard stats / payment reconciliation
    await set_rls_gym(db_session, gym_a.id)
    inv_row = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(invoice_id)))
    ).scalar_one()
    assert isinstance(inv_row.paidAmount, Decimal)
    assert inv_row.paidAmount == Decimal("750.50")

    stats_resp = await client.get("/api/dashboard/stats", headers=gym_a.owner_headers)
    assert stats_resp.status_code == 200, stats_resp.text
    assert stats_resp.json()["pendingBalance"] == pytest.approx(1249.50)

    reconcile_resp = await client.post(
        "/api/dashboard/reconcile-payments",
        headers=headers,
    )
    assert reconcile_resp.status_code == 200, reconcile_resp.text
    assert reconcile_resp.json()["corrected"] == 0


def test_map_invoice_response_handles_mixed_decimal_and_float():
    now = datetime.now(timezone.utc)
    base = dict(
        id=uuid4(),
        gymId=uuid4(),
        memberId=None,
        customerName="Mixed Types",
        customerPhone=None,
        invoiceDate=now.date(),
        dueDate=None,
        subTotal=Decimal("1500.00"),
        tax=Decimal("0.00"),
        discount=Decimal("0.00"),
        status="PARTIAL",
        paymentMode="CASH",
        termsAndConditions=None,
        createdAt=now,
        updatedAt=now,
        lastEditedBy="owner",
        editReason="Other",
        lineItems=[],
    )

    # Decimal total with float paidAmount (the exact QA crash scenario)
    res1 = map_invoice_response(SimpleNamespace(**base, total=Decimal("1500.00"), paidAmount=500.25))
    assert res1["paidAmount"] == pytest.approx(500.25)
    assert res1["balance"] == pytest.approx(999.75)

    # float total with Decimal paidAmount
    res2 = map_invoice_response(SimpleNamespace(**base, total=1000.0, paidAmount=Decimal("250.50")))
    assert res2["paidAmount"] == pytest.approx(250.50)
    assert res2["balance"] == pytest.approx(749.50)

    # None paidAmount
    res3 = map_invoice_response(SimpleNamespace(**base, total=Decimal("800.00"), paidAmount=None))
    assert res3["paidAmount"] == pytest.approx(0.0)
    assert res3["balance"] == pytest.approx(800.0)


async def test_overpayment_allowed_and_already_paid_rejected(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
):
    headers = make_csrf_headers(gym_a.owner_token)
    create_resp = await client.post(
        "/api/invoices/pending",
        headers=headers,
        json={"entityType": "external", "entityName": "Over Payer", "amount": 1000.0},
    )
    assert create_resp.status_code == 200, create_resp.text
    pending_id = create_resp.json()["id"]

    # Partial payment first so remaining balance (750.0) differs from invoice total (1000.0)
    part = await client.post(
        f"/api/invoices/pending/{pending_id}/pay",
        headers=headers,
        json={"amount": 250.0, "paymentMode": "CASH"},
    )
    assert part.status_code == 200, part.text

    # Paying more than the remaining balance succeeds and records the amount as typed
    over = await client.post(
        f"/api/invoices/pending/{pending_id}/pay",
        headers=headers,
        json={"amount": 1200.0, "paymentMode": "CASH"},
    )
    assert over.status_code == 200, over.text
    over_body = over.json()
    assert over_body["status"] == "PAID"
    assert over_body["paidAmount"] == pytest.approx(1000.0)
    assert over_body["balance"] == pytest.approx(0.0)

    # Paying again on an already fully paid invoice returns 409 and leaves paidAmount unchanged
    again = await client.post(
        f"/api/invoices/{pending_id}/pay",
        headers=headers,
        json={"amount": 10.0, "paymentMode": "CASH"},
    )
    assert again.status_code == 409, again.text
    assert "already fully paid" in again.json()["detail"]

    await set_rls_gym(db_session, gym_a.id)
    inv_row = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(pending_id)))
    ).scalar_one()
    assert inv_row.paidAmount == Decimal("1000.00")
    assert inv_row.status == "PAID"
    hist = await client.get(
        f"/api/invoices/{pending_id}/payment-history", headers=gym_a.owner_headers
    )
    assert hist.status_code == 200, hist.text
    history = hist.json()
    assert len(history) == 2
    assert [h["amount"] for h in history] == pytest.approx([250.0, 1200.0])


async def test_payment_replay_with_same_idempotency_key_applies_once(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
):
    headers = {**make_csrf_headers(gym_a.owner_token), "Idempotency-Key": str(uuid4())}
    create_resp = await client.post(
        "/api/invoices/pending",
        headers=make_csrf_headers(gym_a.owner_token),
        json={"entityType": "external", "entityName": "Replay", "amount": 800.0},
    )
    assert create_resp.status_code == 200, create_resp.text
    pending_id = create_resp.json()["id"]

    body = {"amount": 300.0, "paymentMode": "UPI"}
    first = await client.post(f"/api/invoices/pending/{pending_id}/pay", headers=headers, json=body)
    assert first.status_code == 200, first.text
    second = await client.post(f"/api/invoices/pending/{pending_id}/pay", headers=headers, json=body)
    assert second.status_code == 200, second.text
    assert second.json()["paidAmount"] == pytest.approx(300.0)

    await set_rls_gym(db_session, gym_a.id)
    inv_row = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(pending_id)))
    ).scalar_one()
    assert inv_row.paidAmount == Decimal("300.00")
