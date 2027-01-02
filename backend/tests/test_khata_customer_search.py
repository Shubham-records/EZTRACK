"""Backend tests for Khata customer search and name + phone customer rules."""

import asyncio
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import importlib.util
from pathlib import Path
from uuid import UUID, uuid4

from alembic.migration import MigrationContext
from alembic.operations import Operations
import pytest
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, make_csrf_headers, set_rls_gym
from models import Invoice, KhataCustomer, KhataEntry, Member
from services.khata_import.matching import _CustomerRegistry


def _load_024_module():
    path = Path(__file__).resolve().parent.parent / "alembic" / "versions" / "024_khata_name_phone.py"
    spec = importlib.util.spec_from_file_location("alembic_024_khata_name_phone", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


async def test_customer_search_query_validation_and_rbac(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, gym_b: GymContext
):
    gid_a = UUID(gym_a.id)
    gid_b = UUID(gym_b.id)
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        KhataCustomer(
            id=uuid4(),
            gymId=gid_a,
            name="Aarav Staff Visible",
            phone="+919800000001",
            isDeleted=False,
        )
    )
    await set_rls_gym(db_session, gym_b.id)
    db_session.add(
        KhataCustomer(
            id=uuid4(),
            gymId=gid_b,
            name="Aarav Other Gym",
            phone="+919800000001",
            isDeleted=False,
        )
    )
    await db_session.commit()

    # Fewer than 2 trimmed characters returns an empty list.
    for short_q in ("", "   ", "a", "  a  "):
        res = await client.get(
            "/api/khata/customer-search",
            params={"q": short_q},
            headers=gym_a.staff_headers,
        )
        assert res.status_code == 200
        assert res.json() == {"data": []}

    # More than 50 trimmed characters returns 422.
    too_long = await client.get(
        "/api/khata/customer-search",
        params={"q": "a" * 51},
        headers=gym_a.staff_headers,
    )
    assert too_long.status_code == 422

    # Exactly 50 trimmed characters is allowed.
    just_50 = await client.get(
        "/api/khata/customer-search",
        params={"q": "  " + ("a" * 50) + "  "},
        headers=gym_a.staff_headers,
    )
    assert just_50.status_code == 200

    # STAFF can search and never sees Gym B.
    staff_res = await client.get(
        "/api/khata/customer-search",
        params={"q": "Aarav"},
        headers=gym_a.staff_headers,
    )
    assert staff_res.status_code == 200
    rows = staff_res.json()["data"]
    assert len(rows) == 1
    assert rows[0]["name"] == "Aarav Staff Visible"
    assert rows[0]["source"] == "KHATA"

    # Unauthenticated request fails with 401.
    unauth = await client.get("/api/khata/customer-search", params={"q": "Aarav"})
    assert unauth.status_code == 401


async def test_customer_search_sources_dedup_balance_ordering_and_wildcards(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)

    m_only = Member(
        id=uuid4(),
        gymId=gid,
        Name="Raheel Member",
        Mobile="+919810000001",
        MembershipReceiptnumber=1001,
        isDeleted=False,
    )
    m_shared = Member(
        id=uuid4(),
        gymId=gid,
        Name="Rahul Shared",
        Mobile="+919810000002",
        MembershipReceiptnumber=1002,
        isDeleted=False,
    )
    m_bill_hidden = Member(
        id=uuid4(),
        gymId=gid,
        Name="Member With Bill",
        Mobile="+919810000003",
        MembershipReceiptnumber=1003,
        isDeleted=False,
    )
    m_deleted = Member(
        id=uuid4(),
        gymId=gid,
        Name="Rahul Deleted Member",
        Mobile="+919810000004",
        MembershipReceiptnumber=1004,
        isDeleted=True,
    )
    db_session.add_all([m_only, m_shared, m_bill_hidden, m_deleted])
    await db_session.flush()

    kc_shared = KhataCustomer(
        id=uuid4(),
        gymId=gid,
        name="  rahul   SHARED  ",
        phone="+919810000002",
        memberId=m_shared.id,
        isDeleted=False,
    )
    kc_contains = KhataCustomer(
        id=uuid4(),
        gymId=gid,
        name="Anil Rahul",
        phone="+919810000005",
        isDeleted=False,
    )
    kc_pct = KhataCustomer(
        id=uuid4(),
        gymId=gid,
        name="50% Whey Buyer",
        phone="+919810000006",
        isDeleted=False,
    )
    kc_deleted = KhataCustomer(
        id=uuid4(),
        gymId=gid,
        name="Rahul Deleted Khata",
        phone="+919810000007",
        isDeleted=True,
    )
    db_session.add_all([kc_shared, kc_contains, kc_pct, kc_deleted])
    await db_session.flush()

    # Total Khata balance for kc_shared across SUPPLEMENT + MEMBER + unpaid bill.
    db_session.add_all([
        KhataEntry(
            id=uuid4(),
            gymId=gid,
            customerId=kc_shared.id,
            entryType="GAVE",
            amount=Decimal("250.00"),
            category="SUPPLEMENT",
            source="MANUAL",
            isDeleted=False,
        ),
        KhataEntry(
            id=uuid4(),
            gymId=gid,
            customerId=kc_shared.id,
            entryType="GAVE",
            amount=Decimal("150.00"),
            category="MEMBER",
            source="MANUAL",
            isDeleted=False,
        ),
        Invoice(
            id=uuid4(),
            gymId=gid,
            khataCustomerId=kc_shared.id,
            memberId=m_shared.id,
            customerName="Rahul Shared",
            subTotal=Decimal("100.00"),
            total=Decimal("100.00"),
            paidAmount=Decimal("0.00"),
            status="PENDING",
            isDeleted=False,
        ),
        # Earlier bill with no memberId (should normalize phone and deduplicate against MEMBER).
        Invoice(
            id=uuid4(),
            gymId=gid,
            memberId=None,
            customerName="Raheel Member",
            customerPhone="9810000001",
            subTotal=Decimal("200.00"),
            total=Decimal("200.00"),
            paidAmount=Decimal("200.00"),
            status="PAID",
            isDeleted=False,
        ),
        Invoice(
            id=uuid4(),
            gymId=gid,
            memberId=None,
            customerName="Raghav Bill",
            customerPhone="09810000008",
            subTotal=Decimal("300.00"),
            total=Decimal("300.00"),
            paidAmount=Decimal("300.00"),
            status="PAID",
            isDeleted=False,
        ),
        # Earlier bill WITH memberId must NOT show as a BILL row for a different name.
        Invoice(
            id=uuid4(),
            gymId=gid,
            memberId=m_bill_hidden.id,
            customerName="Rahan From Member Bill",
            customerPhone="9810000009",
            subTotal=Decimal("100.00"),
            total=Decimal("100.00"),
            paidAmount=Decimal("100.00"),
            status="PAID",
            isDeleted=False,
        ),
        # Deleted bill must not show.
        Invoice(
            id=uuid4(),
            gymId=gid,
            memberId=None,
            customerName="Rahul Deleted Bill",
            customerPhone="9810000010",
            subTotal=Decimal("100.00"),
            total=Decimal("100.00"),
            paidAmount=Decimal("100.00"),
            status="PAID",
            isDeleted=True,
        ),
    ])
    await db_session.commit()

    # Name search: starts-with first, then contains; KHATA > MEMBER > BILL.
    res = await client.get(
        "/api/khata/customer-search",
        params={"q": "ra"},
        headers=gym_a.staff_headers,
    )
    assert res.status_code == 200
    rows = res.json()["data"]
    assert [(r["name"], r["source"], r["due"]) for r in rows] == [
        ("Raghav Bill", "BILL", 0.0),
        ("Raheel Member", "MEMBER", 0.0),
        ("rahul   SHARED", "KHATA", 500.0),
        ("Anil Rahul", "KHATA", 0.0),
    ]
    assert rows[0]["phone"] == "+919810000008"
    assert rows[1]["memberId"] == str(m_only.id)
    assert rows[2]["khataCustomerId"] == str(kc_shared.id)
    assert rows[2]["memberId"] == str(m_shared.id)

    # Extra spaces and uppercase in q still match collapsed names.
    spaced = await client.get(
        "/api/khata/customer-search",
        params={"q": "RAHUL   shared"},
        headers=gym_a.staff_headers,
    )
    assert spaced.status_code == 200
    assert len(spaced.json()["data"]) == 1
    assert spaced.json()["data"][0]["khataCustomerId"] == str(kc_shared.id)

    # Phone search (4+ digits).
    phone_res = await client.get(
        "/api/khata/customer-search",
        params={"q": "+91 98100-00008"},
        headers=gym_a.staff_headers,
    )
    assert phone_res.status_code == 200
    assert [r["name"] for r in phone_res.json()["data"]] == ["Raghav Bill"]

    # Literal % search does not match unrelated customers.
    pct_res = await client.get(
        "/api/khata/customer-search",
        params={"q": "50%"},
        headers=gym_a.staff_headers,
    )
    assert pct_res.status_code == 200
    assert [r["name"] for r in pct_res.json()["data"]] == ["50% Whey Buyer"]


async def test_customer_search_caps_at_10_and_orders_starts_with_first(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)
    for i in range(15):
        db_session.add(
            KhataCustomer(
                id=uuid4(),
                gymId=gid,
                name=f"Alpha Test {i:02d}",
                phone=f"+9198200000{i:02d}",
                isDeleted=False,
            )
        )
    await db_session.commit()

    res = await client.get(
        "/api/khata/customer-search",
        params={"q": "alpha"},
        headers=gym_a.owner_headers,
    )
    assert res.status_code == 200
    rows = res.json()["data"]
    assert len(rows) == 10
    assert [r["name"] for r in rows] == [f"Alpha Test {i:02d}" for i in range(10)]


async def test_sibling_same_phone_same_name_other_phone_and_case_space_rules(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    headers = make_csrf_headers(gym_a.owner_token)

    # 1. Sibling with same phone + other name gets separate customer and due.
    b1 = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Rahul Verma",
            "customerPhone": "9830000001",
            "invoiceType": "Protein",
            "status": "PENDING",
            "items": [{"description": "Whey", "quantity": 1, "rate": 500, "amount": 500}],
        },
    )
    b2 = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Priya Verma",
            "customerPhone": "9830000001",
            "invoiceType": "Protein",
            "status": "PENDING",
            "items": [{"description": "Bar", "quantity": 1, "rate": 300, "amount": 300}],
        },
    )
    # 2. Same name + other phone gets separate customer.
    b3 = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Rahul Verma",
            "customerPhone": "9830000002",
            "invoiceType": "Protein",
            "status": "PENDING",
            "items": [{"description": "Creatine", "quantity": 1, "rate": 400, "amount": 400}],
        },
    )
    # 3. Extra spaces and different capitalization match Rahul Verma + 9830000001.
    b4 = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "  RAHUL   verma ",
            "customerPhone": "09830000001",
            "invoiceType": "Protein",
            "status": "PENDING",
            "items": [{"description": "Shaker", "quantity": 1, "rate": 200, "amount": 200}],
        },
    )
    assert all(r.status_code == 201 for r in (b1, b2, b3, b4))

    await set_rls_gym(db_session, gym_a.id)
    customers = (
        await db_session.execute(
            select(KhataCustomer).where(KhataCustomer.gymId == gid, KhataCustomer.isDeleted == False)
        )
    ).scalars().all()
    assert len(customers) == 3

    inv1 = (await db_session.execute(select(Invoice).where(Invoice.id == UUID(b1.json()["id"])))).scalar_one()
    inv2 = (await db_session.execute(select(Invoice).where(Invoice.id == UUID(b2.json()["id"])))).scalar_one()
    inv3 = (await db_session.execute(select(Invoice).where(Invoice.id == UUID(b3.json()["id"])))).scalar_one()
    inv4 = (await db_session.execute(select(Invoice).where(Invoice.id == UUID(b4.json()["id"])))).scalar_one()
    assert inv1.khataCustomerId == inv4.khataCustomerId
    assert len({inv1.khataCustomerId, inv2.khataCustomerId, inv3.khataCustomerId}) == 3

    # Rename Priya Verma to Rahul Verma on same phone -> 409.
    rename_conflict = await client.put(
        f"/api/khata/customers/{inv2.khataCustomerId}",
        headers=headers,
        json={"name": "  rahul  VERMA "},
    )
    assert rename_conflict.status_code == 409
    assert rename_conflict.json()["detail"] == "A customer with this name and phone already exists."

    list_res = (await client.get("/api/khata/customers", headers=gym_a.owner_headers)).json()["data"]
    balances = {(c["name"], c["phone"]): Decimal(str(c["balance"])) for c in list_res}
    assert balances[("Rahul Verma", "+919830000001")] == Decimal("700.00")
    assert balances[("Priya Verma", "+919830000001")] == Decimal("300.00")
    assert balances[("Rahul Verma", "+919830000002")] == Decimal("400.00")


async def test_post_invoice_with_khata_customer_id_contract(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, gym_b: GymContext
):
    gid_a = UUID(gym_a.id)
    gid_b = UUID(gym_b.id)
    headers = make_csrf_headers(gym_a.owner_token)

    await set_rls_gym(db_session, gym_a.id)
    kc_no_phone = KhataCustomer(
        id=uuid4(), gymId=gid_a, name="Neha No Phone", phone=None, isDeleted=False
    )
    kc_with_phone = KhataCustomer(
        id=uuid4(), gymId=gid_a, name="Karan Phone", phone="+919840000001", isDeleted=False
    )
    kc_deleted = KhataCustomer(
        id=uuid4(), gymId=gid_a, name="Deleted Cust", phone="+919840000002", isDeleted=True
    )
    await set_rls_gym(db_session, gym_b.id)
    kc_other_gym = KhataCustomer(
        id=uuid4(), gymId=gid_b, name="Other Gym Cust", phone="+919840000003", isDeleted=False
    )
    db_session.add_all([kc_no_phone, kc_with_phone, kc_deleted, kc_other_gym])
    await db_session.commit()
    no_phone_id, with_phone_id = kc_no_phone.id, kc_with_phone.id

    # 1. A wrong format, another gym or a deleted customer: the bill saves with the name + phone rule.
    for bad_id in ("not-a-uuid", str(kc_other_gym.id), str(kc_deleted.id), str(uuid4())):
        res = await client.post(
            "/api/invoices",
            headers=headers,
            json={
                "customerName": "Bad Id Bill",
                "status": "PENDING",
                "khataCustomerId": bad_id,
                "items": [{"description": "Whey", "quantity": 1, "rate": 500, "amount": 500}],
            },
        )
        assert res.status_code == 201, res.text

    await set_rls_gym(db_session, gym_a.id)
    linked = (
        await db_session.execute(
            select(KhataCustomer.name)
            .join(Invoice, Invoice.khataCustomerId == KhataCustomer.id)
            .where(Invoice.gymId == gid_a, KhataCustomer.gymId == gid_a)
        )
    ).scalars().all()
    assert linked == ["Bad Id Bill"] * 4

    # 2. Paid bill with valid khataCustomerId makes no customer changes and stores no id.
    paid_res = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Neha No Phone",
            "customerPhone": "9840000010",
            "status": "PAID",
            "khataCustomerId": str(no_phone_id),
            "items": [{"description": "Whey", "quantity": 1, "rate": 500, "amount": 500}],
        },
    )
    assert paid_res.status_code == 201
    paid_inv = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(paid_res.json()["id"])))
    ).scalar_one()
    assert paid_inv.khataCustomerId is None
    db_session.expire_all()
    kc_np_check = (
        await db_session.execute(select(KhataCustomer).where(KhataCustomer.id == no_phone_id))
    ).scalar_one()
    assert kc_np_check.phone is None

    # 3. Name mismatch -> id ignored, falls back to name + phone rule.
    name_mismatch = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Different Name",
            "customerPhone": "9840000001",
            "status": "PENDING",
            "khataCustomerId": str(with_phone_id),
            "items": [{"description": "Whey", "quantity": 1, "rate": 300, "amount": 300}],
        },
    )
    assert name_mismatch.status_code == 201
    inv_nm = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(name_mismatch.json()["id"])))
    ).scalar_one()
    assert inv_nm.khataCustomerId != with_phone_id

    # 4. Phone mismatch -> id ignored, falls back to name + phone rule.
    phone_mismatch = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Karan Phone",
            "customerPhone": "9840000099",
            "status": "PENDING",
            "khataCustomerId": str(with_phone_id),
            "items": [{"description": "Whey", "quantity": 1, "rate": 300, "amount": 300}],
        },
    )
    assert phone_mismatch.status_code == 201
    inv_pm = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(phone_mismatch.json()["id"])))
    ).scalar_one()
    assert inv_pm.khataCustomerId != with_phone_id

    # 5. Saved customer with no phone + bill has phone -> links and adds phone to customer.
    fill_phone = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "  neha   no  PHONE ",
            "customerPhone": "09840000010",
            "status": "PENDING",
            "khataCustomerId": str(no_phone_id),
            "items": [{"description": "Whey", "quantity": 1, "rate": 600, "amount": 600}],
        },
    )
    assert fill_phone.status_code == 201
    inv_fp = (
        await db_session.execute(select(Invoice).where(Invoice.id == UUID(fill_phone.json()["id"])))
    ).scalar_one()
    assert inv_fp.khataCustomerId == no_phone_id
    db_session.expire_all()
    kc_np_updated = (
        await db_session.execute(select(KhataCustomer).where(KhataCustomer.id == no_phone_id))
    ).scalar_one()
    assert kc_np_updated.phone == "+919840000010"


async def test_two_parallel_bills_for_one_new_customer_make_one_customer(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    headers1 = make_csrf_headers(gym_a.owner_token)
    headers2 = make_csrf_headers(gym_a.owner_token)

    payload1 = {
        "customerName": "Parallel Buyer",
        "customerPhone": "9850000001",
        "invoiceType": "Protein",
        "status": "PENDING",
        "items": [{"description": "Whey", "quantity": 1, "rate": 500, "amount": 500}],
    }
    payload2 = {
        "customerName": "  PARALLEL   buyer ",
        "customerPhone": "+91 98500-00001",
        "invoiceType": "Protein",
        "status": "PENDING",
        "items": [{"description": "Bar", "quantity": 1, "rate": 200, "amount": 200}],
    }

    r1, r2 = await asyncio.gather(
        client.post("/api/invoices", headers=headers1, json=payload1),
        client.post("/api/invoices", headers=headers2, json=payload2),
    )
    assert r1.status_code == 201, r1.text
    assert r2.status_code == 201, r2.text

    await set_rls_gym(db_session, gym_a.id)
    customers = (
        await db_session.execute(
            select(KhataCustomer).where(KhataCustomer.gymId == gid, KhataCustomer.isDeleted == False)
        )
    ).scalars().all()
    assert len(customers) == 1

    invs = (
        await db_session.execute(select(Invoice).where(Invoice.gymId == gid))
    ).scalars().all()
    assert len(invs) == 2
    assert invs[0].khataCustomerId == customers[0].id
    assert invs[1].khataCustomerId == customers[0].id


def test_matching_registry_by_phone_with_multiple_customers():
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
    c_old = KhataCustomer(
        id=uuid4(), gymId=uuid4(), name="Priya Old", phone="+919860000001", createdAt=t0, isDeleted=False
    )
    c_new = KhataCustomer(
        id=uuid4(),
        gymId=c_old.gymId,
        name="Rahul New",
        phone="+919860000001",
        createdAt=t0 + timedelta(days=1),
        isDeleted=False,
    )
    reg = _CustomerRegistry([c_old, c_new])

    # Matches Rahul by normalized name + phone.
    res_new = reg.resolve("  rahul   NEW ", "+919860000001", allow_create=False)
    assert res_new["status"] == "matched"
    assert res_new["customer"]["db_id"] == c_new.id

    # Matches Priya by normalized name + phone.
    res_old = reg.resolve("Priya Old", "+919860000001", allow_create=False)
    assert res_old["status"] == "matched"
    assert res_old["customer"]["db_id"] == c_old.id

    # Another name on the same phone is a question. The phone alone never selects a customer.
    res_other = reg.resolve("Someone Else", "+919860000001", allow_create=False, is_customers_step=True)
    assert res_other["status"] == "conflict"
    assert len(res_other["candidates"]) == 2


async def test_migration_024_upgrade_and_downgrade_checks_duplicates(
    db_session: AsyncSession, gym_a: GymContext, monkeypatch
):
    mod_024 = _load_024_module()
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)

    c1 = KhataCustomer(id=uuid4(), gymId=gid, name="First Sibling", phone="+919870000001", isDeleted=False)
    c2 = KhataCustomer(id=uuid4(), gymId=gid, name="Second Sibling", phone="+919870000001", isDeleted=False)
    second_id = c2.id
    db_session.add_all([c1, c2])
    await db_session.commit()

    def _run_migration(conn, fn):
        ctx = MigrationContext.configure(conn.connection())
        ops = Operations(ctx)
        monkeypatch.setattr(mod_024, "op", ops)
        monkeypatch.setattr(mod_024.context, "is_offline_mode", lambda: False)
        fn()

    # Two active customers share one phone -> downgrade raises RuntimeError.
    with pytest.raises(RuntimeError, match="one phone is used by more than one active customer"):
        await db_session.run_sync(_run_migration, mod_024.downgrade)
    await db_session.rollback()

    # Soft-delete one sibling -> downgrade succeeds, then upgrade restores the new index.
    await set_rls_gym(db_session, gym_a.id)
    row2 = (await db_session.execute(select(KhataCustomer).where(KhataCustomer.id == second_id))).scalar_one()
    row2.isDeleted = True
    await db_session.commit()

    await db_session.run_sync(_run_migration, mod_024.downgrade)
    await db_session.commit()
    await db_session.run_sync(_run_migration, mod_024.upgrade)
    await db_session.commit()


async def test_two_saved_customers_with_one_name_and_no_phone_are_both_shown(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    headers = make_csrf_headers(gym_a.owner_token)
    await set_rls_gym(db_session, gym_a.id)
    first = KhataCustomer(id=uuid4(), gymId=gid, name="Rahul", phone=None, isDeleted=False)
    second = KhataCustomer(id=uuid4(), gymId=gid, name="rahul", phone=None, isDeleted=False)
    db_session.add_all([first, second])
    await db_session.commit()

    found = await client.get("/api/khata/customer-search?q=rahul", headers=headers)
    ids = {row["khataCustomerId"] for row in found.json()["data"]}
    assert ids == {str(first.id), str(second.id)}

    # The due goes to the selected one.
    bill = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Rahul",
            "status": "PENDING",
            "khataCustomerId": str(second.id),
            "items": [{"description": "Whey", "quantity": 1, "rate": 500, "amount": 500}],
        },
    )
    assert bill.status_code == 201, bill.text
    found = await client.get("/api/khata/customer-search?q=rahul", headers=headers)
    dues = {row["khataCustomerId"]: row["due"] for row in found.json()["data"]}
    assert dues == {str(first.id): 0, str(second.id): 500}
