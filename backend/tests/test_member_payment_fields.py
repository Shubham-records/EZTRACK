"""Tests for derived LastPaymentAmount / LastPaymentDate on single-member endpoints."""

from datetime import date, timedelta
from decimal import Decimal
from uuid import UUID

from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, make_csrf_headers, set_rls_gym
from models import Invoice


async def test_member_admission_and_renewal_populate_payment_fields(
    client: AsyncClient, gym_a: GymContext
):
    today = date.today()
    today_str = today.strftime("%d/%m/%Y")
    headers = make_csrf_headers(gym_a.owner_token)

    create_resp = await client.post(
        "/api/members/",
        headers=headers,
        json={
            "Name": "Payment Test Member",
            "Mobile": "+919876543210",
            "Gender": "Male",
            "PlanType": "Gym",
            "PlanPeriod": "1 Month",
            "DateOfJoining": today_str,
            "NextDuedate": (today + timedelta(days=30)).strftime("%d/%m/%Y"),
            "LastPaymentAmount": 1500,
            "LastPaymentDate": today_str,
            "paidAmount": 1500,
            "paymentMode": "CASH",
        },
    )
    assert create_resp.status_code == 201, create_resp.text
    created = create_resp.json()
    assert created["invoiceCreated"] is True
    assert created["LastPaymentAmount"] == 1500
    assert created["LastPaymentDate"] == today_str

    member_id = created["id"]
    receipt_number = created["MembershipReceiptnumber"]

    detail_resp = await client.get(
        f"/api/members/{member_id}",
        headers=gym_a.owner_headers,
    )
    assert detail_resp.status_code == 200, detail_resp.text
    detail = detail_resp.json()
    assert detail["LastPaymentAmount"] == 1500
    assert detail["LastPaymentDate"] == today_str

    by_receipt_resp = await client.get(
        f"/api/members/client/{receipt_number}",
        headers=gym_a.owner_headers,
    )
    assert by_receipt_resp.status_code == 200, by_receipt_resp.text
    by_receipt = by_receipt_resp.json()
    assert by_receipt["LastPaymentAmount"] == 1500
    assert by_receipt["LastPaymentDate"] == today_str

    renew_resp = await client.post(
        "/api/members/renewal",
        headers=headers,
        json={
            "Name": "Payment Test Member",
            "MembershipReceiptnumber": receipt_number,
            "PlanType": "Gym",
            "PlanPeriod": "1 Month",
            "NextDuedate": (today + timedelta(days=60)).strftime("%d/%m/%Y"),
            "LastPaymentAmount": 2000,
            "LastPaymentDate": today_str,
            "paidAmount": 2000,
            "paymentMode": "CASH",
        },
    )
    assert renew_resp.status_code == 200, renew_resp.text
    renewed = renew_resp.json()
    assert renewed["invoiceCreated"] is True
    assert renewed["LastPaymentAmount"] == 2000
    assert renewed["LastPaymentDate"] == today_str

    detail_after_resp = await client.get(
        f"/api/members/{member_id}",
        headers=gym_a.owner_headers,
    )
    assert detail_after_resp.status_code == 200, detail_after_resp.text
    detail_after = detail_after_resp.json()
    assert detail_after["LastPaymentAmount"] == 2000
    assert detail_after["LastPaymentDate"] == today_str


async def test_backdated_renewal_returns_its_own_invoice(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    """The bill receipt uses latestInvoiceId, so it must be the bill that was just made."""
    today = date.today()
    headers = make_csrf_headers(gym_a.owner_token)
    bill = {
        "Name": "Backdated Renewal Member",
        "PlanType": "Gym",
        "PlanPeriod": "1 Month",
        "NextDuedate": (today + timedelta(days=30)).strftime("%d/%m/%Y"),
        "paymentMode": "CASH",
    }
    created = await client.post(
        "/api/members/",
        headers=headers,
        json={
            **bill,
            "Mobile": "+919876543212",
            "DateOfJoining": today.strftime("%d/%m/%Y"),
            "LastPaymentAmount": 1500,
            "LastPaymentDate": today.strftime("%d/%m/%Y"),
            "paidAmount": 1500,
        },
    )
    assert created.status_code == 201, created.text

    renewed = await client.post(
        "/api/members/renewal",
        headers=headers,
        json={
            **bill,
            "MembershipReceiptnumber": created.json()["MembershipReceiptnumber"],
            "LastPaymentAmount": 2000,
            "LastPaymentDate": (today - timedelta(days=1)).strftime("%d/%m/%Y"),
            "paidAmount": 2000,
        },
    )
    assert renewed.status_code == 200, renewed.text

    await set_rls_gym(db_session, gym_a.id)
    renewal_id = (
        await db_session.execute(
            select(Invoice.id).where(
                Invoice.memberId == UUID(created.json()["id"]), Invoice.total == 2000
            )
        )
    ).scalar_one()
    assert renewed.json()["latestInvoiceId"] == str(renewal_id)
    assert renewed.json()["LastPaymentAmount"] == 2000


async def test_member_detail_excludes_soft_deleted_invoices(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    today = date.today()
    today_str = today.strftime("%d/%m/%Y")
    headers = make_csrf_headers(gym_a.owner_token)

    create_resp = await client.post(
        "/api/members/",
        headers=headers,
        json={
            "Name": "No Active Invoice Member",
            "Mobile": "+919876543211",
            "PlanType": "Gym",
            "PlanPeriod": "1 Month",
            "DateOfJoining": today_str,
            "NextDuedate": (today + timedelta(days=30)).strftime("%d/%m/%Y"),
        },
    )
    assert create_resp.status_code == 201, create_resp.text
    created = create_resp.json()
    assert created["invoiceCreated"] is False
    member_id = created["id"]

    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        Invoice(
            gymId=UUID(gym_a.id),
            memberId=UUID(member_id),
            customerName="No Active Invoice Member",
            invoiceDate=today,
            subTotal=Decimal("999.00"),
            total=Decimal("999.00"),
            paidAmount=Decimal("999.00"),
            status="PAID",
            paymentMode="CASH",
            isDeleted=True,
        )
    )
    await db_session.commit()

    detail_resp = await client.get(
        f"/api/members/{member_id}",
        headers=gym_a.owner_headers,
    )
    assert detail_resp.status_code == 200, detail_resp.text
    detail = detail_resp.json()
    assert detail["LastPaymentAmount"] is None
    assert detail["LastPaymentDate"] is None
