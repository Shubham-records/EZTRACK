"""Tests for GST by bill type and migration 021."""

import asyncio
from decimal import Decimal
import importlib.util
from pathlib import Path
from uuid import UUID, uuid4

from alembic.migration import MigrationContext
from alembic.operations import Operations
import asyncpg
import pytest
from httpx import AsyncClient
from sqlalchemy import inspect, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, make_csrf_headers
from core.cache import get_async_gym_settings
from models import GymSettings, Invoice, ProteinStock


def _load_021():
    path = Path(__file__).resolve().parent.parent / "alembic" / "versions" / "021_gst_by_bill_type.py"
    spec = importlib.util.spec_from_file_location(f"alembic_{path.stem}", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _run_migration(conn, func):
    with Operations.context(MigrationContext.configure(conn)):
        func()


async def _set_gst_settings(
    client: AsyncClient,
    headers: dict[str, str],
    *,
    enable: bool = True,
    admission: float = 18,
    readmission: float = 18,
    renewal: float = 18,
    protein: float = 18,
    member_legacy: float = 99,
) -> None:
    res = await client.put(
        "/api/settings",
        headers=headers,
        json={
            "enableGST": enable,
            "memberGSTPercent": member_legacy,
            "admissionGSTPercent": admission,
            "reAdmissionGSTPercent": readmission,
            "renewalGSTPercent": renewal,
            "proteinGSTPercent": protein,
        },
    )
    assert res.status_code == 200, res.text


async def _seed_protein(db_session: AsyncSession, gym: GymContext) -> ProteinStock:
    product = ProteinStock(
        id=uuid4(),
        gymId=UUID(gym.id),
        ProductName="Whey Protein",
        Quantity=10,
        isDeleted=False,
    )
    db_session.add(product)
    await db_session.commit()
    return product


async def test_each_bill_type_uses_its_own_gst_percent_and_keeps_totals(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    headers = make_csrf_headers(gym_a.owner_token)
    await _set_gst_settings(
        client,
        headers,
        enable=True,
        admission=5,
        readmission=12,
        renewal=18,
        protein=28,
        member_legacy=99,
    )
    product = await _seed_protein(db_session, gym_a)

    # Admission uses admissionGSTPercent (5%), not memberGSTPercent.
    adm_res = await client.post(
        "/api/members",
        headers=headers,
        json={
            "Name": "GST Member",
            "PlanType": "Strength",
            "PlanPeriod": "Monthly",
            "DateOfJoining": "2026-12-01",
            "NextDuedate": "2026-12-31",
            "LastPaymentAmount": 1000,
            "paidAmount": 400,
            "paymentMode": "CASH",
        },
    )
    assert adm_res.status_code == 201, adm_res.text
    adm_body = adm_res.json()
    assert adm_body["LastPaymentAmount"] == 1000.0
    assert adm_body["latestInvoiceGstPercent"] == 5.0
    assert adm_body["latestInvoiceGstAmount"] == 47.62

    adm_inv = (
        await client.get(f"/api/invoices/{adm_body['latestInvoiceId']}", headers=headers)
    ).json()
    assert adm_inv["total"] == 1000.0
    assert adm_inv["balance"] == 600.0
    assert adm_inv["tax"] == 0.0
    assert adm_inv["gstPercent"] == 5.0
    assert adm_inv["gstAmount"] == 47.62

    receipt_no = adm_body["MembershipReceiptnumber"]

    # Re-Admission uses reAdmissionGSTPercent (12%).
    readm_res = await client.post(
        "/api/members/re-admission",
        headers=headers,
        json={
            "Name": "GST Member",
            "MembershipReceiptnumber": receipt_no,
            "PlanType": "Strength",
            "PlanPeriod": "Monthly",
            "DateOfReJoin": "2026-12-05",
            "NextDuedate": "2027-01-04",
            "LastPaymentAmount": 1000,
            "paidAmount": 1000,
            "paymentMode": "UPI",
        },
    )
    assert readm_res.status_code == 200, readm_res.text
    readm_body = readm_res.json()
    assert readm_body["latestInvoiceGstPercent"] == 12.0
    assert readm_body["latestInvoiceGstAmount"] == 107.14

    readm_inv = (
        await client.get(f"/api/invoices/{readm_body['latestInvoiceId']}", headers=headers)
    ).json()
    assert readm_inv["total"] == 1000.0
    assert readm_inv["balance"] == 0.0
    assert readm_inv["tax"] == 0.0
    assert readm_inv["gstPercent"] == 12.0
    assert readm_inv["gstAmount"] == 107.14

    # Renewal uses renewalGSTPercent (18%).
    ren_res = await client.post(
        "/api/members/renewal",
        headers=headers,
        json={
            "Name": "GST Member",
            "MembershipReceiptnumber": receipt_no,
            "PlanType": "Strength",
            "PlanPeriod": "Monthly",
            "NextDuedate": "2027-02-04",
            "LastPaymentAmount": 1000,
            "paidAmount": 500,
            "paymentMode": "CASH",
        },
    )
    assert ren_res.status_code == 200, ren_res.text
    ren_body = ren_res.json()
    assert ren_body["latestInvoiceGstPercent"] == 18.0
    assert ren_body["latestInvoiceGstAmount"] == 152.54

    ren_inv = (
        await client.get(f"/api/invoices/{ren_body['latestInvoiceId']}", headers=headers)
    ).json()
    assert ren_inv["total"] == 1000.0
    assert ren_inv["balance"] == 500.0
    assert ren_inv["tax"] == 0.0
    assert ren_inv["gstPercent"] == 18.0
    assert ren_inv["gstAmount"] == 152.54

    # Protein line item uses proteinGSTPercent (28%) even without invoiceType.
    prot_res = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Protein Buyer",
            "status": "PARTIAL",
            "paidAmount": 250,
            "paymentMode": "CASH",
            "items": [
                {
                    "description": "Whey Protein",
                    "quantity": 1,
                    "rate": 1000,
                    "amount": 1000,
                    "proteinStockId": str(product.id),
                }
            ],
        },
    )
    assert prot_res.status_code == 201, prot_res.text
    prot_body = prot_res.json()
    assert prot_body["total"] == 1000.0
    assert prot_body["balance"] == 750.0
    assert prot_body["tax"] == 0.0
    assert prot_body["gstPercent"] == 28.0
    assert prot_body["gstAmount"] == 218.75

    # Other bill types have no GST.
    other_res = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Locker Buyer",
            "status": "PAID",
            "paymentMode": "CASH",
            "items": [{"description": "Locker Fee", "quantity": 1, "rate": 1000, "amount": 1000}],
        },
    )
    assert other_res.status_code == 201, other_res.text
    other_body = other_res.json()
    assert other_body["invoiceType"] == "Other"
    assert other_body["gstPercent"] is None
    assert other_body["gstAmount"] == 0.0


async def test_discount_at_creation_and_payment_and_settings_lock(
    client: AsyncClient, gym_a: GymContext
):
    headers = make_csrf_headers(gym_a.owner_token)
    await _set_gst_settings(
        client, headers, enable=True, admission=18, protein=18
    )

    # Price 1000 with discount 100 and 18% GST gives gstAmount 137.29.
    disc_res = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Discount Buyer",
            "invoiceType": "Protein",
            "status": "PAID",
            "discount": 100,
            "gstPercent": 5,
            "items": [{"description": "Whey", "quantity": 1, "rate": 1000, "amount": 1000}],
        },
    )
    assert disc_res.status_code == 201, disc_res.text
    disc_body = disc_res.json()
    assert disc_body["total"] == 900.0
    assert disc_body["gstPercent"] == 18.0
    assert disc_body["gstAmount"] == 137.29

    # Create a partial admission bill and send a fake gstPercent.
    adm_res = await client.post(
        "/api/members",
        headers=headers,
        json={
            "Name": "Locked Bill Member",
            "PlanType": "Strength",
            "PlanPeriod": "Monthly",
            "DateOfJoining": "2026-12-01",
            "NextDuedate": "2026-12-31",
            "LastPaymentAmount": 1000,
            "paidAmount": 200,
            "paymentMode": "CASH",
            "gstPercent": 5,
        },
    )
    assert adm_res.status_code == 201, adm_res.text
    member_id = adm_res.json()["id"]
    inv_id = adm_res.json()["latestInvoiceId"]
    assert adm_res.json()["latestInvoiceGstPercent"] == 18.0
    assert adm_res.json()["latestInvoiceGstAmount"] == 152.54

    # Change settings later; the old bill must not change.
    await _set_gst_settings(
        client, headers, enable=False, admission=5, protein=5
    )

    old_inv = (await client.get(f"/api/invoices/{inv_id}", headers=headers)).json()
    assert old_inv["gstPercent"] == 18.0
    assert old_inv["gstAmount"] == 152.54

    # Update request cannot change gstPercent.
    patch_res = await client.patch(
        "/api/invoices/update",
        headers=headers,
        json={"id": inv_id, "customerName": "Locked Name", "gstPercent": 28},
    )
    assert patch_res.status_code == 200, patch_res.text
    assert patch_res.json()["gstPercent"] == 18.0
    assert patch_res.json()["gstAmount"] == 152.54

    # Discount at payment updates gstAmount to match the new total, not gstPercent.
    pay_res = await client.post(
        f"/api/invoices/{inv_id}/pay",
        headers=headers,
        json={"amount": 100, "discount": 100, "paymentMode": "CASH"},
    )
    assert pay_res.status_code == 200, pay_res.text
    pay_body = pay_res.json()
    assert pay_body["total"] == 900.0
    assert pay_body["balance"] == 600.0
    assert pay_body["gstPercent"] == 18.0
    assert pay_body["gstAmount"] == 137.29

    member_detail = (await client.get(f"/api/members/{member_id}", headers=headers)).json()
    assert member_detail["latestInvoiceGstPercent"] == 18.0
    assert member_detail["latestInvoiceGstAmount"] == 137.29


@pytest.mark.parametrize(
    ("enable_gst", "percent"),
    [
        (False, 18),
        (True, 0),
    ],
)
async def test_gst_off_or_zero_percent_sets_null_and_zero(
    client: AsyncClient, gym_a: GymContext, enable_gst: bool, percent: float
):
    headers = make_csrf_headers(gym_a.owner_token)
    await _set_gst_settings(
        client, headers, enable=enable_gst, admission=percent, protein=percent
    )

    adm_res = await client.post(
        "/api/members",
        headers=headers,
        json={
            "Name": "No GST Member",
            "PlanType": "Strength",
            "PlanPeriod": "Monthly",
            "DateOfJoining": "2026-12-01",
            "NextDuedate": "2026-12-31",
            "LastPaymentAmount": 1000,
            "paidAmount": 1000,
            "paymentMode": "CASH",
            "gstPercent": 12,
        },
    )
    assert adm_res.status_code == 201, adm_res.text
    adm_body = adm_res.json()
    assert adm_body["latestInvoiceGstPercent"] is None
    assert adm_body["latestInvoiceGstAmount"] == 0.0

    inv_res = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "No GST Buyer",
            "invoiceType": "Protein",
            "status": "PAID",
            "gstPercent": 12,
            "items": [{"description": "Whey", "quantity": 1, "rate": 1000, "amount": 1000}],
        },
    )
    assert inv_res.status_code == 201, inv_res.text
    inv_body = inv_res.json()
    assert inv_body["gstPercent"] is None
    assert inv_body["gstAmount"] == 0.0


@pytest.mark.parametrize(
    "field",
    ["admissionGSTPercent", "reAdmissionGSTPercent", "renewalGSTPercent"],
)
@pytest.mark.parametrize("bad_value", [-1, 101])
async def test_settings_put_rejects_out_of_range_gst_percent(
    client: AsyncClient, gym_a: GymContext, field: str, bad_value: float
):
    res = await client.put(
        "/api/settings",
        headers=make_csrf_headers(gym_a.owner_token),
        json={field: bad_value},
    )
    assert res.status_code == 422, res.text


async def _post_bill(client: AsyncClient, headers: dict[str, str], **item) -> dict:
    res = await client.post(
        "/api/invoices",
        headers=headers,
        json={
            "customerName": "Buyer",
            "status": "PAID",
            "items": [{"description": "Whey", "quantity": 1, "rate": 1000, "amount": 1000, **item}],
        },
    )
    assert res.status_code == 201, res.text
    return res.json()


async def test_new_bill_reads_the_database_not_the_cache(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    headers = make_csrf_headers(gym_a.owner_token)
    await _set_gst_settings(client, headers, protein=18)
    assert float((await get_async_gym_settings(UUID(gym_a.id), db_session)).proteinGSTPercent) == 18

    # Another worker changes the row. This worker keeps the old cache.
    await db_session.execute(
        update(GymSettings)
        .where(GymSettings.gymId == UUID(gym_a.id))
        .values(proteinGSTPercent=Decimal("5.00"))
    )
    await db_session.commit()

    product = await _seed_protein(db_session, gym_a)
    body = await _post_bill(client, headers, proteinStockId=str(product.id))
    assert body["gstPercent"] == 5.0


async def test_product_link_wins_over_the_product_name(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    headers = make_csrf_headers(gym_a.owner_token)
    await _set_gst_settings(client, headers, renewal=12, protein=28)
    product = await _seed_protein(db_session, gym_a)
    body = await _post_bill(
        client, headers, description="Renewal Whey", proteinStockId=str(product.id)
    )
    assert body["invoiceType"] == "Protein"
    assert body["gstPercent"] == 28.0


async def test_old_app_put_copies_member_gst_only_when_it_changes(
    client: AsyncClient, gym_a: GymContext
):
    headers = make_csrf_headers(gym_a.owner_token)
    await _set_gst_settings(client, headers, admission=5, readmission=12, renewal=28, member_legacy=18)
    keys = ("admissionGSTPercent", "reAdmissionGSTPercent", "renewalGSTPercent")

    same = await client.put("/api/settings", headers=headers, json={"memberGSTPercent": 18})
    assert [same.json()[k] for k in keys] == [5, 12, 28]

    changed = await client.put("/api/settings", headers=headers, json={"memberGSTPercent": 12})
    assert [changed.json()[k] for k in keys] == [12, 12, 12]


async def test_pending_entry_and_bulk_import_have_no_gst(
    client: AsyncClient, gym_a: GymContext
):
    headers = make_csrf_headers(gym_a.owner_token)
    await _set_gst_settings(client, headers)

    pending = await client.post(
        "/api/invoices/pending",
        headers=headers,
        json={
            "entityType": "external",
            "entityName": "Old Balance",
            "amount": 500,
            "notes": "Renewal balance",
            "dueDate": "2027-02-01",
        },
    )
    assert pending.status_code == 200, pending.text
    inv = (await client.get(f"/api/invoices/{pending.json()['id']}", headers=headers)).json()
    assert inv["gstPercent"] is None

    bulk = await client.post(
        "/api/invoices/bulk-create",
        headers=headers,
        json={"invoices": [{"customerName": "Imported", "total": 500, "invoiceType": "Renewal"}]},
    )
    assert bulk.status_code in (200, 201, 202), bulk.text
    listed = (await client.get("/api/invoices?page_size=50", headers=headers)).json()["data"]
    imported = [i for i in listed if i["customerName"] == "Imported"]
    assert len(imported) == 1
    assert imported[0]["gstPercent"] is None


async def test_created_invoice_id_is_only_the_bill_of_this_request(
    client: AsyncClient, gym_a: GymContext
):
    headers = make_csrf_headers(gym_a.owner_token)
    member = {
        "Name": "Bill Id Member",
        "PlanType": "Strength",
        "PlanPeriod": "Monthly",
        "DateOfJoining": "2026-12-01",
        "NextDuedate": "2026-12-31",
        "LastPaymentAmount": 1000,
        "paymentMode": "CASH",
    }
    adm = await client.post("/api/members", headers=headers, json=member)
    assert adm.status_code == 201, adm.text
    first_id = adm.json()["createdInvoiceId"]
    assert first_id == adm.json()["latestInvoiceId"]

    renewal = {**member, "MembershipReceiptnumber": adm.json()["MembershipReceiptnumber"]}
    # A back-dated bill: its date is before the date of the first bill.
    back_dated = {**renewal, "LastPaymentDate": "2026-01-05"}
    keyed = {**headers, "Idempotency-Key": str(uuid4())}
    first = await client.post("/api/members/renewal", headers=keyed, json=back_dated)
    assert first.status_code == 200, first.text
    new_id = first.json()["createdInvoiceId"]
    assert new_id and new_id != first_id
    replay = await client.post("/api/members/renewal", headers=keyed, json=back_dated)
    assert replay.json()["createdInvoiceId"] == new_id

    for path in ("/api/members/renewal", "/api/members/re-admission"):
        free = await client.post(path, headers=headers, json={**renewal, "LastPaymentAmount": 0})
        assert free.status_code == 200, free.text
        assert free.json()["createdInvoiceId"] is None
        assert free.json()["latestInvoiceId"]


async def test_settings_put_sends_the_cache_notify(
    client: AsyncClient, test_engine, gym_a: GymContext
):
    url = test_engine.url.set(drivername="postgresql").render_as_string(hide_password=False)
    conn = await asyncpg.connect(url)
    got: asyncio.Queue[str] = asyncio.Queue()
    try:
        await conn.add_listener("gym_changed", lambda *args: got.put_nowait(args[-1]))
        await _set_gst_settings(client, make_csrf_headers(gym_a.owner_token))
        assert await asyncio.wait_for(got.get(), 5) == f"settings:{gym_a.id}"
    finally:
        await conn.close()


async def test_migration_021_runs_twice_and_backfills_settings(
    test_engine, db_session: AsyncSession, gym_a: GymContext, gym_b: GymContext
):
    m021 = _load_021()

    await db_session.execute(
        update(GymSettings)
        .where(GymSettings.gymId == UUID(gym_a.id))
        .values(memberGSTPercent=Decimal("12.00"))
    )
    await db_session.execute(
        update(GymSettings)
        .where(GymSettings.gymId == UUID(gym_b.id))
        .values(memberGSTPercent=None)
    )
    old_inv_id = uuid4()
    db_session.add(
        Invoice(
            id=old_inv_id,
            gymId=UUID(gym_a.id),
            customerName="Old Invoice",
            subTotal=Decimal("500.00"),
            total=Decimal("500.00"),
            paidAmount=Decimal("500.00"),
            status="PAID",
            paymentMode="CASH",
            isDeleted=False,
        )
    )
    await db_session.commit()

    def check(conn):
        conn.execute(text('ALTER TABLE "Invoice" DROP COLUMN IF EXISTS "gstPercent"'))
        conn.execute(
            text(
                'ALTER TABLE "GymSettings" '
                'DROP COLUMN IF EXISTS "admissionGSTPercent", '
                'DROP COLUMN IF EXISTS "reAdmissionGSTPercent", '
                'DROP COLUMN IF EXISTS "renewalGSTPercent"'
            )
        )

        _run_migration(conn, m021.upgrade)
        _run_migration(conn, m021.upgrade)

        rows = {
            str(r["gymId"]): r
            for r in conn.execute(
                text(
                    'SELECT "gymId", "admissionGSTPercent", "reAdmissionGSTPercent", '
                    '"renewalGSTPercent" FROM "GymSettings"'
                )
            ).mappings()
        }
        for col in ("admissionGSTPercent", "reAdmissionGSTPercent", "renewalGSTPercent"):
            assert rows[gym_a.id][col] == Decimal("12.00")
            assert rows[gym_b.id][col] == Decimal("18.00")

        inv_gst = conn.execute(
            text('SELECT "gstPercent" FROM "Invoice" WHERE id = :id'),
            {"id": old_inv_id},
        ).scalar()
        assert inv_gst is None

        _run_migration(conn, m021.downgrade)
        _run_migration(conn, m021.downgrade)

        insp = inspect(conn)
        settings_cols = {c["name"] for c in insp.get_columns("GymSettings")}
        assert not settings_cols & {
            "admissionGSTPercent", "reAdmissionGSTPercent", "renewalGSTPercent"
        }
        assert "gstPercent" not in {c["name"] for c in insp.get_columns("Invoice")}

    async with test_engine.connect() as conn:
        trans = await conn.begin()
        try:
            await conn.run_sync(check)
        finally:
            await trans.rollback()
