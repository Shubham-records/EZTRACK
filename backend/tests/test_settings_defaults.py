"""Tests for the gym settings defaults in GET and PUT /api/settings."""

from datetime import date, timedelta
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext
from core.gym_settings_defaults import (
    GYM_SETTINGS_DEFAULTS,
    MIN_ONE_FIELDS,
    effective_setting,
)
from models import GymSettings, Member, ProteinStock
from routers.settings import _FIELD_LABELS

# Fields whose default is not null.
FILLED_FIELDS = [k for k, v in GYM_SETTINGS_DEFAULTS.items() if v is not None]


async def _row(db: AsyncSession, gym: GymContext) -> GymSettings | None:
    result = await db.execute(
        select(GymSettings)
        .where(GymSettings.gymId == UUID(gym.id))
        .execution_options(populate_existing=True)
    )
    return result.scalars().first()


async def _set_row(db: AsyncSession, gym: GymContext, **values) -> None:
    await db.execute(
        update(GymSettings).where(GymSettings.gymId == UUID(gym.id)).values(**values)
    )
    await db.commit()


async def _set_all_null(db: AsyncSession, gym: GymContext) -> None:
    await _set_row(db, gym, **{key: None for key in GYM_SETTINGS_DEFAULTS})


def _assert_defaults(body: dict) -> None:
    for key, expected in GYM_SETTINGS_DEFAULTS.items():
        assert body[key] == expected, key
        assert type(body[key]) is type(expected), key


async def test_gym_without_row_gets_all_defaults(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await db_session.execute(
        delete(GymSettings).where(GymSettings.gymId == UUID(gym_a.id))
    )
    await db_session.commit()

    resp = await client.get("/api/settings", headers=gym_a.owner_headers)

    assert resp.status_code == 200, resp.text
    _assert_defaults(resp.json())
    assert await _row(db_session, gym_a) is None


async def test_null_row_gets_defaults_and_get_does_not_write(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await _set_all_null(db_session, gym_a)
    updated_at = (await _row(db_session, gym_a)).updatedAt

    resp = await client.get("/api/settings", headers=gym_a.owner_headers)

    assert resp.status_code == 200, resp.text
    _assert_defaults(resp.json())
    row = await _row(db_session, gym_a)
    for key in GYM_SETTINGS_DEFAULTS:
        assert getattr(row, key) is None, key
    assert row.updatedAt == updated_at


async def test_stored_zero_and_false_are_returned(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    """A 0 in a zero-ok field and a False are real values."""
    stored = {
        "admissionFee": 0,
        "reAdmissionFee": 0,
        "readmissionDiscount": 0,
        "memberGSTPercent": 0,
        "admissionGSTPercent": 0,
        "reAdmissionGSTPercent": 0,
        "renewalGSTPercent": 0,
        "proteinGSTPercent": 0,
        "showGSTBreakup": False,
        "enableWhatsAppReminders": False,
    }
    await _set_row(db_session, gym_a, **stored)

    resp = await client.get("/api/settings", headers=gym_a.owner_headers)

    assert resp.status_code == 200, resp.text
    body = resp.json()
    for key, expected in stored.items():
        assert body[key] == expected, key
        assert body[key] is not None, key


@pytest.mark.parametrize("old_value", [0, -3])
async def test_old_value_below_one_is_read_as_default_without_write(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, old_value: int
):
    await _set_row(db_session, gym_a, **{key: old_value for key in MIN_ONE_FIELDS})

    got = await client.get("/api/settings", headers=gym_a.owner_headers)
    saved = await client.put(
        "/api/settings", json={"invoicePrefix": "ABC-"}, headers=gym_a.owner_headers
    )

    assert got.status_code == 200, got.text
    assert saved.status_code == 200, saved.text
    row = await _row(db_session, gym_a)
    for key in MIN_ONE_FIELDS:
        assert got.json()[key] == GYM_SETTINGS_DEFAULTS[key], key
        assert saved.json()[key] == GYM_SETTINGS_DEFAULTS[key], key
        assert getattr(row, key) == old_value, key


async def test_full_form_from_get_can_be_saved(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    """An older app sends the whole form. A gym with old values must pass."""
    await _set_row(db_session, gym_a, **{key: 0 for key in MIN_ONE_FIELDS})
    form = (await client.get("/api/settings", headers=gym_a.owner_headers)).json()
    form = {key: form[key] for key in GYM_SETTINGS_DEFAULTS}

    resp = await client.put("/api/settings", json=form, headers=gym_a.owner_headers)

    assert resp.status_code == 200, resp.text


@pytest.mark.parametrize("key", sorted(MIN_ONE_FIELDS))
@pytest.mark.parametrize("value", [0, -1])
async def test_put_below_one_is_rejected(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, key: str, value: int
):
    resp = await client.put(
        "/api/settings",
        json={key: value, "invoicePrefix": "NEW-"},
        headers=gym_a.owner_headers,
    )

    assert resp.status_code == 422, resp.text
    assert resp.json()["detail"] == f"{_FIELD_LABELS[key]} must be 1 or more."
    row = await _row(db_session, gym_a)
    assert getattr(row, key) == GYM_SETTINGS_DEFAULTS[key]
    assert row.invoicePrefix == GYM_SETTINGS_DEFAULTS["invoicePrefix"]


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("admissionFee", -1),
        ("admissionFee", 10_000_000_000),
        ("reAdmissionFee", -0.5),
        ("readmissionDiscount", -1),
        ("readmissionDiscount", 101),
        ("memberGSTPercent", -1),
        ("memberGSTPercent", 100.5),
        ("admissionGSTPercent", -1),
        ("admissionGSTPercent", 100.5),
        ("reAdmissionGSTPercent", -1),
        ("reAdmissionGSTPercent", 100.5),
        ("renewalGSTPercent", -1),
        ("renewalGSTPercent", 100.5),
        ("proteinGSTPercent", 101),
    ],
)
async def test_put_out_of_range_zero_ok_field_is_rejected(
    client: AsyncClient, gym_a: GymContext, key: str, value: float
):
    resp = await client.put("/api/settings", json={key: value}, headers=gym_a.owner_headers)

    assert resp.status_code == 422, resp.text
    assert resp.json()["detail"].startswith(f"{_FIELD_LABELS[key]} must be ")


async def test_put_accepts_limits(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    values = {
        **{key: 1 for key in MIN_ONE_FIELDS},
        "admissionFee": 0,
        "reAdmissionFee": 0,
        "readmissionDiscount": 100,
        "memberGSTPercent": 0,
        "admissionGSTPercent": 0,
        "reAdmissionGSTPercent": 5,
        "renewalGSTPercent": 12,
        "proteinGSTPercent": 100,
    }

    resp = await client.put("/api/settings", json=values, headers=gym_a.owner_headers)

    assert resp.status_code == 200, resp.text
    for key, expected in values.items():
        assert resp.json()[key] == expected, key


@pytest.mark.parametrize("stored", ["", "   "])
async def test_stored_empty_text_is_read_as_default_without_write(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, stored: str
):
    text_keys = [k for k, v in GYM_SETTINGS_DEFAULTS.items() if isinstance(v, str)]
    await _set_row(db_session, gym_a, gstin=stored, **{key: stored for key in text_keys})

    resp = await client.get("/api/settings", headers=gym_a.owner_headers)

    assert resp.status_code == 200, resp.text
    body = resp.json()
    row = await _row(db_session, gym_a)
    for key in text_keys:
        assert body[key] == GYM_SETTINGS_DEFAULTS[key], key
        assert getattr(row, key) == stored, key
    assert body["gstin"] == stored  # no default: stays as stored


def test_effective_setting():
    assert effective_setting(None, "expiryRange") == GYM_SETTINGS_DEFAULTS["expiryRange"]
    old = SimpleNamespace(expiryRange=0, admissionFee=0, reorderPoint=None)
    assert effective_setting(old, "expiryRange") == GYM_SETTINGS_DEFAULTS["expiryRange"]
    assert effective_setting(old, "reorderPoint") == GYM_SETTINGS_DEFAULTS["reorderPoint"]
    assert effective_setting(old, "admissionFee") == 0
    assert effective_setting(SimpleNamespace(expiryRange=1), "expiryRange") == 1


# ---------------------------------------------------------------------------
# The other routes use the saved value, or the default for an old null or 0.
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(("stored", "expired"), [(50, True), (None, False), (0, False)])
async def test_member_routes_use_admission_expiry_days(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
    stored: int | None,
    expired: bool,
):
    await _set_row(db_session, gym_a, admissionExpiryDays=stored)
    member = Member(
        id=uuid4(),
        gymId=UUID(gym_a.id),
        Name="Old Member",
        MembershipReceiptnumber=1001,
        Mobile="+919876543210",
        branchId=UUID(gym_a.branch_id),
        NextDuedate=date.today() - timedelta(days=100),
        status_computed="Expired",
        isDeleted=False,
    )
    db_session.add(member)
    await db_session.commit()

    listed = await client.get("/api/members", headers=gym_a.owner_headers)
    detail = await client.get(f"/api/members/{member.id}", headers=gym_a.owner_headers)
    exported = await client.get("/api/members/export", headers=gym_a.owner_headers)
    updated = await client.put(
        f"/api/members/{member.id}",
        headers=gym_a.owner_headers,
        json={"Address": "New Address"},
    )

    for resp in (listed, detail, exported, updated):
        assert resp.status_code == 200, resp.text
    for body in (
        listed.json()["data"][0],
        detail.json(),
        exported.json()["data"][0],
        updated.json(),
    ):
        assert body["is_admission_expired"] is expired


async def test_very_large_admission_expiry_days_does_not_fail(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await _set_row(db_session, gym_a, admissionExpiryDays=99_999_999)
    member = Member(
        id=uuid4(),
        gymId=UUID(gym_a.id),
        Name="Member",
        MembershipReceiptnumber=1002,
        Mobile="+919876543211",
        branchId=UUID(gym_a.branch_id),
        NextDuedate=date.today(),
        status_computed="Active",
        isDeleted=False,
    )
    db_session.add(member)
    await db_session.commit()

    detail = await client.get(f"/api/members/{member.id}", headers=gym_a.owner_headers)
    updated = await client.put(
        f"/api/members/{member.id}",
        headers=gym_a.owner_headers,
        json={"Address": "New Address"},
    )

    for resp in (detail, updated):
        assert resp.status_code == 200, resp.text
        assert resp.json()["is_admission_expired"] is False


async def _add_protein(
    db: AsyncSession, gym: GymContext, name: str, qty: int, own_limit: int | None = None
) -> None:
    protein = ProteinStock(
        id=uuid4(),
        gymId=UUID(gym.id),
        ProductName=name,
        Brand="Brand",
        Quantity=qty,
        isDeleted=False,
    )
    db.add(protein)
    await db.flush()
    # Set an old product value in the row to verify that routes ignore it.
    await db.execute(
        update(ProteinStock)
        .where(ProteinStock.id == protein.id)
        .values(StockThreshold=own_limit)
    )
    await db.commit()


@pytest.mark.parametrize(
    ("stored", "low"),
    [(12, {"Three", "Eight", "Own"}), (None, {"Three", "Own"}), (0, {"Three", "Own"})],
)
async def test_low_stock_routes_use_gym_threshold(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
    stored: int | None,
    low: set[str],
):
    await _set_row(db_session, gym_a, lowStockThreshold=stored)
    await _add_protein(db_session, gym_a, "Three", 3)
    await _add_protein(db_session, gym_a, "Eight", 8)
    # The gym limit applies even when the row has an old product limit.
    await _add_protein(db_session, gym_a, "Own", 3, own_limit=2)
    # An archived product is not in a count or in a list.
    await _add_protein(db_session, gym_a, "Archived", 1)
    await db_session.execute(
        update(ProteinStock)
        .where(ProteinStock.ProductName == "Archived")
        .values(isDeleted=True)
    )
    await db_session.commit()

    async def get(url: str):
        resp = await client.get(url, headers=gym_a.owner_headers)
        assert resp.status_code == 200, (url, resp.text)
        return resp.json()

    listed = (await get("/api/proteins"))["data"]
    assert {p["ProductName"] for p in listed if p["isLowStock"]} == low
    filtered = (await get("/api/proteins?low_stock_only=true"))["data"]
    assert {p["ProductName"] for p in filtered} == low
    items = (await get("/api/proteins/low-stock"))["items"]
    assert {p["ProductName"] for p in items} == low
    assert (await get("/api/proteins/summary"))["lowStockCount"] == len(low)
    assert (await get("/api/dashboard/stats"))["lowStockItems"] == len(low)
    alerts = (await get("/api/dashboard/alerts"))["alerts"]
    assert len([a for a in alerts if a["type"] == "low_stock"]) == len(low)
    stock = (await get("/api/dashboard/stock-alerts"))["lowStock"]
    assert {p["productName"] for p in stock} == low
    analytics = (await get("/api/analytics/protein"))["lowStockItems"]
    assert {p["name"] for p in analytics} == low
    automation = await get("/api/automation/low-stock-items")
    assert {p["productName"] for p in automation} == low
    suggestions = await get("/api/automation/smart-suggestions")
    message = next(s["message"] for s in suggestions if s["action"] == "view_low_stock")
    assert message.startswith(f"{len(low)} product(s)")


async def test_protein_create_and_update_ignore_stock_threshold_and_return_gym_limit(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
):
    await _set_row(db_session, gym_a, lowStockThreshold=10)

    created = await client.post(
        "/api/proteins",
        headers=gym_a.owner_headers,
        json={"ProductName": "Whey", "Quantity": 7, "StockThreshold": 2},
    )
    assert created.status_code == 201, created.text
    created_body = created.json()
    assert created_body["isLowStock"] is True
    assert created_body["StockThreshold"] == 10

    updated = await client.put(
        f"/api/proteins/{created_body['id']}",
        headers=gym_a.owner_headers,
        json={"StockThreshold": 1},
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["StockThreshold"] == 10

    row = (
        await db_session.execute(
            select(ProteinStock)
            .where(ProteinStock.id == UUID(created_body["id"]))
            .execution_options(populate_existing=True)
        )
    ).scalars().first()
    assert row is not None
    assert row.StockThreshold is None


@pytest.mark.parametrize(
    ("stored", "soon", "past"), [(25, 2, 2), (None, 1, 1), (0, 1, 1)]
)
async def test_expiry_routes_use_alert_and_grace_days(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
    stored: int | None,
    soon: int,
    past: int,
):
    await _set_row(db_session, gym_a, expiryRange=stored, postExpiryGraceDays=stored)
    for number, offset in enumerate((5, 20, -5, -20)):
        db_session.add(
            Member(
                id=uuid4(),
                gymId=UUID(gym_a.id),
                Name=f"Member {number}",
                MembershipReceiptnumber=2000 + number,
                Mobile=f"+91987650000{number}",
                branchId=UUID(gym_a.branch_id),
                NextDuedate=date.today() + timedelta(days=offset),
                status_computed="Active" if offset > 0 else "Expired",
                isDeleted=False,
            )
        )
    await db_session.commit()

    alerts = await client.get("/api/dashboard/alerts", headers=gym_a.owner_headers)
    analytics = await client.get("/api/analytics/members", headers=gym_a.owner_headers)

    assert alerts.status_code == 200, alerts.text
    assert analytics.status_code == 200, analytics.text
    assert len([a for a in alerts.json()["alerts"] if a["type"] == "expiry"]) == soon + past
    body = analytics.json()
    # The names of these two keys are old. They hold the alert and grace counts.
    assert body["expiringIn7Days"] == soon
    assert body["expiringIn30Days"] == past
    assert body["expiryAlertDays"] == (stored or GYM_SETTINGS_DEFAULTS["expiryRange"])
    assert body["expiryGraceDays"] == (stored or GYM_SETTINGS_DEFAULTS["postExpiryGraceDays"])


@pytest.mark.parametrize(("stored", "count"), [(60, 2), (None, 1), (0, 1)])
async def test_stock_alerts_use_expiry_warning_days(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
    stored: int | None,
    count: int,
):
    await _set_row(db_session, gym_a, expiryWarningDays=stored)
    for offset in (20, 45):
        db_session.add(
            ProteinStock(
                id=uuid4(),
                gymId=UUID(gym_a.id),
                ProductName=f"In {offset} days",
                Quantity=50,
                ExpiryDate=date.today() + timedelta(days=offset),
                isDeleted=False,
            )
        )
    await db_session.commit()

    resp = await client.get("/api/dashboard/stock-alerts", headers=gym_a.owner_headers)

    assert resp.status_code == 200, resp.text
    assert len(resp.json()["expiring"]) == count


async def test_put_one_field_keeps_other_fields(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await _set_row(db_session, gym_a, expiryRange=12, invoicePrefix="ABC-", reorderPoint=None)

    resp = await client.put(
        "/api/settings", json={"reminderDaysBefore": 9}, headers=gym_a.owner_headers
    )

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["reminderDaysBefore"] == 9
    assert body["expiryRange"] == 12
    assert body["invoicePrefix"] == "ABC-"
    # The answer has the default. The row keeps the null.
    assert body["reorderPoint"] == GYM_SETTINGS_DEFAULTS["reorderPoint"]
    row = await _row(db_session, gym_a)
    assert row.reminderDaysBefore == 9
    assert row.expiryRange == 12
    assert row.invoicePrefix == "ABC-"
    assert row.reorderPoint is None


async def test_put_null_keeps_stored_value(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await _set_row(db_session, gym_a, expiryRange=12, enableGST=True, invoicePrefix="ABC-")

    resp = await client.put(
        "/api/settings",
        json={**{key: None for key in FILLED_FIELDS}, "invoicePrefix": ""},
        headers=gym_a.owner_headers,
    )

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["expiryRange"] == 12
    assert body["enableGST"] is True
    assert body["invoicePrefix"] == "ABC-"
    row = await _row(db_session, gym_a)
    assert row.expiryRange == 12
    assert row.enableGST is True
    assert row.invoicePrefix == "ABC-"


async def test_put_null_clears_gstin(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await _set_row(db_session, gym_a, gstin="27ABCDE1234F1Z5")

    resp = await client.put(
        "/api/settings", json={"gstin": None}, headers=gym_a.owner_headers
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["gstin"] is None
    assert (await _row(db_session, gym_a)).gstin is None
