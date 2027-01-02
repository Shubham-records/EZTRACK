"""Backend tests for Khata customers, entries, balances, RBAC, isolation, and idempotency."""

from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, make_csrf_headers, set_rls_gym
from models import KhataCustomer, KhataEntry, KhataSale, KhataSaleItem
import routers.khata as khata_router
import schemas.khata as khata_schema
from schemas.khata import today_ist


async def test_customer_create_phone_normalization_and_duplicate_409(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    bad = await client.post(
        "/api/khata/customers",
        headers=gym_a.owner_headers,
        json={"name": "   ", "phone": "9000000001"},
    )
    assert bad.status_code == 422

    r1 = await client.post(
        "/api/khata/customers",
        headers=gym_a.owner_headers,
        json={"name": "Test User One", "phone": "9000000001"},
    )
    assert r1.status_code == 201, r1.text
    c1 = r1.json()
    assert c1["name"] == "Test User One"
    assert c1["phone"] == "+919000000001"
    assert Decimal(str(c1["balance"])) == Decimal("0.00")

    # Same phone with another name within the same gym is allowed.
    sibling = await client.post(
        "/api/khata/customers",
        headers=gym_a.owner_headers,
        json={"name": "Sibling User", "phone": "+91 90000-00001"},
    )
    assert sibling.status_code == 201

    # Same name and phone (ignoring case and extra spaces) returns 409.
    dup = await client.post(
        "/api/khata/customers",
        headers=gym_a.owner_headers,
        json={"name": "  test   user  ONE ", "phone": "+91 90000-00001"},
    )
    assert dup.status_code == 409
    assert dup.json()["detail"] == "A customer with this name and phone already exists."

    # Same phone in a different gym is allowed.
    other_gym = await client.post(
        "/api/khata/customers",
        headers=gym_b.owner_headers,
        json={"name": "Gym B User", "phone": "9000000001"},
    )
    assert other_gym.status_code == 201


async def test_balances_totals_filters_search_and_sort(
    client: AsyncClient, gym_a: GymContext
):
    # Create four customers: get, give, settled, and no entries.
    c_get = (
        await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "Aarav Test", "phone": "9000000011"},
        )
    ).json()
    c_give = (
        await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "Bina Test", "phone": "9000000012"},
        )
    ).json()
    c_settled = (
        await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "Chetan Test", "phone": "9000000013"},
        )
    ).json()
    c_empty = (
        await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "Diya Test", "phone": "9000000014"},
        )
    ).json()

    today = today_ist()
    yesterday = (today - timedelta(days=1)).isoformat()
    two_days_ago = (today - timedelta(days=2)).isoformat()

    # c_get: GAVE 1000.50 - GOT 400.25 = +600.25 (newest entry today)
    await client.post(
        f"/api/khata/customers/{c_get['id']}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GAVE", "amount": "1000.50", "entryDate": yesterday},
    )
    await client.post(
        f"/api/khata/customers/{c_get['id']}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GOT", "amount": "400.25", "entryDate": today.isoformat()},
    )

    # c_give: GAVE 200 - GOT 500 = -300.00 (entry yesterday)
    await client.post(
        f"/api/khata/customers/{c_give['id']}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GAVE", "amount": "200.00", "entryDate": two_days_ago},
    )
    await client.post(
        f"/api/khata/customers/{c_give['id']}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GOT", "amount": "500.00", "entryDate": yesterday},
    )

    # c_settled: GAVE 100 - GOT 100 = 0.00 (entry two days ago)
    await client.post(
        f"/api/khata/customers/{c_settled['id']}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GAVE", "amount": "100.00", "entryDate": two_days_ago},
    )
    await client.post(
        f"/api/khata/customers/{c_settled['id']}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GOT", "amount": "100.00", "entryDate": two_days_ago},
    )

    # Filter: all, sorted by newest entry first.
    res_all = await client.get("/api/khata/customers", headers=gym_a.owner_headers)
    assert res_all.status_code == 200
    body_all = res_all.json()
    assert body_all["total"] == 4
    assert Decimal(str(body_all["youWillGet"])) == Decimal("600.25")
    assert Decimal(str(body_all["youWillGive"])) == Decimal("300.00")
    assert [row["id"] for row in body_all["data"]] == [
        c_get["id"],
        c_give["id"],
        c_settled["id"],
        c_empty["id"],
    ]
    assert Decimal(str(body_all["data"][0]["balance"])) == Decimal("600.25")
    assert body_all["data"][0]["lastEntryDate"] == today.isoformat()
    assert body_all["data"][3]["lastEntryDate"] is None

    # Filter: get (totals still show whole gym).
    res_get = await client.get("/api/khata/customers?filter=get", headers=gym_a.owner_headers)
    assert res_get.status_code == 200
    assert [r["id"] for r in res_get.json()["data"]] == [c_get["id"]]
    assert Decimal(str(res_get.json()["youWillGet"])) == Decimal("600.25")
    assert Decimal(str(res_get.json()["youWillGive"])) == Decimal("300.00")

    # Filter: give.
    res_give = await client.get("/api/khata/customers?filter=give", headers=gym_a.owner_headers)
    assert res_give.status_code == 200
    assert [r["id"] for r in res_give.json()["data"]] == [c_give["id"]]

    # Filter: settled (includes c_settled and c_empty).
    res_settled = await client.get("/api/khata/customers?filter=settled", headers=gym_a.owner_headers)
    assert res_settled.status_code == 200
    assert {r["id"] for r in res_settled.json()["data"]} == {c_settled["id"], c_empty["id"]}

    # Search by phone and name.
    res_phone = await client.get("/api/khata/customers?search=0000012", headers=gym_a.owner_headers)
    assert [r["id"] for r in res_phone.json()["data"]] == [c_give["id"]]

    res_name = await client.get("/api/khata/customers?search=chetan", headers=gym_a.owner_headers)
    assert [r["id"] for r in res_name.json()["data"]] == [c_settled["id"]]


async def test_running_balance_window_and_entry_validation(
    client: AsyncClient, gym_a: GymContext
):
    customer = (
        await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "Ledger Customer"},
        )
    ).json()
    cid = customer["id"]

    d1 = (today_ist() - timedelta(days=3)).isoformat()
    d2 = (today_ist() - timedelta(days=2)).isoformat()
    d3 = (today_ist() - timedelta(days=1)).isoformat()

    # Chronological order: +1000 -> +1500 -> +1100 -> +900
    e1 = (
        await client.post(
            f"/api/khata/customers/{cid}/entries",
            headers=gym_a.owner_headers,
            json={"entryType": "GAVE", "amount": 1000, "entryDate": d1, "paymentMode": "CASH"},
        )
    ).json()
    e2 = (
        await client.post(
            f"/api/khata/customers/{cid}/entries",
            headers=gym_a.owner_headers,
            json={"entryType": "GAVE", "amount": 500, "entryDate": d2, "paymentMode": "UPI"},
        )
    ).json()
    e3 = (
        await client.post(
            f"/api/khata/customers/{cid}/entries",
            headers=gym_a.owner_headers,
            json={"entryType": "GOT", "amount": 400, "entryDate": d2, "note": "Part payment"},
        )
    ).json()
    e4 = (
        await client.post(
            f"/api/khata/customers/{cid}/entries",
            headers=gym_a.owner_headers,
            json={"entryType": "GOT", "amount": 200, "entryDate": d3},
        )
    ).json()

    # Page 1 (newest 2): e4 (900), e3 (1100).
    p1 = await client.get(f"/api/khata/customers/{cid}/entries?page=1&page_size=2", headers=gym_a.owner_headers)
    assert p1.status_code == 200
    p1_data = p1.json()["data"]
    assert [row["id"] for row in p1_data] == [e4["id"], e3["id"]]
    assert [Decimal(str(row["runningBalance"])) for row in p1_data] == [
        Decimal("900.00"),
        Decimal("1100.00"),
    ]

    # Page 2 (oldest 2): e2 (1500), e1 (1000).
    p2 = await client.get(f"/api/khata/customers/{cid}/entries?page=2&page_size=2", headers=gym_a.owner_headers)
    assert p2.status_code == 200
    p2_data = p2.json()["data"]
    assert [row["id"] for row in p2_data] == [e2["id"], e1["id"]]
    assert [Decimal(str(row["runningBalance"])) for row in p2_data] == [
        Decimal("1500.00"),
        Decimal("1000.00"),
    ]

    # Validation checks: future date, non-positive amount, note > 300 chars.
    future = (today_ist() + timedelta(days=1)).isoformat()
    r_future = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GAVE", "amount": 100, "entryDate": future},
    )
    assert r_future.status_code == 422

    r_zero = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GAVE", "amount": 0},
    )
    assert r_zero.status_code == 422

    r_long_note = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GAVE", "amount": 100, "note": "x" * 301},
    )
    assert r_long_note.status_code == 422


async def test_old_records_immutable_and_sales_listed(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)

    customer = KhataCustomer(
        id=uuid4(),
        gymId=gid,
        name="Imported Customer",
        phone="+919000000021",
        isDeleted=False,
    )
    db_session.add(customer)
    await db_session.flush()

    old_entry = KhataEntry(
        id=uuid4(),
        gymId=gid,
        customerId=customer.id,
        entryType="GAVE",
        amount=Decimal("750.00"),
        entryDate=today_ist() - timedelta(days=10),
        note="Old ledger entry",
        source="OLD_RECORD",
        sourceKey="entry-key-1",
        isDeleted=False,
    )
    manual_entry = KhataEntry(
        id=uuid4(),
        gymId=gid,
        customerId=customer.id,
        entryType="GOT",
        amount=Decimal("250.00"),
        entryDate=today_ist(),
        note="Manual payment",
        source="MANUAL",
        isDeleted=False,
    )
    sale = KhataSale(
        id=uuid4(),
        gymId=gid,
        customerId=customer.id,
        customerName="Imported Customer",
        billNumber="BILL-101",
        saleDate=today_ist() - timedelta(days=10),
        total=Decimal("750.00"),
        received=Decimal("0.00"),
        paymentMode="CREDIT",
        status="UNPAID",
        sourceKey="sale-key-1",
    )
    db_session.add_all([old_entry, manual_entry, sale])
    await db_session.flush()

    db_session.add(
        KhataSaleItem(
            id=uuid4(),
            saleId=sale.id,
            name="Creatine 250g",
            quantity=Decimal("1.00"),
            price=Decimal("750.00"),
            amount=Decimal("750.00"),
            matchedBy="FILE",
        )
    )
    await db_session.commit()

    # Old record edit and delete return 409.
    edit_old = await client.put(
        f"/api/khata/entries/{old_entry.id}",
        headers=gym_a.owner_headers,
        json={"amount": 800},
    )
    assert edit_old.status_code == 409

    del_old = await client.delete(
        f"/api/khata/entries/{old_entry.id}",
        headers=gym_a.owner_headers,
    )
    assert del_old.status_code == 409

    # Manual record edit and delete work.
    edit_manual = await client.put(
        f"/api/khata/entries/{manual_entry.id}",
        headers=gym_a.owner_headers,
        json={"amount": 300, "note": "Updated payment"},
    )
    assert edit_manual.status_code == 200
    assert Decimal(str(edit_manual.json()["amount"])) == Decimal("300.00")

    del_manual = await client.delete(
        f"/api/khata/entries/{manual_entry.id}",
        headers=gym_a.owner_headers,
    )
    assert del_manual.status_code == 204

    # Old sales list includes items.
    sales_res = await client.get(
        f"/api/khata/customers/{customer.id}/sales",
        headers=gym_a.owner_headers,
    )
    assert sales_res.status_code == 200
    sales_body = sales_res.json()
    assert sales_body["total"] == 1
    assert sales_body["data"][0]["billNumber"] == "BILL-101"
    assert sales_body["data"][0]["source"] == "OLD_RECORD"
    assert len(sales_body["data"][0]["items"]) == 1
    assert sales_body["data"][0]["items"][0]["name"] == "Creatine 250g"


async def test_delete_customer_refused_with_open_balance_and_allowed_when_settled(
    client: AsyncClient, gym_a: GymContext
):
    c = (
        await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "Balance Check User", "phone": "9000000031"},
        )
    ).json()
    cid = c["id"]

    await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GAVE", "amount": 500},
    )

    refused = await client.delete(f"/api/khata/customers/{cid}", headers=gym_a.owner_headers)
    assert refused.status_code == 409

    # Settle balance to 0.
    await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GOT", "amount": 500},
    )

    deleted = await client.delete(f"/api/khata/customers/{cid}", headers=gym_a.owner_headers)
    assert deleted.status_code == 204

    gone = await client.get(f"/api/khata/customers/{cid}", headers=gym_a.owner_headers)
    assert gone.status_code == 404

    # Phone of soft-deleted customer can be used for a new customer.
    recreated = await client.post(
        "/api/khata/customers",
        headers=gym_a.owner_headers,
        json={"name": "New Customer Same Phone", "phone": "9000000031"},
    )
    assert recreated.status_code == 201


async def test_staff_gets_403_and_manager_is_allowed(
    client: AsyncClient, gym_a: GymContext
):
    created = await client.post(
        "/api/khata/customers",
        headers=gym_a.manager_headers,
        json={"name": "Manager Created"},
    )
    assert created.status_code == 201
    cid = created.json()["id"]

    entry = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=gym_a.manager_headers,
        json={"entryType": "GAVE", "amount": 100},
    )
    assert entry.status_code == 201
    eid = entry.json()["id"]

    staff_checks = [
        ("GET", "/api/khata/customers", None),
        ("POST", "/api/khata/customers", {"name": "Blocked"}),
        ("GET", f"/api/khata/customers/{cid}", None),
        ("PUT", f"/api/khata/customers/{cid}", {"name": "Blocked"}),
        ("DELETE", f"/api/khata/customers/{cid}", None),
        ("GET", f"/api/khata/customers/{cid}/entries", None),
        ("POST", f"/api/khata/customers/{cid}/entries", {"entryType": "GAVE", "amount": 50}),
        ("GET", f"/api/khata/customers/{cid}/sales", None),
        ("PUT", f"/api/khata/entries/{eid}", {"amount": 50}),
        ("DELETE", f"/api/khata/entries/{eid}", None),
    ]
    for method, path, body in staff_checks:
        resp = await client.request(method, path, headers=gym_a.staff_headers, json=body)
        assert resp.status_code == 403, f"Expected 403 for {method} {path}, got {resp.status_code}"


async def test_cross_tenant_isolation_returns_404_and_hides_data(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    c_a = (
        await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "Gym A Khata Customer", "phone": "9000000041"},
        )
    ).json()
    cid = c_a["id"]

    e_a = (
        await client.post(
            f"/api/khata/customers/{cid}/entries",
            headers=gym_a.owner_headers,
            json={"entryType": "GAVE", "amount": 1200},
        )
    ).json()
    eid = e_a["id"]

    # Gym B list excludes Gym A customer and totals stay 0.
    list_b = await client.get("/api/khata/customers", headers=gym_b.owner_headers)
    assert list_b.status_code == 200
    assert list_b.json()["total"] == 0
    assert Decimal(str(list_b.json()["youWillGet"])) == Decimal("0.00")
    assert Decimal(str(list_b.json()["youWillGive"])) == Decimal("0.00")

    # Gym B gets 404 on every Gym A customer and entry endpoint.
    isolation_checks = [
        ("GET", f"/api/khata/customers/{cid}", None),
        ("PUT", f"/api/khata/customers/{cid}", {"name": "Tampered"}),
        ("DELETE", f"/api/khata/customers/{cid}", None),
        ("GET", f"/api/khata/customers/{cid}/entries", None),
        ("POST", f"/api/khata/customers/{cid}/entries", {"entryType": "GAVE", "amount": 100}),
        ("GET", f"/api/khata/customers/{cid}/sales", None),
        ("PUT", f"/api/khata/entries/{eid}", {"amount": 10}),
        ("DELETE", f"/api/khata/entries/{eid}", None),
    ]
    for method, path, body in isolation_checks:
        headers = gym_b.owner_headers if method == "GET" else make_csrf_headers(gym_b.owner_token)
        resp = await client.request(method, path, headers=headers, json=body)
        assert resp.status_code == 404, f"Expected 404 for {method} {path}, got {resp.status_code}"


async def test_double_post_entry_with_idempotency_key_creates_one_entry(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    c = (
        await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "Idempotent Khata User"},
        )
    ).json()
    cid = c["id"]

    key = str(uuid4())
    headers = {**gym_a.owner_headers, "Idempotency-Key": key}
    payload = {"entryType": "GAVE", "amount": 450, "note": "Protein credit", "paymentMode": "CASH"}

    r1 = await client.post(f"/api/khata/customers/{cid}/entries", json=payload, headers=headers)
    assert r1.status_code == 201, r1.text
    assert "Idempotent-Replay" not in r1.headers

    r2 = await client.post(f"/api/khata/customers/{cid}/entries", json=payload, headers=headers)
    assert r2.status_code == 201
    assert r2.headers.get("Idempotent-Replay") == "true"
    assert r2.json() == r1.json()

    await set_rls_gym(db_session, gym_a.id)
    count = await db_session.scalar(
        select(func.count(KhataEntry.id)).where(
            KhataEntry.gymId == UUID(gym_a.id),
            KhataEntry.customerId == UUID(cid),
            KhataEntry.isDeleted == False,
        )
    )
    assert count == 1


async def test_ist_today_at_0030_accepted_and_tomorrow_refused(
    client: AsyncClient, gym_a: GymContext, monkeypatch
):
    c = (
        await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "IST Date User"},
        )
    ).json()
    cid = c["id"]

    # Tomorrow in IST is refused.
    tomorrow = (today_ist() + timedelta(days=1)).isoformat()
    r_tomorrow = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GAVE", "amount": 100, "entryDate": tomorrow},
    )
    assert r_tomorrow.status_code == 422

    # At 00:30 IST (19:00 UTC previous day), today in India is accepted.
    class _FakeDatetime:
        @classmethod
        def now(cls, tz=None):
            utc_instant = datetime(2099, 6, 14, 19, 0, tzinfo=timezone.utc)
            return utc_instant.astimezone(tz) if tz else utc_instant.replace(tzinfo=None)

    monkeypatch.setattr(khata_schema, "datetime", _FakeDatetime)

    r_today = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GAVE", "amount": 100, "entryDate": "2099-06-15"},
    )
    assert r_today.status_code == 201, r_today.text

    r_default = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GOT", "amount": 50},
    )
    assert r_default.status_code == 201, r_default.text
    assert r_default.json()["entryDate"] == "2099-06-15"

    r_next_day = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GAVE", "amount": 100, "entryDate": "2099-06-16"},
    )
    assert r_next_day.status_code == 422


async def test_phone_validation_leading_zero_and_db_unique_index_409(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, monkeypatch
):
    for bad_phone in ("abc", "12345", "987654321", "+9112345", "98765abcde", "0000000000"):
        bad_res = await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "Bad Phone User", "phone": bad_phone},
        )
        assert bad_res.status_code == 422, f"Expected 422 for {bad_phone}"

    created = await client.post(
        "/api/khata/customers",
        headers=gym_a.owner_headers,
        json={"name": "Leading Zero User", "phone": "09876543210"},
    )
    assert created.status_code == 201, created.text
    cid = created.json()["id"]
    assert created.json()["phone"] == "+919876543210"

    bad_put = await client.put(
        f"/api/khata/customers/{cid}",
        headers=gym_a.owner_headers,
        json={"phone": "not-a-phone"},
    )
    assert bad_put.status_code == 422

    # Same number with another name is allowed; same normalized name returns 409.
    other_name = await client.post(
        "/api/khata/customers",
        headers=gym_a.owner_headers,
        json={"name": "Same Number User", "phone": "9876543210"},
    )
    assert other_name.status_code == 201

    dup_res = await client.post(
        "/api/khata/customers",
        headers=gym_a.owner_headers,
        json={"name": "  leading   zero  USER ", "phone": "9876543210"},
    )
    assert dup_res.status_code == 409

    # Bypass app check to verify the database partial unique index returns 409.
    async def _skip_check(*args, **kwargs):
        return None

    monkeypatch.setattr(khata_router, "_ensure_unique_phone", _skip_check)
    idx_res = await client.post(
        "/api/khata/customers",
        headers=gym_a.owner_headers,
        json={"name": "  leading   zero  user ", "phone": "9876543210"},
    )
    assert idx_res.status_code == 409

    # Direct DB insert also fails on the partial unique index.
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        KhataCustomer(
            id=uuid4(),
            gymId=UUID(gym_a.id),
            name="  LEADING   zero user  ",
            phone="+919876543210",
            isDeleted=False,
        )
    )
    with pytest.raises(IntegrityError):
        await db_session.flush()
    await db_session.rollback()

    # Delete customer, then reuse the same phone.
    del_res = await client.delete(f"/api/khata/customers/{cid}", headers=gym_a.owner_headers)
    assert del_res.status_code == 204
    reused = await client.post(
        "/api/khata/customers",
        headers=gym_a.owner_headers,
        json={"name": "Reused Phone User", "phone": "9876543210"},
    )
    assert reused.status_code == 201


async def test_amount_1e30_infinity_nan_and_decimals_422(
    client: AsyncClient, gym_a: GymContext
):
    c = (
        await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "Amount Check User"},
        )
    ).json()
    cid = c["id"]

    for bad_amount in (1e30, "1e30", "10000000000.00", "NaN", "Infinity", "10.123"):
        resp = await client.post(
            f"/api/khata/customers/{cid}/entries",
            headers=gym_a.owner_headers,
            json={"entryType": "GAVE", "amount": bad_amount},
        )
        assert resp.status_code == 422, f"Expected 422 for {bad_amount}, got {resp.status_code}"

    ok = await client.post(
        f"/api/khata/customers/{cid}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GAVE", "amount": "9999999999.99"},
    )
    assert ok.status_code == 201


async def test_entries_equal_date_and_created_at_order_by_seq(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    c = (
        await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "Seq Order User"},
        )
    ).json()
    cid = UUID(c["id"])
    gid = UUID(gym_a.id)
    same_date = today_ist()
    same_ts = datetime(2026, 1, 15, 10, 0, 0, tzinfo=timezone.utc)

    await set_rls_gym(db_session, gym_a.id)
    e0 = KhataEntry(
        id=uuid4(),
        gymId=gid,
        customerId=cid,
        entryType="GAVE",
        amount=Decimal("100.00"),
        entryDate=same_date,
        seq=0,
        createdAt=same_ts,
        updatedAt=same_ts,
        source="MANUAL",
        isDeleted=False,
    )
    e1 = KhataEntry(
        id=uuid4(),
        gymId=gid,
        customerId=cid,
        entryType="GOT",
        amount=Decimal("40.00"),
        entryDate=same_date,
        seq=1,
        createdAt=same_ts,
        updatedAt=same_ts,
        source="MANUAL",
        isDeleted=False,
    )
    e2 = KhataEntry(
        id=uuid4(),
        gymId=gid,
        customerId=cid,
        entryType="GAVE",
        amount=Decimal("50.00"),
        entryDate=same_date,
        seq=2,
        createdAt=same_ts,
        updatedAt=same_ts,
        source="MANUAL",
        isDeleted=False,
    )
    db_session.add_all([e0, e1, e2])
    await db_session.commit()

    res = await client.get(
        f"/api/khata/customers/{cid}/entries",
        headers=gym_a.owner_headers,
    )
    assert res.status_code == 200
    rows = res.json()["data"]
    assert [row["id"] for row in rows] == [str(e2.id), str(e1.id), str(e0.id)]
    assert [Decimal(str(row["runningBalance"])) for row in rows] == [
        Decimal("110.00"),
        Decimal("60.00"),
        Decimal("100.00"),
    ]


async def test_search_escapes_wildcards_and_matches_phone_digits(
    client: AsyncClient, gym_a: GymContext
):
    c_plain = (
        await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "Plain User", "phone": "9000000051"},
        )
    ).json()
    c_pct = (
        await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "50% User", "phone": "9000000052"},
        )
    ).json()
    c_under = (
        await client.post(
            "/api/khata/customers",
            headers=gym_a.owner_headers,
            json={"name": "Under_Score User", "phone": "9000000053"},
        )
    ).json()

    res_pct = await client.get("/api/khata/customers?search=%25", headers=gym_a.owner_headers)
    assert res_pct.status_code == 200
    assert [r["id"] for r in res_pct.json()["data"]] == [c_pct["id"]]

    res_under = await client.get("/api/khata/customers?search=_", headers=gym_a.owner_headers)
    assert res_under.status_code == 200
    assert [r["id"] for r in res_under.json()["data"]] == [c_under["id"]]

    res_digits = await client.get(
        "/api/khata/customers?search=90000-00051",
        headers=gym_a.owner_headers,
    )
    assert res_digits.status_code == 200
    assert [r["id"] for r in res_digits.json()["data"]] == [c_plain["id"]]

    res_plus_spaces = await client.get(
        "/api/khata/customers?search=%2B91%2090000%2000052",
        headers=gym_a.owner_headers,
    )
    assert res_plus_spaces.status_code == 200
    assert [r["id"] for r in res_plus_spaces.json()["data"]] == [c_pct["id"]]
