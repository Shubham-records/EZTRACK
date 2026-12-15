"""Tests for membership invoice fee labels, plan descriptions, and discount math."""

from decimal import Decimal
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from conftest import GymContext, make_csrf_headers, set_rls_gym
from models import Invoice, Member
from services.invoice_service import create_membership_invoice


async def _seed_member(db: AsyncSession, gym: GymContext, receipt_no: int = 101) -> Member:
    await set_rls_gym(db, gym.id)
    member = Member(
        id=uuid4(),
        gymId=UUID(gym.id),
        Name="Test Member",
        MembershipReceiptnumber=receipt_no,
        Mobile="+919876543210",
        branchId=UUID(gym.branch_id),
        isDeleted=False,
    )
    db.add(member)
    await db.flush()
    return member


async def test_admission_fee_label_and_plan_description(
    db_session: AsyncSession,
    gym_a: GymContext,
):
    member = await _seed_member(db_session, gym_a, receipt_no=201)
    inv = await create_membership_invoice(
        db=db_session,
        gym_id=gym_a.id,
        gym_username=gym_a.owner_username,
        member_id=str(member.id),
        member_name=member.Name,
        plan_type="Gym & Cardio",
        plan_period="Monthly",
        last_payment_amount=Decimal("2000.00"),
        paid_amount=Decimal("2000.00"),
        payment_mode="CASH",
        admission_price=Decimal("500.00"),
        invoice_type="New Admission",
    )
    await db_session.commit()

    res = await db_session.execute(
        select(Invoice)
        .options(selectinload(Invoice.lineItems))
        .where(Invoice.id == inv.id)
    )
    saved = res.scalar_one()
    descs = [li.description for li in saved.lineItems]
    assert "Gym & Cardio - Monthly" in descs
    assert "Admission Fee" in descs
    assert "Re-admission Fee" not in descs
    assert saved.discount == Decimal("0.00")
    assert sum(li.amount for li in saved.lineItems) == saved.total == Decimal("2000.00")


@pytest.mark.parametrize("inv_type", ["Re-admission", "Re-Admission"])
async def test_readmission_fee_label_and_plan_description(
    db_session: AsyncSession,
    gym_a: GymContext,
    inv_type: str,
):
    member = await _seed_member(db_session, gym_a, receipt_no=202)
    inv = await create_membership_invoice(
        db=db_session,
        gym_id=gym_a.id,
        gym_username=gym_a.owner_username,
        member_id=str(member.id),
        member_name=member.Name,
        plan_type="Gym",
        plan_period="Yearly",
        last_payment_amount=Decimal("6300.00"),
        paid_amount=Decimal("6300.00"),
        payment_mode="UPI",
        admission_price=Decimal("300.00"),
        invoice_type=inv_type,
    )
    await db_session.commit()

    res = await db_session.execute(
        select(Invoice)
        .options(selectinload(Invoice.lineItems))
        .where(Invoice.id == inv.id)
    )
    saved = res.scalar_one()
    by_desc = {li.description: li.amount for li in saved.lineItems}
    assert by_desc["Gym - Yearly"] == Decimal("6000.00")
    assert by_desc["Re-admission Fee"] == Decimal("300.00")
    assert "Admission Fee" not in by_desc
    assert sum(li.amount for li in saved.lineItems) == saved.total == Decimal("6300.00")


async def test_plan_list_price_discount_line_and_decimal_sum(
    db_session: AsyncSession,
    gym_a: GymContext,
):
    member = await _seed_member(db_session, gym_a, receipt_no=203)
    inv = await create_membership_invoice(
        db=db_session,
        gym_id=gym_a.id,
        gym_username=gym_a.owner_username,
        member_id=str(member.id),
        member_name=member.Name,
        plan_type="Pro",
        plan_period="Quaterly",
        last_payment_amount=Decimal("3200.50"),
        paid_amount=Decimal("2000.00"),
        payment_mode="CARD",
        admission_price=Decimal("500.00"),
        extra_amount=Decimal("100.00"),
        pt_amount=Decimal("400.00"),
        pt_plan_type="Gold",
        pt_plan_period="Quaterly",
        invoice_type="New Admission",
        plan_list_price=Decimal("2500.00"),
    )
    await db_session.commit()

    res = await db_session.execute(
        select(Invoice)
        .options(selectinload(Invoice.lineItems))
        .where(Invoice.id == inv.id)
    )
    saved = res.scalar_one()
    by_desc = {li.description: li.amount for li in saved.lineItems}

    # Expected sum = 2500 + 500 + 100 + 400 = 3500.00; discount = 3500.00 - 3200.50 = 299.50
    assert by_desc["Pro - Quaterly"] == Decimal("2500.00")
    assert by_desc["Admission Fee"] == Decimal("500.00")
    assert by_desc["Extra Charges"] == Decimal("100.00")
    assert by_desc["Personal Training - Gold (Quaterly)"] == Decimal("400.00")
    assert by_desc["Discount"] == Decimal("-299.50")
    assert isinstance(saved.discount, Decimal)
    assert saved.discount == Decimal("299.50")
    assert saved.subTotal == Decimal("3500.00")
    assert saved.total == Decimal("3200.50")
    assert sum(li.amount for li in saved.lineItems) == saved.total


async def test_member_endpoints_pass_plan_list_price(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
):
    headers = make_csrf_headers(gym_a.owner_token)

    # 1. New Admission with planListPrice > billed total
    adm_resp = await client.post(
        "/api/members",
        headers=headers,
        json={
            "Name": "Discount Member",
            "Gender": "M",
            "Age": 26,
            "DateOfJoining": "2026-12-01",
            "Billtype": "Admission",
            "PlanType": "Gym",
            "PlanPeriod": "Monthly",
            "Mobile": "9876543210",
            "Whatsapp": "9876543210",
            "admissionPrice": 500,
            "planListPrice": 1500,
            "LastPaymentAmount": 1750,
            "paidAmount": 1750,
            "paymentMode": "CASH",
        },
    )
    assert adm_resp.status_code == 201, adm_resp.text
    member_id = adm_resp.json()["id"]
    client_no = adm_resp.json()["MembershipReceiptnumber"]

    inv_list = await client.get(
        f"/api/invoices?member_id={member_id}",
        headers=gym_a.owner_headers,
    )
    assert inv_list.status_code == 200, inv_list.text
    adm_inv = inv_list.json()["data"][0]
    adm_items = {it["description"]: it["amount"] for it in adm_inv["items"]}
    assert adm_items["Gym - Monthly"] == pytest.approx(1500.0)
    assert adm_items["Admission Fee"] == pytest.approx(500.0)
    assert adm_items["Discount"] == pytest.approx(-250.0)
    assert adm_inv["discount"] == pytest.approx(250.0)
    assert adm_inv["subTotal"] == pytest.approx(2000.0)
    assert sum(it["amount"] for it in adm_inv["items"]) == pytest.approx(adm_inv["total"])

    # 2. Re-admission uses Re-admission Fee and planListPrice
    readm_resp = await client.post(
        "/api/members/re-admission",
        headers=headers,
        json={
            "Name": "Discount Member",
            "MembershipReceiptnumber": client_no,
            "Gender": "M",
            "Age": 26,
            "DateOfReJoin": "2026-12-10",
            "Billtype": "Re-Admission",
            "PlanType": "Gym",
            "PlanPeriod": "Monthly",
            "Mobile": "9876543210",
            "Whatsapp": "9876543210",
            "admissionPrice": 300,
            "planListPrice": 1500,
            "LastPaymentAmount": 1600,
            "paidAmount": 1600,
            "paymentMode": "UPI",
        },
    )
    assert readm_resp.status_code == 200, readm_resp.text

    # 3. Renewal with planListPrice
    ren_resp = await client.post(
        "/api/members/renewal",
        headers=headers,
        json={
            "Name": "Discount Member",
            "MembershipReceiptnumber": client_no,
            "PlanType": "Gym",
            "PlanPeriod": "Quaterly",
            "Billtype": "Renewal",
            "planListPrice": 4000,
            "LastPaymentAmount": 3500,
            "paidAmount": 3500,
            "paymentMode": "CARD",
        },
    )
    assert ren_resp.status_code == 200, ren_resp.text

    all_inv_resp = await client.get(
        f"/api/invoices?member_id={member_id}",
        headers=gym_a.owner_headers,
    )
    assert all_inv_resp.status_code == 200
    invoices = all_inv_resp.json()["data"]
    assert len(invoices) == 3

    all_descs = [it["description"] for inv in invoices for it in inv["items"]]
    assert "Re-admission Fee" in all_descs
    assert "Gym - Quaterly" in all_descs
    for inv in invoices:
        assert sum(it["amount"] for it in inv["items"]) == pytest.approx(inv["total"])
