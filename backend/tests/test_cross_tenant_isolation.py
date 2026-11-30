"""Cross-tenant isolation tests (A2 RLS-removal gate).

Verifies that Gym B tokens cannot read, list, or mutate Gym A's members,
invoices, proteins (including lots), expenses, or staff accounts.
"""

from datetime import date
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, make_csrf_headers, set_rls_gym
from models import (
    Expense,
    Invoice,
    InvoiceLineItem,
    Member,
    PaymentEvent,
    ProteinLot,
    ProteinStock,
    User,
)

_DUMMY_PNG = ("test.png", b"\x89PNG\r\n\x1a\n", "image/png")


@pytest.fixture
async def gym_a_data(db_session: AsyncSession, gym_a: GymContext) -> dict[str, str]:
    """Seed one member, invoice, protein (+ lot), and expense under Gym A."""
    gid = UUID(gym_a.id)
    bid = UUID(gym_a.branch_id)
    await set_rls_gym(db_session, gym_a.id)

    member_id = uuid4()
    member = Member(
        id=member_id,
        gymId=gid,
        Name="Gym A Member",
        MembershipReceiptnumber=1001,
        Mobile="+919876543210",
        branchId=bid,
        status_computed="Active",
        isDeleted=False,
    )
    db_session.add(member)
    await db_session.flush()

    invoice_id = uuid4()
    invoice = Invoice(
        id=invoice_id,
        gymId=gid,
        memberId=member_id,
        customerName="Gym A Member",
        subTotal=1500,
        total=1500,
        paidAmount=500,
        status="PARTIAL",
        paymentMode="CASH",
        branchId=bid,
        isDeleted=False,
    )
    db_session.add(invoice)
    await db_session.flush()
    db_session.add(
        InvoiceLineItem(
            invoiceId=invoice_id,
            description="Monthly Membership",
            quantity=1,
            rate=1500,
            amount=1500,
        )
    )
    db_session.add(
        PaymentEvent(
            invoiceId=invoice_id,
            amount=500,
            paymentMode="CASH",
            recordedBy=gym_a.owner_username,
        )
    )

    protein_id = uuid4()
    protein = ProteinStock(
        id=protein_id,
        gymId=gid,
        Brand="GymABrand",
        ProductName="Whey Isolate A",
        Quantity=10,
        MRPPrice=3000,
        LandingPrice=2000,
        SellingPrice=2500,
        branchId=bid,
        isDeleted=False,
    )
    db_session.add(protein)
    await db_session.flush()

    lot_id = uuid4()
    lot = ProteinLot(
        id=lot_id,
        gymId=gid,
        proteinId=protein_id,
        lotNumber="LOT-A-1",
        quantity=10,
        isDeleted=False,
    )
    db_session.add(lot)

    expense_id = uuid4()
    expense = Expense(
        id=expense_id,
        gymId=gid,
        category="Rent",
        description="Gym A Rent",
        amount=10000,
        date=date.today(),
        paymentMode="CASH",
        entryType="EXPENSE",
        branchId=bid,
        isDeleted=False,
    )
    db_session.add(expense)
    await db_session.commit()

    return {
        "member_id": str(member_id),
        "member_receipt": "1001",
        "invoice_id": str(invoice_id),
        "protein_id": str(protein_id),
        "lot_id": str(lot_id),
        "expense_id": str(expense_id),
        "staff_id": gym_a.staff_id,
        "inactive_staff_id": gym_a.inactive_staff_id,
    }


# ---------------------------------------------------------------------------
# Members
# ---------------------------------------------------------------------------
async def test_members_list_excludes_other_gym(
    client: AsyncClient, gym_b: GymContext, gym_a_data: dict[str, str]
):
    resp = await client.get("/api/members", headers=gym_b.owner_headers)
    assert resp.status_code == 200
    ids = {item["id"] for item in resp.json()["data"]}
    assert gym_a_data["member_id"] not in ids


@pytest.mark.parametrize(
    "method,path_template,body",
    [
        ("GET", "/api/members/{member_id}", None),
        ("GET", "/api/members/client/{member_receipt}", None),
        ("GET", "/api/members/{member_id}/image", None),
        ("PUT", "/api/members/{member_id}", {"Name": "Tampered"}),
        ("PATCH", "/api/members/{member_id}", {"Name": "Tampered"}),
        ("DELETE", "/api/members/{member_id}/image", None),
    ],
)
async def test_members_detail_and_mutate_return_404(
    client: AsyncClient,
    gym_b: GymContext,
    gym_a_data: dict[str, str],
    method: str,
    path_template: str,
    body: dict | None,
):
    path = path_template.format(**gym_a_data)
    headers = (
        gym_b.owner_headers
        if method == "GET"
        else make_csrf_headers(gym_b.owner_token)
    )
    resp = await client.request(method, path, headers=headers, json=body)
    assert resp.status_code == 404


async def test_members_image_upload_returns_404(
    client: AsyncClient, gym_b: GymContext, gym_a_data: dict[str, str]
):
    resp = await client.post(
        f"/api/members/{gym_a_data['member_id']}/image",
        headers=make_csrf_headers(gym_b.owner_token),
        files={"file": _DUMMY_PNG},
    )
    assert resp.status_code == 404


async def test_members_bulk_delete_and_update_ignore_other_gym(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
    gym_b: GymContext,
    gym_a_data: dict[str, str],
):
    headers = make_csrf_headers(gym_b.owner_token)

    del_resp = await client.post(
        "/api/members/bulk-delete",
        headers=headers,
        json={"ids": [gym_a_data["member_id"]]},
    )
    assert del_resp.status_code == 200
    assert del_resp.json()["count"] == 0

    upd_resp = await client.post(
        "/api/members/bulk-update",
        headers=headers,
        json={"members": [{"id": gym_a_data["member_id"], "Name": "Hacked"}]},
    )
    assert upd_resp.status_code == 200
    assert upd_resp.json()["count"] == 0

    await set_rls_gym(db_session, gym_a.id)
    row = (
        await db_session.execute(
            select(Member).where(Member.id == UUID(gym_a_data["member_id"]))
        )
    ).scalar_one()
    assert row.isDeleted is False
    assert row.Name == "Gym A Member"


# ---------------------------------------------------------------------------
# Invoices (and Pending)
# ---------------------------------------------------------------------------
async def test_invoices_list_excludes_other_gym(
    client: AsyncClient, gym_b: GymContext, gym_a_data: dict[str, str]
):
    resp = await client.get("/api/invoices", headers=gym_b.owner_headers)
    assert resp.status_code == 200
    ids = {item["id"] for item in resp.json()["data"]}
    assert gym_a_data["invoice_id"] not in ids

    pending_resp = await client.get(
        "/api/invoices/pending", headers=gym_b.owner_headers
    )
    assert pending_resp.status_code == 200
    pending_ids = {item["id"] for item in pending_resp.json()}
    assert gym_a_data["invoice_id"] not in pending_ids


@pytest.mark.parametrize(
    "method,path_template,body",
    [
        ("GET", "/api/invoices/{invoice_id}", None),
        ("GET", "/api/invoices/{invoice_id}/payment-history", None),
        ("GET", "/api/invoices/pending/{invoice_id}", None),
        ("GET", "/api/invoices/pending/{invoice_id}/whatsapp-link", None),
        (
            "PATCH",
            "/api/invoices/update",
            {"id": "{invoice_id}", "customerName": "Tampered"},
        ),
        ("DELETE", "/api/invoices/{invoice_id}", None),
        (
            "POST",
            "/api/invoices/{invoice_id}/pay",
            {"amount": 100, "paymentMode": "CASH"},
        ),
        (
            "POST",
            "/api/invoices/pending/{invoice_id}/pay",
            {"amount": 100, "paymentMode": "CASH"},
        ),
    ],
)
async def test_invoices_detail_and_mutate_return_404(
    client: AsyncClient,
    gym_b: GymContext,
    gym_a_data: dict[str, str],
    method: str,
    path_template: str,
    body: dict | None,
):
    path = path_template.format(**gym_a_data)
    payload = (
        {
            k: (v.format(**gym_a_data) if isinstance(v, str) else v)
            for k, v in body.items()
        }
        if body
        else None
    )
    headers = (
        gym_b.owner_headers
        if method == "GET"
        else make_csrf_headers(gym_b.owner_token)
    )
    resp = await client.request(method, path, headers=headers, json=payload)
    assert resp.status_code == 404


async def test_create_invoice_with_other_gym_member_id_returns_404(
    client: AsyncClient, gym_b: GymContext, gym_a_data: dict[str, str]
):
    """W2 leak check: creating an invoice referencing Gym A's memberId must return 404, not 403."""
    resp = await client.post(
        "/api/invoices",
        headers=make_csrf_headers(gym_b.owner_token),
        json={
            "memberId": gym_a_data["member_id"],
            "customerName": "Cross Tenant",
            "items": [
                {"description": "Plan", "quantity": 1, "rate": 500, "amount": 500}
            ],
            "status": "PAID",
            "paymentMode": "CASH",
        },
    )
    assert resp.status_code == 404


async def test_invoices_bulk_delete_ignores_other_gym(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
    gym_b: GymContext,
    gym_a_data: dict[str, str],
):
    resp = await client.post(
        "/api/invoices/bulk-delete",
        headers=make_csrf_headers(gym_b.owner_token),
        json={"ids": [gym_a_data["invoice_id"]]},
    )
    assert resp.status_code == 200
    assert resp.json()["count"] == 0

    await set_rls_gym(db_session, gym_a.id)
    row = (
        await db_session.execute(
            select(Invoice).where(Invoice.id == UUID(gym_a_data["invoice_id"]))
        )
    ).scalar_one()
    assert row.isDeleted is False


# ---------------------------------------------------------------------------
# Proteins & Lots
# ---------------------------------------------------------------------------
async def test_proteins_list_excludes_other_gym(
    client: AsyncClient, gym_b: GymContext, gym_a_data: dict[str, str]
):
    resp = await client.get("/api/proteins", headers=gym_b.owner_headers)
    assert resp.status_code == 200
    ids = {item["id"] for item in resp.json()["data"]}
    assert gym_a_data["protein_id"] not in ids


@pytest.mark.parametrize(
    "method,path_template,body",
    [
        ("GET", "/api/proteins/{protein_id}", None),
        ("GET", "/api/proteins/{protein_id}/image", None),
        ("GET", "/api/proteins/{protein_id}/lots", None),
        ("PUT", "/api/proteins/{protein_id}", {"Brand": "Tampered"}),
        ("DELETE", "/api/proteins/{protein_id}", None),
        ("DELETE", "/api/proteins/{protein_id}/image", None),
        (
            "POST",
            "/api/proteins/{protein_id}/adjust-stock",
            {"adjustment": -5, "reason": "hack"},
        ),
        ("POST", "/api/proteins/{protein_id}/lots", {"quantity": 5}),
        ("PUT", "/api/proteins/lots/{lot_id}", {"quantity": 2}),
        ("DELETE", "/api/proteins/lots/{lot_id}", None),
    ],
)
async def test_proteins_detail_and_mutate_return_404(
    client: AsyncClient,
    gym_b: GymContext,
    gym_a_data: dict[str, str],
    method: str,
    path_template: str,
    body: dict | None,
):
    path = path_template.format(**gym_a_data)
    headers = (
        gym_b.owner_headers
        if method == "GET"
        else make_csrf_headers(gym_b.owner_token)
    )
    resp = await client.request(method, path, headers=headers, json=body)
    assert resp.status_code == 404


async def test_proteins_image_upload_returns_404(
    client: AsyncClient, gym_b: GymContext, gym_a_data: dict[str, str]
):
    resp = await client.post(
        f"/api/proteins/{gym_a_data['protein_id']}/image",
        headers=make_csrf_headers(gym_b.owner_token),
        files={"file": _DUMMY_PNG},
    )
    assert resp.status_code == 404


async def test_proteins_bulk_delete_ignores_other_gym(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
    gym_b: GymContext,
    gym_a_data: dict[str, str],
):
    resp = await client.post(
        "/api/proteins/bulk-delete",
        headers=make_csrf_headers(gym_b.owner_token),
        json={"ids": [gym_a_data["protein_id"]]},
    )
    assert resp.status_code == 200
    assert resp.json()["count"] == 0

    await set_rls_gym(db_session, gym_a.id)
    row = (
        await db_session.execute(
            select(ProteinStock).where(
                ProteinStock.id == UUID(gym_a_data["protein_id"])
            )
        )
    ).scalar_one()
    assert row.isDeleted is False


# ---------------------------------------------------------------------------
# Expenses
# ---------------------------------------------------------------------------
async def test_expenses_list_excludes_other_gym(
    client: AsyncClient, gym_b: GymContext, gym_a_data: dict[str, str]
):
    resp = await client.get("/api/expenses", headers=gym_b.owner_headers)
    assert resp.status_code == 200
    ids = {item["id"] for item in resp.json()["data"]}
    assert gym_a_data["expense_id"] not in ids


@pytest.mark.parametrize(
    "method,path_template,body",
    [
        ("GET", "/api/expenses/{expense_id}/receipt", None),
        ("PUT", "/api/expenses/{expense_id}", {"amount": 1.0}),
        ("DELETE", "/api/expenses/{expense_id}", None),
    ],
)
async def test_expenses_detail_and_mutate_return_404(
    client: AsyncClient,
    gym_b: GymContext,
    gym_a_data: dict[str, str],
    method: str,
    path_template: str,
    body: dict | None,
):
    path = path_template.format(**gym_a_data)
    headers = (
        gym_b.owner_headers
        if method == "GET"
        else make_csrf_headers(gym_b.owner_token)
    )
    resp = await client.request(method, path, headers=headers, json=body)
    assert resp.status_code == 404


async def test_expenses_receipt_upload_returns_404(
    client: AsyncClient, gym_b: GymContext, gym_a_data: dict[str, str]
):
    resp = await client.post(
        f"/api/expenses/{gym_a_data['expense_id']}/receipt",
        headers=make_csrf_headers(gym_b.owner_token),
        files={"file": _DUMMY_PNG},
    )
    assert resp.status_code == 404


async def test_expenses_bulk_delete_ignores_other_gym(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
    gym_b: GymContext,
    gym_a_data: dict[str, str],
):
    resp = await client.post(
        "/api/expenses/bulk-delete",
        headers=make_csrf_headers(gym_b.owner_token),
        json={"ids": [gym_a_data["expense_id"]]},
    )
    assert resp.status_code == 200
    assert resp.json()["count"] == 0

    await set_rls_gym(db_session, gym_a.id)
    row = (
        await db_session.execute(
            select(Expense).where(Expense.id == UUID(gym_a_data["expense_id"]))
        )
    ).scalar_one()
    assert row.isDeleted is False


# ---------------------------------------------------------------------------
# Staff
# ---------------------------------------------------------------------------
async def test_staff_list_excludes_other_gym(
    client: AsyncClient, gym_b: GymContext, gym_a_data: dict[str, str]
):
    for archived in ("false", "true"):
        resp = await client.get(
            f"/api/staff?archived={archived}", headers=gym_b.owner_headers
        )
        assert resp.status_code == 200
        ids = {item["id"] for item in resp.json()}
        assert gym_a_data["staff_id"] not in ids
        assert gym_a_data["inactive_staff_id"] not in ids


@pytest.mark.parametrize(
    "method,path_template,body",
    [
        ("PUT", "/api/staff/{staff_id}", {"fullName": "Tampered"}),
        ("DELETE", "/api/staff/{staff_id}", None),
        ("POST", "/api/staff/{inactive_staff_id}/restore", None),
        ("DELETE", "/api/staff/{staff_id}/photo", None),
        ("DELETE", "/api/staff/{staff_id}/document", None),
    ],
)
async def test_staff_mutate_returns_404(
    client: AsyncClient,
    gym_b: GymContext,
    gym_a_data: dict[str, str],
    method: str,
    path_template: str,
    body: dict | None,
):
    path = path_template.format(**gym_a_data)
    resp = await client.request(
        method, path, headers=make_csrf_headers(gym_b.owner_token), json=body
    )
    assert resp.status_code == 404


@pytest.mark.parametrize("suffix", ["photo", "document"])
async def test_staff_file_uploads_return_404(
    client: AsyncClient,
    gym_b: GymContext,
    gym_a_data: dict[str, str],
    suffix: str,
):
    resp = await client.post(
        f"/api/staff/{gym_a_data['staff_id']}/{suffix}",
        headers=make_csrf_headers(gym_b.owner_token),
        files={"file": _DUMMY_PNG},
    )
    assert resp.status_code == 404


async def test_staff_bulk_delete_ignores_other_gym(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
    gym_b: GymContext,
    gym_a_data: dict[str, str],
):
    resp = await client.post(
        "/api/staff/bulk-delete",
        headers=make_csrf_headers(gym_b.owner_token),
        json={"ids": [gym_a_data["staff_id"]]},
    )
    assert resp.status_code == 200
    assert resp.json()["count"] == 0

    await set_rls_gym(db_session, gym_a.id)
    row = (
        await db_session.execute(
            select(User).where(User.id == UUID(gym_a_data["staff_id"]))
        )
    ).scalar_one()
    assert row.isActive is True
