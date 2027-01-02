"""Backend tests for bills in Khata, categories, linking, payments, and migration rules."""

import asyncio
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
import importlib.util
import io
from pathlib import Path
from uuid import UUID, uuid4

import openpyxl
import pytest
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, make_csrf_headers, set_rls_gym
from models import (
    Invoice,
    InvoiceLineItem,
    KhataCustomer,
    KhataEntry,
    KhataSale,
    Member,
    PaymentEvent,
    ProteinStock,
)
from schemas.khata import today_ist
import services.khata_link as khata_link_mod
from services.khata_import.templates import build_template_xlsx


def _load_018_module():
    path = Path(__file__).resolve().parent.parent / "alembic" / "versions" / "018_khata_bills.py"
    spec = importlib.util.spec_from_file_location("alembic_018_khata_bills", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _fill_sales_template(extra_rows: list[list]) -> bytes:
    wb = openpyxl.load_workbook(io.BytesIO(build_template_xlsx("sales")))
    ws = wb.worksheets[0]
    ws.delete_rows(2, 2)
    for row in extra_rows:
        ws.append(row)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _fill_customers_template(extra_rows: list[list]) -> bytes:
    wb = openpyxl.load_workbook(io.BytesIO(build_template_xlsx("customers")))
    ws = wb.worksheets[0]
    ws.delete_rows(2, 2)
    for row in extra_rows:
        ws.append(row)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


async def test_bill_types_categories_and_paid_bill_makes_no_customer(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    headers = make_csrf_headers(gym_a.owner_token)
    await set_rls_gym(db_session, gym_a.id)

    protein = ProteinStock(
        id=uuid4(),
        gymId=gid,
        ProductName="Test Whey",
        Quantity=10,
        LandingPrice=Decimal("1000.00"),
        SellingPrice=Decimal("1500.00"),
        isDeleted=False,
    )
    db_session.add(protein)
    await db_session.commit()

    # 1. Fully paid Protein bill -> creates no KhataCustomer.
    paid_prot = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Paid Protein Buyer",
            "customerPhone": "9010000001",
            "invoiceType": "Protein",
            "status": "PAID",
            "paymentMode": "CASH",
            "items": [
                {
                    "description": "Test Whey",
                    "quantity": 1,
                    "rate": 1500,
                    "amount": 1500,
                    "proteinStockId": str(protein.id),
                }
            ],
        },
    )
    assert paid_prot.status_code == 201, paid_prot.text

    # 2. Fully paid Admission -> creates no KhataCustomer.
    paid_adm = await client.post(
        "/api/members",
        headers=headers,
        json={
            "Name": "Paid Member",
            "Mobile": "9010000002",
            "PlanType": "Monthly",
            "PlanPeriod": "1 Month",
            "LastPaymentAmount": 1000,
            "paidAmount": 1000,
            "paymentMode": "CASH",
        },
    )
    assert paid_adm.status_code == 201, paid_adm.text

    assert (
        await db_session.scalar(
            select(func.count(KhataCustomer.id)).where(KhataCustomer.gymId == gid)
        )
    ) == 0

    # 3. Unpaid Protein type bill -> SUPPLEMENT.
    unpaid_prot = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Prot Type User",
            "customerPhone": "9010000011",
            "invoiceType": "Protein",
            "status": "PENDING",
            "paymentMode": "CASH",
            "items": [{"description": "Shaker", "quantity": 1, "rate": 300, "amount": 300}],
        },
    )
    assert unpaid_prot.status_code == 201

    # 4. Unpaid line with proteinStockId (without invoiceType) -> SUPPLEMENT.
    unpaid_stock_line = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Stock Line User",
            "customerPhone": "9010000012",
            "status": "PARTIAL",
            "paidAmount": 500,
            "paymentMode": "UPI",
            "items": [
                {
                    "description": "Test Whey",
                    "quantity": 1,
                    "rate": 1500,
                    "amount": 1500,
                    "proteinStockId": str(protein.id),
                }
            ],
        },
    )
    assert unpaid_stock_line.status_code == 201

    # 5. Unpaid Admission -> MEMBER.
    adm_mem = await client.post(
        "/api/members",
        headers=headers,
        json={
            "Name": "Unpaid Adm Member",
            "Mobile": "9010000013",
            "PlanType": "Monthly",
            "PlanPeriod": "1 Month",
            "LastPaymentAmount": 1200,
            "paidAmount": 200,
            "paymentMode": "CASH",
        },
    )
    assert adm_mem.status_code == 201, adm_mem.text
    receipt_no = adm_mem.json()["MembershipReceiptnumber"]
    member_id = adm_mem.json()["id"]

    # 6. Unpaid Renewal -> MEMBER.
    ren = await client.post(
        "/api/members/renewal",
        headers=headers,
        json={
            "Name": "Unpaid Adm Member",
            "MembershipReceiptnumber": receipt_no,
            "Mobile": "9010000013",
            "PlanType": "Quarterly",
            "PlanPeriod": "3 Months",
            "LastPaymentAmount": 2500,
            "paidAmount": 500,
            "paymentMode": "UPI",
        },
    )
    assert ren.status_code == 200, ren.text

    # 7. Unpaid Re-Admission -> MEMBER.
    readm = await client.post(
        "/api/members/re-admission",
        headers=headers,
        json={
            "Name": "Unpaid Adm Member",
            "MembershipReceiptnumber": receipt_no,
            "Mobile": "9010000013",
            "PlanType": "Monthly",
            "PlanPeriod": "1 Month",
            "LastPaymentAmount": 1000,
            "paidAmount": 0,
            "paymentMode": "CASH",
        },
    )
    assert readm.status_code == 200, readm.text

    # 8. Unpaid Other with memberId -> MEMBER.
    other_mem = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "memberId": member_id,
            "customerName": "Unpaid Adm Member",
            "status": "PENDING",
            "items": [{"description": "Locker rent", "quantity": 1, "rate": 400, "amount": 400}],
        },
    )
    assert other_mem.status_code == 201

    # 9. Unpaid Other without memberId (pending balance) -> SUPPLEMENT.
    other_ext = await client.post(
        "/api/invoices/pending",
        headers=headers,
        json={
            "entityType": "external",
            "entityName": "Other Ext User",
            "phone": "9010000014",
            "amount": 600,
            "notes": "Custom item",
        },
    )
    assert other_ext.status_code == 200

    # 10. Bulk creation links unpaid bill.
    bulk_res = await client.post(
        "/api/invoices/bulk-create",
        headers=headers,
        json={
            "invoices": [
                {
                    "customerName": "Bulk Unpaid User",
                    "customerPhone": "9010000015",
                    "total": 450,
                    "status": "PENDING",
                    "items": [{"description": "BCAA", "quantity": 1, "rate": 450, "amount": 450}],
                }
            ]
        },
    )
    assert bulk_res.status_code == 202

    # 11. PATCH update on an unlinked unpaid invoice links it.
    manual_unlinked = Invoice(
        id=uuid4(),
        gymId=gid,
        customerName="Edit Link User",
        customerPhone="+919010000016",
        subTotal=Decimal("700.00"),
        total=Decimal("700.00"),
        paidAmount=Decimal("0.00"),
        status="PAID",
        paymentMode="CASH",
        isDeleted=False,
    )
    db_session.add(manual_unlinked)
    await db_session.commit()

    upd_res = await client.patch(
        "/api/invoices/update",
        headers=headers,
        json={"id": str(manual_unlinked.id), "status": "PENDING", "editReason": "Marked unpaid"},
    )
    assert upd_res.status_code == 200

    supp_res = await client.get("/api/khata/customers?category=supplement", headers=gym_a.owner_headers)
    assert supp_res.status_code == 200
    supp_names = {c["name"]: Decimal(str(c["balance"])) for c in supp_res.json()["data"]}
    assert supp_names == {
        "Prot Type User": Decimal("300.00"),
        "Stock Line User": Decimal("1000.00"),
        "Other Ext User": Decimal("600.00"),
        "Bulk Unpaid User": Decimal("450.00"),
        "Edit Link User": Decimal("700.00"),
    }

    memb_res = await client.get("/api/khata/customers?category=member", headers=gym_a.owner_headers)
    assert memb_res.status_code == 200
    memb_data = memb_res.json()["data"]
    assert len(memb_data) == 1
    assert memb_data[0]["name"] == "Unpaid Adm Member"
    # Admission (1000) + Renewal (2000) + Re-Admission (1000) + Locker (400) = 4400
    assert Decimal(str(memb_data[0]["balance"])) == Decimal("4400.00")


async def test_match_order_member_phone_name_create_and_walkin(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    headers = make_csrf_headers(gym_a.owner_token)
    await set_rls_gym(db_session, gym_a.id)

    m_one = Member(
        id=uuid4(),
        gymId=gid,
        Name="Member One",
        Mobile="+919020000001",
        MembershipReceiptnumber=101,
        isDeleted=False,
    )
    m_two = Member(
        id=uuid4(),
        gymId=gid,
        Name="Member Two",
        Mobile="+919020000002",
        MembershipReceiptnumber=102,
        isDeleted=False,
    )
    db_session.add_all([m_one, m_two])
    await db_session.flush()

    c_member = KhataCustomer(
        id=uuid4(),
        gymId=gid,
        name="Member One Khata",
        phone="+919020000001",
        memberId=m_one.id,
        isDeleted=False,
    )
    c_phone_only = KhataCustomer(
        id=uuid4(),
        gymId=gid,
        name="  member   TWO ",
        phone="+919020000002",
        memberId=None,
        isDeleted=False,
    )
    c_name_no_phone = KhataCustomer(
        id=uuid4(),
        gymId=gid,
        name="Rahul Sharma",
        phone=None,
        isDeleted=False,
    )
    c_name_with_phone = KhataCustomer(
        id=uuid4(),
        gymId=gid,
        name="Has Phone Person",
        phone="+919020000099",
        isDeleted=False,
    )
    c_dup_1 = KhataCustomer(id=uuid4(), gymId=gid, name="Dup No Phone", phone=None, isDeleted=False)
    c_dup_2 = KhataCustomer(id=uuid4(), gymId=gid, name="Dup No Phone", phone=None, isDeleted=False)
    db_session.add_all(
        [c_member, c_phone_only, c_name_no_phone, c_name_with_phone, c_dup_1, c_dup_2]
    )
    await db_session.commit()

    # 1. Matches by memberId even when invoice phone/name differ.
    r1 = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "memberId": str(m_one.id),
            "customerName": "Different Name",
            "customerPhone": "9020000099",
            "status": "PENDING",
            "items": [{"description": "Fee", "quantity": 1, "rate": 200, "amount": 200}],
        },
    )
    assert r1.status_code == 201
    inv1 = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(r1.json()["id"])))
    ).scalar_one()
    assert inv1.khataCustomerId == c_member.id

    # 2. Matches by normalized phone (09020000002) and sets memberId on c_phone_only.
    r2 = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "memberId": str(m_two.id),
            "customerName": "Member Two",
            "customerPhone": "09020000002",
            "status": "PENDING",
            "items": [{"description": "Fee", "quantity": 1, "rate": 300, "amount": 300}],
        },
    )
    assert r2.status_code == 201
    # expire_all expires the objects. Keep the ids first, to prevent a lazy load.
    member_id_two, phone_only_id = m_two.id, c_phone_only.id
    name_no_phone_id, name_with_phone_id = c_name_no_phone.id, c_name_with_phone.id
    dup_ids = (c_dup_1.id, c_dup_2.id)
    db_session.expire_all()
    inv2 = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(r2.json()["id"])))
    ).scalar_one()
    assert inv2.khataCustomerId == phone_only_id
    updated_c2 = (
        await db_session.execute(select(KhataCustomer).where(KhataCustomer.id == phone_only_id))
    ).scalar_one()
    assert updated_c2.memberId == member_id_two

    # 3a. No phone -> matches trimmed lowercase name when unique and customer has no phone.
    r3 = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "  rahul sharma  ",
            "status": "PENDING",
            "items": [{"description": "Shake", "quantity": 1, "rate": 150, "amount": 150}],
        },
    )
    assert r3.status_code == 201
    inv3 = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(r3.json()["id"])))
    ).scalar_one()
    assert inv3.khataCustomerId == name_no_phone_id

    # 3b. No phone -> does NOT match a customer who HAS a phone.
    r3b = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Has Phone Person",
            "status": "PENDING",
            "items": [{"description": "Shake", "quantity": 1, "rate": 100, "amount": 100}],
        },
    )
    assert r3b.status_code == 201
    inv3b = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(r3b.json()["id"])))
    ).scalar_one()
    assert inv3b.khataCustomerId != name_with_phone_id

    # 3c. No phone -> does NOT match when two customers share that name.
    r3c = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Dup No Phone",
            "status": "PENDING",
            "items": [{"description": "Shake", "quantity": 1, "rate": 100, "amount": 100}],
        },
    )
    assert r3c.status_code == 201
    inv3c = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(r3c.json()["id"])))
    ).scalar_one()
    assert inv3c.khataCustomerId not in dup_ids

    # 4. Walk-in bills with no name, no phone, no member create separate 'Walk-in customer' rows.
    w1 = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "status": "PENDING",
            "items": [{"description": "Water", "quantity": 1, "rate": 50, "amount": 50}],
        },
    )
    w2 = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "status": "PENDING",
            "items": [{"description": "Water", "quantity": 1, "rate": 60, "amount": 60}],
        },
    )
    assert w1.status_code == 201 and w2.status_code == 201
    inv_w1 = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(w1.json()["id"])))
    ).scalar_one()
    inv_w2 = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(w2.json()["id"])))
    ).scalar_one()
    assert inv_w1.khataCustomerId != inv_w2.khataCustomerId
    walkin_cust = (
        await db_session.execute(select(KhataCustomer).where(KhataCustomer.id == inv_w1.khataCustomerId))
    ).scalar_one()
    assert walkin_cust.name == "Walk-in customer"


async def test_no_match_across_gyms_and_two_customers_same_phone(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, gym_b: GymContext
):
    gid_a = UUID(gym_a.id)
    gid_b = UUID(gym_b.id)
    headers_a = make_csrf_headers(gym_a.owner_token)
    headers_b = make_csrf_headers(gym_b.owner_token)

    await set_rls_gym(db_session, gym_a.id)
    m1 = Member(
        id=uuid4(),
        gymId=gid_a,
        Name="Member Primary",
        Mobile="+919030000001",
        MembershipReceiptnumber=201,
        isDeleted=False,
    )
    m2 = Member(
        id=uuid4(),
        gymId=gid_a,
        Name="Member Family",
        Mobile="+919030000001",
        MembershipReceiptnumber=202,
        isDeleted=False,
    )
    db_session.add_all([m1, m2])
    await db_session.flush()

    cust_a = KhataCustomer(
        id=uuid4(),
        gymId=gid_a,
        name="Shared Phone Owner",
        phone="+919030000001",
        memberId=m1.id,
        isDeleted=False,
    )
    db_session.add(cust_a)
    await db_session.commit()

    # Gym B creates an unpaid bill with the exact same phone and name -> must create Gym B customer.
    b_res = await client.post(
        "/api/invoices",
        headers=headers_b,
        json={
            "customerName": "Shared Phone Owner",
            "customerPhone": "9030000001",
            "status": "PENDING",
            "items": [{"description": "Protein", "quantity": 1, "rate": 500, "amount": 500}],
        },
    )
    assert b_res.status_code == 201
    await set_rls_gym(db_session, gym_b.id)
    inv_b = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(b_res.json()["id"])))
    ).scalar_one()
    assert inv_b.khataCustomerId != cust_a.id
    cust_b = (
        await db_session.execute(select(KhataCustomer).where(KhataCustomer.id == inv_b.khataCustomerId))
    ).scalar_one()
    assert cust_b.gymId == gid_b
    assert cust_b.phone == "+919030000001"

    # Within Gym A: Member 2 shares phone with Member 1's KhataCustomer -> must NOT link to cust_a.
    # Different name keeps the phone on the new customer.
    await set_rls_gym(db_session, gym_a.id)
    m2_res = await client.post(
        "/api/invoices",
        headers=headers_a,
        json={
            "memberId": str(m2.id),
            "customerName": "Member Family",
            "customerPhone": "9030000001",
            "status": "PENDING",
            "items": [{"description": "Admission", "quantity": 1, "rate": 900, "amount": 900}],
        },
    )
    assert m2_res.status_code == 201
    inv_m2 = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(m2_res.json()["id"])))
    ).scalar_one()
    assert inv_m2.khataCustomerId != cust_a.id
    cust_m2 = (
        await db_session.execute(select(KhataCustomer).where(KhataCustomer.id == inv_m2.khataCustomerId))
    ).scalar_one()
    assert cust_m2.memberId == m2.id
    assert cust_m2.phone == "+919030000001"


async def test_payment_on_bill_lowers_khata_balance(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    headers = make_csrf_headers(gym_a.owner_token)
    inv_res = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Bill Pay Sync",
            "customerPhone": "9040000001",
            "invoiceType": "Protein",
            "status": "PARTIAL",
            "paidAmount": 200,
            "paymentMode": "CASH",
            "items": [{"description": "Whey", "quantity": 1, "rate": 1000, "amount": 1000}],
        },
    )
    assert inv_res.status_code == 201
    inv_id = inv_res.json()["id"]

    cust_list = (await client.get("/api/khata/customers", headers=gym_a.owner_headers)).json()
    assert len(cust_list["data"]) == 1
    cid = cust_list["data"][0]["id"]
    assert Decimal(str(cust_list["data"][0]["balance"])) == Decimal("800.00")

    pay1 = await client.post(
        f"/api/invoices/{inv_id}/pay",
        headers=headers,
        json={"amount": 300, "paymentMode": "UPI"},
    )
    assert pay1.status_code == 200
    c_after_1 = (await client.get(f"/api/khata/customers/{cid}", headers=gym_a.owner_headers)).json()
    assert Decimal(str(c_after_1["balance"])) == Decimal("500.00")

    pay2 = await client.post(
        f"/api/invoices/{inv_id}/pay",
        headers=headers,
        json={"amount": 500, "paymentMode": "CASH"},
    )
    assert pay2.status_code == 200
    c_after_2 = (await client.get(f"/api/khata/customers/{cid}", headers=gym_a.owner_headers)).json()
    assert Decimal(str(c_after_2["balance"])) == Decimal("0.00")

    # Paid bill stays visible in entries.
    entries = (
        await client.get(f"/api/khata/customers/{cid}/entries", headers=gym_a.owner_headers)
    ).json()
    assert entries["total"] == 4  # 1 BILL + 3 BILL_PAYMENTs
    assert Decimal(str(entries["data"][0]["runningBalance"])) == Decimal("0.00")


async def test_khata_payment_oldest_first_remainder_dashboard_and_idempotency(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    headers = make_csrf_headers(gym_a.owner_token)
    today = today_ist()
    d_old = (today - timedelta(days=5)).isoformat()
    d_mid = (today - timedelta(days=2)).isoformat()

    # Older supplement bill (500), newer supplement bill (400), and member bill (300) for same customer.
    b_old = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "FIFO Payer",
            "customerPhone": "9050000001",
            "invoiceType": "Protein",
            "invoiceDate": d_old,
            "status": "PENDING",
            "items": [{"description": "Creatine", "quantity": 1, "rate": 500, "amount": 500}],
        },
    )
    b_new = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "FIFO Payer",
            "customerPhone": "9050000001",
            "invoiceType": "Protein",
            "invoiceDate": d_mid,
            "status": "PENDING",
            "items": [{"description": "BCAA", "quantity": 1, "rate": 400, "amount": 400}],
        },
    )
    b_mem = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "FIFO Payer",
            "customerPhone": "9050000001",
            "invoiceType": "Admission",
            "invoiceDate": d_old,
            "status": "PENDING",
            "items": [{"description": "Admission Fee", "quantity": 1, "rate": 300, "amount": 300}],
        },
    )
    assert b_old.status_code == 201 and b_new.status_code == 201 and b_mem.status_code == 201
    b_old_id = b_old.json()["id"]
    b_new_id = b_new.json()["id"]
    b_mem_id = b_mem.json()["id"]

    # Two same-day supplement bills to test createdAt tie-break for another customer.
    t1 = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Tie Break User",
            "customerPhone": "9050000002",
            "invoiceType": "Protein",
            "invoiceDate": d_old,
            "status": "PENDING",
            "items": [{"description": "Item 1", "quantity": 1, "rate": 250, "amount": 250}],
        },
    )
    t2 = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Tie Break User",
            "customerPhone": "9050000002",
            "invoiceType": "Protein",
            "invoiceDate": d_old,
            "status": "PENDING",
            "items": [{"description": "Item 2", "quantity": 1, "rate": 250, "amount": 250}],
        },
    )
    assert t1.status_code == 201 and t2.status_code == 201

    cust_fifo = [
        c for c in (await client.get("/api/khata/customers", headers=gym_a.owner_headers)).json()["data"]
        if c["phone"] == "+919050000001"
    ][0]
    cid = cust_fifo["id"]

    # Warm dashboard cache before Khata payment so cache invalidation is verified.
    dash_before = await client.get("/api/dashboard/stats", headers=gym_a.owner_headers)
    assert dash_before.status_code == 200
    assert dash_before.json()["pendingBalance"] == pytest.approx(1700.0)

    # Pay 1100 in Khata (SUPPLEMENT) with Idempotency-Key.
    idem_headers = {**headers, "Idempotency-Key": str(uuid4())}
    pay_res = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=idem_headers,
        json={
            "entryType": "GOT",
            "amount": "1100.00",
            "paymentMode": "UPI",
            "note": "Cleared both supplement bills",
            "category": "SUPPLEMENT",
        },
    )
    assert pay_res.status_code == 201, pay_res.text
    pay_body = pay_res.json()
    assert Decimal(str(pay_body["amount"])) == Decimal("200.00")
    assert pay_body["source"] == "MANUAL"
    assert pay_body["category"] == "SUPPLEMENT"
    assert [b["invoiceId"] for b in pay_body["appliedToBills"]] == [b_old_id, b_new_id]
    assert [Decimal(str(b["amount"])) for b in pay_body["appliedToBills"]] == [
        Decimal("500.00"),
        Decimal("400.00"),
    ]

    # Idempotent repeat returns exact same response and does not double-pay.
    replay = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=idem_headers,
        json={
            "entryType": "GOT",
            "amount": "1100.00",
            "paymentMode": "UPI",
            "note": "Cleared both supplement bills",
            "category": "SUPPLEMENT",
        },
    )
    assert replay.status_code == 201
    assert replay.headers.get("Idempotent-Replay") == "true"
    assert replay.json() == pay_body

    # Verify invoices: supplement bills are PAID, member bill is still PENDING.
    inv_old_get = (await client.get(f"/api/invoices/{b_old_id}", headers=gym_a.owner_headers)).json()
    inv_new_get = (await client.get(f"/api/invoices/{b_new_id}", headers=gym_a.owner_headers)).json()
    inv_mem_get = (await client.get(f"/api/invoices/{b_mem_id}", headers=gym_a.owner_headers)).json()
    assert inv_old_get["status"] == "PAID" and inv_old_get["paidAmount"] == pytest.approx(500.0)
    assert inv_new_get["status"] == "PAID" and inv_new_get["paidAmount"] == pytest.approx(400.0)
    assert inv_mem_get["status"] == "PENDING" and inv_mem_get["paidAmount"] == pytest.approx(0.0)

    # Dashboard pending balance and reconcile-payments count payments once.
    dash_after = await client.get("/api/dashboard/stats", headers=gym_a.owner_headers)
    assert dash_after.json()["pendingBalance"] == pytest.approx(800.0)
    reconcile = await client.post("/api/dashboard/reconcile-payments", headers=headers)
    assert reconcile.status_code == 200
    assert reconcile.json()["corrected"] == 0

    # Full amount going to bills (remaining == 0) on Tie Break User pays t1 first and returns all fields.
    cust_tie = [
        c for c in (await client.get("/api/khata/customers", headers=gym_a.owner_headers)).json()["data"]
        if c["phone"] == "+919050000002"
    ][0]
    tie_pay = await client.post(
        f"/api/khata/customers/{cust_tie['id']}/entries",
        headers=headers,
        json={"entryType": "GOT", "amount": "250.00", "paymentMode": "CASH", "category": "SUPPLEMENT"},
    )
    assert tie_pay.status_code == 201, tie_pay.text
    tb = tie_pay.json()
    for field in ("id", "customerId", "entryType", "amount", "entryDate", "source", "createdAt", "updatedAt"):
        assert tb.get(field) is not None
    assert Decimal(str(tb["amount"])) == Decimal("250.00")
    assert tb["source"] == "BILL_PAYMENT"
    assert tb["appliedToBills"][0]["invoiceId"] == t1.json()["id"]

    await set_rls_gym(db_session, gym_a.id)
    t1_row = (await db_session.execute(select(Invoice).where(Invoice.id == UUID(t1.json()["id"])))).scalar_one()
    t2_row = (await db_session.execute(select(Invoice).where(Invoice.id == UUID(t2.json()["id"])))).scalar_one()
    assert t1_row.status == "PAID"
    assert t2_row.status == "PENDING"


async def test_running_balance_across_two_pages_and_bill_payment_mismatch(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)

    cust = KhataCustomer(id=uuid4(), gymId=gid, name="Paged Ledger", phone="+919060000001", isDeleted=False)
    db_session.add(cust)
    await db_session.flush()

    today = today_ist()
    d1 = today - timedelta(days=4)
    d2 = today - timedelta(days=3)
    d3 = today - timedelta(days=2)
    d4 = today - timedelta(days=1)

    # 1. Manual GAVE 500 on d1 -> +500
    e1 = KhataEntry(
        id=uuid4(),
        gymId=gid,
        customerId=cust.id,
        entryType="GAVE",
        amount=Decimal("500.00"),
        entryDate=d1,
        source="MANUAL",
        category="SUPPLEMENT",
        createdAt=datetime(2026, 12, 1, 9, 0, tzinfo=timezone.utc),
        isDeleted=False,
    )
    # 2. Bill 1000 on d2 with paidAmount=400, NO PaymentEvent -> +1000 (1500), -400 Paid on bill (1100)
    inv_diff = Invoice(
        id=uuid4(),
        gymId=gid,
        khataCustomerId=cust.id,
        customerName="Paged Ledger",
        invoiceDate=d2,
        subTotal=Decimal("1000.00"),
        total=Decimal("1000.00"),
        paidAmount=Decimal("400.00"),
        status="PARTIAL",
        paymentMode="CASH",
        editReason="Protein",
        createdAt=datetime(2026, 12, 2, 9, 0, tzinfo=timezone.utc),
        updatedAt=datetime(2026, 12, 2, 10, 0, tzinfo=timezone.utc),
        isDeleted=False,
    )
    # 3. Bill 600 on d3 with paidAmount=600, PaymentEvent=800 (overpay) -> +600 (1700), -600 capped (1100)
    inv_cap = Invoice(
        id=uuid4(),
        gymId=gid,
        khataCustomerId=cust.id,
        customerName="Paged Ledger",
        invoiceDate=d3,
        subTotal=Decimal("600.00"),
        total=Decimal("600.00"),
        paidAmount=Decimal("600.00"),
        status="PAID",
        paymentMode="UPI",
        editReason="Protein",
        createdAt=datetime(2026, 12, 3, 9, 0, tzinfo=timezone.utc),
        updatedAt=datetime(2026, 12, 3, 9, 0, tzinfo=timezone.utc),
        isDeleted=False,
    )
    # 4. Manual GOT 100 on d4 -> -100 (1000)
    e2 = KhataEntry(
        id=uuid4(),
        gymId=gid,
        customerId=cust.id,
        entryType="GOT",
        amount=Decimal("100.00"),
        entryDate=d4,
        source="MANUAL",
        category="SUPPLEMENT",
        createdAt=datetime(2026, 12, 4, 9, 0, tzinfo=timezone.utc),
        isDeleted=False,
    )
    db_session.add_all([e1, inv_diff, inv_cap, e2])
    await db_session.flush()
    db_session.add(
        PaymentEvent(
            id=uuid4(),
            invoiceId=inv_cap.id,
            amount=Decimal("800.00"),
            paymentMode="UPI",
            notes="Overpayment",
            createdAt=datetime.combine(d3, datetime.min.time(), tzinfo=timezone.utc) + timedelta(hours=10),
        )
    )
    await db_session.commit()

    # Total 6 rows -> 2 pages of 3.
    p1 = (
        await client.get(
            f"/api/khata/customers/{cust.id}/entries?page=1&page_size=3",
            headers=gym_a.owner_headers,
        )
    ).json()
    p2 = (
        await client.get(
            f"/api/khata/customers/{cust.id}/entries?page=2&page_size=3",
            headers=gym_a.owner_headers,
        )
    ).json()
    assert p1["total"] == 6 and p1["totalPages"] == 2
    assert [Decimal(str(r["runningBalance"])) for r in p1["data"]] == [
        Decimal("1000.00"),
        Decimal("1100.00"),
        Decimal("1700.00"),
    ]
    assert [Decimal(str(r["runningBalance"])) for r in p2["data"]] == [
        Decimal("1100.00"),
        Decimal("1500.00"),
        Decimal("500.00"),
    ]
    assert p2["data"][0]["note"] == "Paid on bill"
    assert Decimal(str(p1["data"][1]["amount"])) == Decimal("600.00")


async def test_category_filter_totals_and_customer_entries_filter(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    headers = make_csrf_headers(gym_a.owner_token)

    # Customer 1: Supplement + Member.
    c_both = (
        await client.post(
            "/api/khata/customers",
            headers=headers,
            json={"name": "Both User", "phone": "9070000001"},
        )
    ).json()
    # Customer 2: Supplement only.
    c_supp = (
        await client.post(
            "/api/khata/customers",
            headers=headers,
            json={"name": "Supp Only", "phone": "9070000002"},
        )
    ).json()
    # Customer 3: Empty (no entries, no bills).
    c_empty = (
        await client.post(
            "/api/khata/customers",
            headers=headers,
            json={"name": "Empty User", "phone": "9070000003"},
        )
    ).json()

    await client.post(
        f"/api/khata/customers/{c_both['id']}/entries",
        headers=headers,
        json={"entryType": "GAVE", "amount": 500, "category": "SUPPLEMENT"},
    )
    await client.post(
        f"/api/khata/customers/{c_both['id']}/entries",
        headers=headers,
        json={"entryType": "GOT", "amount": 200, "category": "MEMBER"},
    )
    await client.post(
        f"/api/khata/customers/{c_supp['id']}/entries",
        headers=headers,
        json={"entryType": "GAVE", "amount": 300, "category": "SUPPLEMENT"},
    )
    # Member bill for new customer 4.
    await client.post(
        "/api/members",
        headers=headers,
        json={
            "Name": "Member Only",
            "Mobile": "9070000004",
            "PlanType": "Monthly",
            "PlanPeriod": "1 Month",
            "LastPaymentAmount": 900,
            "paidAmount": 100,
            "paymentMode": "CASH",
        },
    )

    all_res = (await client.get("/api/khata/customers?category=all", headers=gym_a.owner_headers)).json()
    assert all_res["total"] == 4
    assert Decimal(str(all_res["youWillGet"])) == Decimal("1400.00")  # (500-200) + 300 + 800
    assert Decimal(str(all_res["youWillGive"])) == Decimal("0.00")

    supp_res = (await client.get("/api/khata/customers?category=supplement", headers=gym_a.owner_headers)).json()
    assert {c["name"] for c in supp_res["data"]} == {"Both User", "Supp Only"}
    assert Decimal(str(supp_res["youWillGet"])) == Decimal("800.00")
    assert Decimal(str(supp_res["youWillGive"])) == Decimal("0.00")

    memb_res = (await client.get("/api/khata/customers?category=member", headers=gym_a.owner_headers)).json()
    assert {c["name"] for c in memb_res["data"]} == {"Both User", "Member Only"}
    assert Decimal(str(memb_res["youWillGet"])) == Decimal("800.00")
    assert Decimal(str(memb_res["youWillGive"])) == Decimal("200.00")

    both_row = next(c for c in all_res["data"] if c["id"] == c_both["id"])
    assert Decimal(str(both_row["supplementBalance"])) == Decimal("500.00")
    assert Decimal(str(both_row["memberBalance"])) == Decimal("-200.00")
    assert c_empty["id"] not in {c["id"] for c in supp_res["data"]}
    assert c_empty["id"] not in {c["id"] for c in memb_res["data"]}

    # Entries filtered by category.
    ent_supp = (
        await client.get(
            f"/api/khata/customers/{c_both['id']}/entries?category=supplement",
            headers=gym_a.owner_headers,
        )
    ).json()
    assert ent_supp["total"] == 1
    assert Decimal(str(ent_supp["data"][0]["runningBalance"])) == Decimal("500.00")


async def test_bill_rows_cannot_be_edited_or_deleted_409(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    headers = make_csrf_headers(gym_a.owner_token)
    inv_res = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Locked Bill User",
            "customerPhone": "9080000001",
            "invoiceType": "Protein",
            "status": "PARTIAL",
            "paidAmount": 100,
            "paymentMode": "CASH",
            "items": [{"description": "Bar", "quantity": 1, "rate": 300, "amount": 300}],
        },
    )
    assert inv_res.status_code == 201
    cid = (await client.get("/api/khata/customers", headers=gym_a.owner_headers)).json()["data"][0]["id"]
    rows = (
        await client.get(f"/api/khata/customers/{cid}/entries", headers=gym_a.owner_headers)
    ).json()["data"]
    assert len(rows) == 2

    for row in rows:
        put_res = await client.put(
            f"/api/khata/entries/{row['id']}",
            headers=headers,
            json={"amount": 50},
        )
        assert put_res.status_code == 409
        assert put_res.json()["detail"] == "This is a bill. Change it in Finance."

        del_res = await client.delete(
            f"/api/khata/entries/{row['id']}",
            headers=headers,
        )
        assert del_res.status_code == 409
        assert del_res.json()["detail"] == "This is a bill. Change it in Finance."

        # Cross-tenant returns 404.
        other_del = await client.delete(
            f"/api/khata/entries/{row['id']}",
            headers=make_csrf_headers(gym_b.owner_token),
        )
        assert other_del.status_code == 404


async def test_delete_bill_leaves_khata_and_delete_customer_with_open_bill(
    client: AsyncClient, gym_a: GymContext
):
    headers = make_csrf_headers(gym_a.owner_token)
    inv_res = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Delete Guard User",
            "customerPhone": "9090000001",
            "invoiceType": "Protein",
            "status": "PENDING",
            "items": [{"description": "Whey", "quantity": 1, "rate": 500, "amount": 500}],
        },
    )
    assert inv_res.status_code == 201
    inv_id = inv_res.json()["id"]
    cid = (await client.get("/api/khata/customers", headers=gym_a.owner_headers)).json()["data"][0]["id"]

    # Open bill balance -> 409 on customer delete.
    del_c1 = await client.delete(f"/api/khata/customers/{cid}", headers=headers)
    assert del_c1.status_code == 409

    # Even if a Member entry cancels total net balance to 0, open bill still blocks delete.
    adv = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=headers,
        json={"entryType": "GOT", "amount": 500, "category": "MEMBER"},
    )
    assert adv.status_code == 201
    del_c2 = await client.delete(f"/api/khata/customers/{cid}", headers=headers)
    assert del_c2.status_code == 409

    # Delete the member entry and soft-delete the bill -> customer balance becomes 0 and can be deleted.
    await client.delete(f"/api/khata/entries/{adv.json()['id']}", headers=headers)
    del_inv = await client.delete(f"/api/invoices/{inv_id}", headers=headers)
    assert del_inv.status_code == 204

    c_after = (await client.get(f"/api/khata/customers/{cid}", headers=gym_a.owner_headers)).json()
    assert Decimal(str(c_after["balance"])) == Decimal("0.00")
    entries_after = (
        await client.get(f"/api/khata/customers/{cid}/entries", headers=gym_a.owner_headers)
    ).json()
    assert entries_after["total"] == 0

    del_c3 = await client.delete(f"/api/khata/customers/{cid}", headers=headers)
    assert del_c3.status_code == 204


async def test_failed_link_does_not_lose_bill(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, monkeypatch
):
    gid = UUID(gym_a.id)
    headers = make_csrf_headers(gym_a.owner_token)

    async def _broken_link(db: AsyncSession, invoice: Invoice):
        db.add(
            KhataCustomer(
                id=uuid4(),
                gymId=invoice.gymId,
                name="Should Roll Back",
                isDeleted=False,
            )
        )
        await db.flush()
        raise RuntimeError("Simulated link failure")

    monkeypatch.setattr(khata_link_mod, "_link_invoice_impl", _broken_link)

    res = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Safe Bill User",
            "customerPhone": "9095000001",
            "status": "PENDING",
            "items": [{"description": "Whey", "quantity": 1, "rate": 800, "amount": 800}],
        },
    )
    assert res.status_code == 201, res.text

    await set_rls_gym(db_session, gym_a.id)
    inv = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(res.json()["id"])))
    ).scalar_one()
    assert inv.total == Decimal("800.00")
    assert inv.khataCustomerId is None
    assert (
        await db_session.scalar(
            select(func.count(KhataCustomer.id)).where(KhataCustomer.gymId == gid)
        )
    ) == 0


async def test_migration_items_less_than_bill_total_and_undo_with_linked_bill(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    headers = make_csrf_headers(gym_a.owner_token)

    # 1. Sales bill whose items total (800) is less than bill total (1000).
    job1_res = await client.post("/api/migration/jobs", headers=headers, json={"category": "supplement"})
    assert job1_res.status_code in (200, 201)
    job1_id = job1_res.json()["id"]

    sales_bytes = _fill_sales_template(
        [
            ["M-1", "20/12/2026", "Extra Charge Buyer", "9096000001", "Whey", 1, 800, 1000, 500, "CASH"],
        ]
    )
    up_res = await client.post(
        f"/api/migration/jobs/{job1_id}/steps/sales",
        headers=headers,
        files={"file": ("sales.xlsx", sales_bytes, "application/octet-stream")},
    )
    assert up_res.status_code == 200, up_res.text
    assert up_res.json()["summary"]["problemCount"] == 0

    prob_rows = (
        await client.get(
            f"/api/migration/jobs/{job1_id}/steps/sales/rows?problems_only=true",
            headers=gym_a.owner_headers,
        )
    ).json()
    assert prob_rows["total"] == 0

    prev = (
        await client.get(f"/api/migration/jobs/{job1_id}/preview", headers=gym_a.owner_headers)
    ).json()
    assert prev["canImport"] is True
    assert prev["flaggedBills"] == []
    assert not any("items total" in w.lower() for w in prev["warnings"])

    imp1 = await client.post(f"/api/migration/jobs/{job1_id}/import", headers=headers)
    assert imp1.status_code == 200, imp1.text

    await set_rls_gym(db_session, gym_a.id)
    sale = (
        await db_session.execute(select(KhataSale).where(KhataSale.gymId == gid))
    ).scalar_one()
    assert sale.total == Decimal("1000.00")

    # 2. Link an unpaid bill to the imported customer -> undo must return 409.
    bill_res = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Extra Charge Buyer",
            "customerPhone": "9096000001",
            "invoiceType": "Protein",
            "status": "PENDING",
            "items": [{"description": "Bar", "quantity": 1, "rate": 200, "amount": 200}],
        },
    )
    assert bill_res.status_code == 201

    undo_res = await client.post(f"/api/migration/jobs/{job1_id}/undo", headers=headers)
    assert undo_res.status_code == 409

    # 3. Imported transactions get category = SUPPLEMENT.
    job2_res = await client.post("/api/migration/jobs", headers=headers, json={"category": "supplement"})
    job2_id = job2_res.json()["id"]
    cust_bytes = _fill_customers_template([["Cat Check User", "9096000002"]])
    wb_tx = openpyxl.load_workbook(io.BytesIO(build_template_xlsx("transactions")))
    ws_tx = wb_tx.worksheets[0]
    ws_tx.delete_rows(2, 2)
    ws_tx.append(["20/12/2026", "Cat Check User", "9096000002", 400, "", "Old tx"])
    tx_buf = io.BytesIO()
    wb_tx.save(tx_buf)

    assert (
        await client.post(
            f"/api/migration/jobs/{job2_id}/steps/customers",
            headers=headers,
            files={"file": ("cust.xlsx", cust_bytes, "application/octet-stream")},
        )
    ).status_code == 200
    assert (
        await client.post(
            f"/api/migration/jobs/{job2_id}/steps/transactions",
            headers=headers,
            files={"file": ("tx.xlsx", tx_buf.getvalue(), "application/octet-stream")},
        )
    ).status_code == 200
    assert (await client.post(f"/api/migration/jobs/{job2_id}/import", headers=headers)).status_code == 200

    entry = (
        await db_session.execute(
            select(KhataEntry).where(KhataEntry.gymId == gid, KhataEntry.source == "OLD_RECORD")
        )
    ).scalar_one()
    assert entry.category == "SUPPLEMENT"


async def test_staff_bill_links_without_leaking_khata_access(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    staff_headers = make_csrf_headers(gym_a.staff_token)
    res = await client.post(
        "/api/invoices",
        headers=staff_headers,
        json={
            "customerName": "Staff Bill Buyer",
            "customerPhone": "9097000001",
            "invoiceType": "Protein",
            "status": "PENDING",
            "items": [{"description": "Whey", "quantity": 1, "rate": 600, "amount": 600}],
        },
    )
    assert res.status_code == 201, res.text
    assert "khataCustomerId" not in res.json()

    khata_get = await client.get("/api/khata/customers", headers=gym_a.staff_headers)
    assert khata_get.status_code == 403

    await set_rls_gym(db_session, gym_a.id)
    inv = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(res.json()["id"])))
    ).scalar_one()
    assert inv.khataCustomerId is not None


async def test_018_backfill_empty_and_real_data_idempotent(
    db_session: AsyncSession, gym_a: GymContext
):
    mod_018 = _load_018_module()
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)

    # Empty DB: runs cleanly with no error.
    await db_session.run_sync(mod_018._backfill_unpaid_invoices)

    existing_cust = KhataCustomer(
        id=uuid4(),
        gymId=gid,
        name="Existing 018",
        phone="+919098000001",
        isDeleted=False,
    )
    member = Member(
        id=uuid4(),
        gymId=gid,
        Name="Backfill Member",
        Mobile="+919098000002",
        MembershipReceiptnumber=301,
        isDeleted=False,
    )
    db_session.add_all([existing_cust, member])
    await db_session.flush()

    inv_existing = Invoice(
        id=uuid4(),
        gymId=gid,
        customerName="Existing 018",
        customerPhone="9098000001",
        subTotal=Decimal("400.00"),
        total=Decimal("400.00"),
        paidAmount=Decimal("100.00"),
        status="PARTIAL",
        isDeleted=False,
    )
    inv_member = Invoice(
        id=uuid4(),
        gymId=gid,
        memberId=member.id,
        customerName="Backfill Member",
        subTotal=Decimal("800.00"),
        total=Decimal("800.00"),
        paidAmount=Decimal("0.00"),
        status="PENDING",
        isDeleted=False,
    )
    inv_walkin = Invoice(
        id=uuid4(),
        gymId=gid,
        customerName=None,
        customerPhone=None,
        subTotal=Decimal("150.00"),
        total=Decimal("150.00"),
        paidAmount=Decimal("0.00"),
        status="PENDING",
        isDeleted=False,
    )
    inv_paid = Invoice(
        id=uuid4(),
        gymId=gid,
        customerName="Paid 018",
        subTotal=Decimal("500.00"),
        total=Decimal("500.00"),
        paidAmount=Decimal("500.00"),
        status="PAID",
        isDeleted=False,
    )
    inv_deleted = Invoice(
        id=uuid4(),
        gymId=gid,
        customerName="Deleted 018",
        subTotal=Decimal("300.00"),
        total=Decimal("300.00"),
        paidAmount=Decimal("0.00"),
        status="PENDING",
        isDeleted=True,
    )
    db_session.add_all([inv_existing, inv_member, inv_walkin, inv_paid, inv_deleted])
    await db_session.commit()

    await set_rls_gym(db_session, gym_a.id)
    await db_session.run_sync(mod_018._backfill_unpaid_invoices)
    await db_session.commit()

    # Run a second time: no new customers or link changes.
    await set_rls_gym(db_session, gym_a.id)
    await db_session.run_sync(mod_018._backfill_unpaid_invoices)
    await db_session.commit()

    existing_cust_id = existing_cust.id
    ids = [inv.id for inv in (inv_existing, inv_member, inv_walkin, inv_paid, inv_deleted)]
    db_session.expire_all()
    customers = (
        await db_session.execute(select(KhataCustomer).where(KhataCustomer.gymId == gid))
    ).scalars().all()
    assert len(customers) == 3

    r_existing = (await db_session.execute(select(Invoice).where(Invoice.id == ids[0]))).scalar_one()
    r_member = (await db_session.execute(select(Invoice).where(Invoice.id == ids[1]))).scalar_one()
    r_walkin = (await db_session.execute(select(Invoice).where(Invoice.id == ids[2]))).scalar_one()
    r_paid = (await db_session.execute(select(Invoice).where(Invoice.id == ids[3]))).scalar_one()
    r_deleted = (await db_session.execute(select(Invoice).where(Invoice.id == ids[4]))).scalar_one()

    assert r_existing.khataCustomerId == existing_cust_id
    assert r_member.khataCustomerId is not None
    assert r_walkin.khataCustomerId is not None
    walkin_cust = (
        await db_session.execute(select(KhataCustomer).where(KhataCustomer.id == r_walkin.khataCustomerId))
    ).scalar_one()
    assert walkin_cust.name == "Walk-in customer"
    assert walkin_cust.createdAt is not None and walkin_cust.updatedAt is not None
    assert r_paid.khataCustomerId is None
    assert r_deleted.khataCustomerId is None


async def _make_bill(client, headers, **extra) -> dict:
    """Create one bill and return the answer."""
    rate = extra.pop("rate", 500)
    body = {
        "customerName": "Rule User",
        "customerPhone": "9099000001",
        "invoiceType": "Protein",
        "status": "PENDING",
        "items": [{"description": "Whey", "quantity": 1, "rate": rate, "amount": rate}],
    }
    body.update(extra)
    res = await client.post("/api/invoices", headers=headers, json=body)
    assert res.status_code == 201, res.text
    return res.json()


async def _only_customer(client, gym: GymContext) -> dict:
    data = (await client.get("/api/khata/customers", headers=gym.owner_headers)).json()["data"]
    assert len(data) == 1
    return data[0]


async def _ledger(client, gym: GymContext, cid: str) -> list:
    return (
        await client.get(f"/api/khata/customers/{cid}/entries", headers=gym.owner_headers)
    ).json()["data"]


async def test_paid_status_means_fully_paid_in_every_place(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    headers = make_csrf_headers(gym_a.owner_token)
    await set_rls_gym(db_session, gym_a.id)
    cust = KhataCustomer(id=uuid4(), gymId=gid, name="Old Paid", isDeleted=False)
    db_session.add(cust)
    await db_session.flush()
    linked = Invoice(
        id=uuid4(), gymId=gid, khataCustomerId=cust.id, customerName="Old Paid",
        subTotal=Decimal("500.00"), total=Decimal("500.00"), paidAmount=None,
        status="PAID", paymentMode="CASH", editReason="Protein", isDeleted=False,
    )
    unlinked = Invoice(
        id=uuid4(), gymId=gid, customerName="Old Paid Two",
        subTotal=Decimal("300.00"), total=Decimal("300.00"), paidAmount=Decimal("10.00"),
        status="PAID", paymentMode="CASH", isDeleted=False,
    )
    db_session.add_all([linked, unlinked])
    await db_session.commit()
    cid, linked_id, unlinked_id = str(cust.id), linked.id, unlinked.id

    await set_rls_gym(db_session, gym_a.id)
    mod_018 = _load_018_module()
    await db_session.run_sync(mod_018._backfill_unpaid_invoices)
    row = (await db_session.execute(select(Invoice).where(Invoice.id == unlinked_id))).scalar_one()
    assert row.khataCustomerId is None
    assert await khata_link_mod.link_invoice_to_khata(db_session, row) is None
    await db_session.commit()

    customer = (await client.get(f"/api/khata/customers/{cid}", headers=gym_a.owner_headers)).json()
    assert Decimal(str(customer["balance"])) == Decimal("0.00")
    rows = await _ledger(client, gym_a, cid)
    assert sorted((r["source"], Decimal(str(r["amount"]))) for r in rows) == [
        ("BILL", Decimal("500.00")),
        ("BILL_PAYMENT", Decimal("500.00")),
    ]
    assert Decimal(str(rows[0]["runningBalance"])) == Decimal("0.00")

    again = await client.post(
        f"/api/invoices/{linked_id}/pay", headers=headers, json={"amount": 100}
    )
    assert again.status_code == 409 and "already fully paid" in again.text

    got = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=headers,
        json={"entryType": "GOT", "amount": 100},
    )
    assert got.status_code == 201
    assert not got.json()["appliedToBills"]
    assert (await client.delete(f"/api/khata/entries/{got.json()['id']}", headers=headers)).status_code == 204
    assert (await client.delete(f"/api/khata/customers/{cid}", headers=headers)).status_code == 204


@pytest.mark.parametrize("path", ["invoice", "pending"])
async def test_failed_link_after_bill_changed_keeps_bill(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, monkeypatch, path
):
    headers = make_csrf_headers(gym_a.owner_token)

    async def _broken_after_change(db: AsyncSession, invoice: Invoice):
        cust = KhataCustomer(id=uuid4(), gymId=invoice.gymId, name="Rolled Back", isDeleted=False)
        db.add(cust)
        await db.flush()
        invoice.khataCustomerId = cust.id
        await db.flush()
        raise RuntimeError("Simulated link failure")

    monkeypatch.setattr(khata_link_mod, "_link_invoice_impl", _broken_after_change)

    if path == "invoice":
        bill = await _make_bill(client, headers)
    else:
        res = await client.post(
            "/api/invoices/pending",
            headers=headers,
            json={"entityType": "external", "entityName": "Rule User", "amount": 500},
        )
        assert res.status_code == 200, res.text
        bill = res.json()

    await set_rls_gym(db_session, gym_a.id)
    inv = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(bill["id"])))
    ).scalar_one()
    assert inv.total == Decimal("500.00")
    assert inv.khataCustomerId is None


async def test_old_dated_khata_payment_is_recorded_on_that_date(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    headers = make_csrf_headers(gym_a.owner_token)
    old_day = today_ist() - timedelta(days=10)
    bill = await _make_bill(client, headers, invoiceDate=(old_day - timedelta(days=1)).isoformat())
    cid = (await _only_customer(client, gym_a))["id"]

    future = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=headers,
        json={"entryType": "GOT", "amount": 200, "entryDate": (today_ist() + timedelta(days=1)).isoformat()},
    )
    assert future.status_code == 422

    res = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=headers,
        json={"entryType": "GOT", "amount": 200, "entryDate": old_day.isoformat()},
    )
    assert res.status_code == 201, res.text

    await set_rls_gym(db_session, gym_a.id)
    event = (
        await db_session.execute(select(PaymentEvent).where(PaymentEvent.invoiceId == UUID(bill["id"])))
    ).scalar_one()
    assert res.json()["id"] == f"billpay:{event.id}"
    # Noon in India is 06:30 UTC.
    assert event.createdAt == datetime(old_day.year, old_day.month, old_day.day, 6, 30, tzinfo=timezone.utc)
    pay_row = next(r for r in await _ledger(client, gym_a, cid) if r["source"] == "BILL_PAYMENT")
    assert pay_row["entryDate"] == old_day.isoformat()
    history = (
        await client.get(f"/api/invoices/{bill['id']}/payment-history", headers=gym_a.owner_headers)
    ).json()
    assert history[0]["createdAt"].startswith(old_day.isoformat())


async def test_bill_and_import_share_one_gym_lock(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)
    await khata_link_mod.acquire_gym_khata_lock(db_session, gid)
    # The same transaction takes it again with no wait.
    await asyncio.wait_for(khata_link_mod.acquire_gym_khata_lock(db_session, gid), timeout=5)
    import routers.migration as migration_router

    await asyncio.wait_for(migration_router._lock_gym(db_session, gid), timeout=5)

    task = asyncio.create_task(_make_bill(client, make_csrf_headers(gym_a.owner_token)))
    await asyncio.sleep(1.5)
    assert not task.done()
    await db_session.commit()
    await asyncio.wait_for(task, timeout=30)


@pytest.mark.parametrize("bill_type", ["Protein", "Admission"])
async def test_bill_edit_keeps_product_link_and_type(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, bill_type
):
    gid = UUID(gym_a.id)
    headers = make_csrf_headers(gym_a.owner_token)
    await set_rls_gym(db_session, gym_a.id)
    member = Member(id=uuid4(), gymId=gid, Name="Edit Member", MembershipReceiptnumber=401, isDeleted=False)
    product = ProteinStock(
        id=uuid4(), gymId=gid, ProductName="Whey", Quantity=10,
        LandingPrice=Decimal("100.00"), SellingPrice=Decimal("200.00"), isDeleted=False,
    )
    db_session.add_all([member, product])
    await db_session.commit()
    member_id, product_id = str(member.id), str(product.id)

    line = {"description": "Whey", "quantity": 1, "rate": 500, "amount": 500}
    if bill_type == "Protein":
        line["proteinStockId"] = product_id
    bill = await _make_bill(
        client, headers, memberId=member_id, invoiceType=bill_type, items=[line]
    )
    cid = (await _only_customer(client, gym_a))["id"]
    category = "SUPPLEMENT" if bill_type == "Protein" else "MEMBER"
    assert (await _ledger(client, gym_a, cid))[0]["category"] == category

    edited = {k: v for k, v in line.items() if k != "proteinStockId"}
    res = await client.patch(
        "/api/invoices/update",
        headers=headers,
        json={"id": bill["id"], "items": [edited], "editReason": "Fixed a mistake"},
    )
    assert res.status_code == 200, res.text
    assert res.json()["items"][0]["proteinStockId"] == line.get("proteinStockId")
    await set_rls_gym(db_session, gym_a.id)
    reason = await db_session.scalar(select(Invoice.editReason).where(Invoice.id == UUID(bill["id"])))
    assert reason.endswith("Fixed a mistake")
    assert (await _ledger(client, gym_a, cid))[0]["category"] == category


@pytest.mark.parametrize(
    "dues, expected",
    [(("MEMBER",), "MEMBER"), (("SUPPLEMENT",), "SUPPLEMENT"),
     (("MEMBER", "SUPPLEMENT"), "SUPPLEMENT"), ((), "SUPPLEMENT")],
)
async def test_payment_without_category_uses_the_only_due(
    client: AsyncClient, gym_a: GymContext, dues, expected
):
    headers = make_csrf_headers(gym_a.owner_token)
    customer = (
        await client.post("/api/khata/customers", headers=headers, json={"name": "Old App"})
    ).json()
    url = f"/api/khata/customers/{customer['id']}/entries"
    for category in dues:
        assert (
            await client.post(url, headers=headers, json={"entryType": "GAVE", "amount": 100, "category": category})
        ).status_code == 201
    res = await client.post(url, headers=headers, json={"entryType": "GOT", "amount": 50})
    assert res.status_code == 201, res.text
    assert res.json()["category"] == expected


async def test_full_discount_membership_makes_paid_bill(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    headers = make_csrf_headers(gym_a.owner_token)
    base = {"PlanType": "Monthly", "PlanPeriod": "1 Month", "paymentMode": "CASH", "paidAmount": 0}
    free = await client.post(
        "/api/members",
        headers=headers,
        json={**base, "Name": "Free", "Mobile": "9010100001", "LastPaymentAmount": 0, "planListPrice": 1200},
    )
    assert free.status_code == 201, free.text
    none = await client.post(
        "/api/members",
        headers=headers,
        json={**base, "Name": "No Price", "Mobile": "9010100002", "LastPaymentAmount": 0},
    )
    assert none.status_code == 201, none.text

    await set_rls_gym(db_session, gym_a.id)
    bills = (await db_session.execute(select(Invoice).where(Invoice.gymId == gid))).scalars().all()
    assert len(bills) == 1
    bill = bills[0]
    assert (bill.total, bill.status, bill.discount) == (Decimal("0.00"), "PAID", Decimal("1200.00"))
    lines = (
        await db_session.execute(select(InvoiceLineItem).where(InvoiceLineItem.invoiceId == bill.id))
    ).scalars().all()
    assert sorted(line.amount for line in lines) == [Decimal("-1200.00"), Decimal("1200.00")]
    assert bill.khataCustomerId is None


@pytest.mark.parametrize("route", ["/api/invoices/{}/pay", "/api/invoices/pending/{}/pay"])
async def test_pay_discount_limits_and_records(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, route
):
    headers = make_csrf_headers(gym_a.owner_token)
    bill = await _make_bill(client, headers)
    url = route.format(bill["id"])

    for body in ({"amount": 0}, {"amount": 0, "discount": 0}, {"amount": 100, "discount": -1}):
        assert (await client.post(url, headers=headers, json=body)).status_code == 422
    for body in ({"amount": 450, "discount": 51}, {"amount": 0, "discount": 501}, {"amount": 600, "discount": 1}):
        res = await client.post(url, headers=headers, json=body)
        assert res.status_code == 400 and "Discount is more than the due." in res.text

    # Amount 0: only a discount. Then a partial payment with no discount.
    only = await client.post(url, headers=headers, json={"amount": 0, "discount": 20})
    assert only.status_code == 200, only.text
    part = await client.post(url, headers=headers, json={"amount": 30})
    assert part.status_code == 200, part.text
    idem = {**headers, "Idempotency-Key": str(uuid4())}
    first = await client.post(url, headers=idem, json={"amount": 400, "discount": 50})
    assert first.status_code == 200, first.text
    replay = await client.post(url, headers=idem, json={"amount": 400, "discount": 50})
    assert replay.headers.get("Idempotent-Replay") == "true"

    await set_rls_gym(db_session, gym_a.id)
    inv = (await db_session.execute(select(Invoice).where(Invoice.id == UUID(bill["id"])))).scalar_one()
    assert (inv.total, inv.paidAmount, inv.discount, inv.subTotal, inv.status) == (
        Decimal("430.00"), Decimal("430.00"), Decimal("70.00"), Decimal("500.00"), "PAID"
    )
    lines = (
        await db_session.execute(select(InvoiceLineItem).where(InvoiceLineItem.invoiceId == inv.id))
    ).scalars().all()
    assert sum(line.amount for line in lines) == inv.total
    # A discount is not a payment and not income.
    paid = await db_session.scalar(
        select(func.sum(PaymentEvent.amount)).where(PaymentEvent.invoiceId == inv.id)
    )
    assert paid == Decimal("430.00")
    stats = (await client.get("/api/dashboard/stats", headers=gym_a.owner_headers)).json()
    assert stats["todayCollection"] == pytest.approx(430.0)
    assert stats["pendingBalance"] == pytest.approx(0.0)


async def test_deleted_bill_cannot_be_paid(client: AsyncClient, gym_a: GymContext):
    headers = make_csrf_headers(gym_a.owner_token)
    bill = await _make_bill(client, headers)
    assert (await client.delete(f"/api/invoices/{bill['id']}", headers=headers)).status_code == 204
    res = await client.post(f"/api/invoices/{bill['id']}/pay", headers=headers, json={"amount": 10})
    assert res.status_code == 404


async def test_khata_discount_over_bills_and_older_balance(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    headers = make_csrf_headers(gym_a.owner_token)
    bill = await _make_bill(client, headers, rate=300)
    cid = (await _only_customer(client, gym_a))["id"]
    url = f"/api/khata/customers/{cid}/entries"
    old = await client.post(url, headers=headers, json={"entryType": "GAVE", "amount": 200})
    assert old.status_code == 201

    for body in (
        {"entryType": "GOT", "amount": 450, "discount": 51},
        {"entryType": "GOT", "amount": 0, "discount": 501},
    ):
        res = await client.post(url, headers=headers, json=body)
        assert res.status_code == 400 and res.json()["detail"] == "Discount is more than the due."
    for body in (
        {"entryType": "GOT", "amount": 0},
        {"entryType": "GAVE", "amount": 10, "discount": 1},
    ):
        assert (await client.post(url, headers=headers, json=body)).status_code == 422

    # Amount 0: the discount goes to the oldest bill first.
    only = await client.post(url, headers=headers, json={"entryType": "GOT", "amount": 0, "discount": 40})
    assert only.status_code == 201, only.text
    assert [
        (b["invoiceId"], Decimal(str(b["amount"])), Decimal(str(b["discount"])))
        for b in only.json()["appliedToBills"]
    ] == [(bill["id"], Decimal("0.00"), Decimal("40.00"))]

    # Bill due 260, older balance 200. Money pays the bill and 100 of the older
    # balance. The discount takes the last 100.
    idem = {**headers, "Idempotency-Key": str(uuid4())}
    body = {"entryType": "GOT", "amount": 360, "discount": 100, "paymentMode": "UPI"}
    res = await client.post(url, headers=idem, json=body)
    assert res.status_code == 201, res.text
    assert Decimal(str(res.json()["amount"])) == Decimal("100.00")
    applied = res.json()["appliedToBills"][0]
    assert Decimal(str(applied["amount"])) == Decimal("260.00")
    assert Decimal(str(applied["discount"])) == Decimal("0.00")
    assert (await client.post(url, headers=idem, json=body)).json() == res.json()

    assert Decimal(str((await _only_customer(client, gym_a))["balance"])) == Decimal("0.00")
    await set_rls_gym(db_session, gym_a.id)
    entries = (
        await db_session.execute(
            select(KhataEntry).where(KhataEntry.gymId == gid, KhataEntry.note == "Discount")
        )
    ).scalars().all()
    assert [(e.entryType, e.amount, e.paymentMode) for e in entries] == [("GOT", Decimal("100.00"), None)]
    paid = await db_session.scalar(select(func.sum(PaymentEvent.amount)))
    assert paid == Decimal("260.00")
    stats = (await client.get("/api/dashboard/stats", headers=gym_a.owner_headers)).json()
    assert stats["todayCollection"] == pytest.approx(260.0)
