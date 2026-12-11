"""Tests for core/platform_settings.py and /api/superadmin/settings validation."""

from datetime import datetime, timedelta, timezone

import pytest
from httpx import AsyncClient
from sqlalchemy import update

from core.platform_settings import (
    PLATFORM_SETTING_DEFAULTS,
    get_setting,
    invalidate_platform_setting_cache,
    set_setting,
)
from core.security import get_password_hash
from core.superadmin_auth import create_superadmin_token
from models import PlatformSetting, SuperAdmin


@pytest.fixture
async def sa_headers(db_session):
    sa = SuperAdmin(
        username="settings_admin",
        password=get_password_hash("StrongAdminPass123!"),
    )
    db_session.add(sa)
    await db_session.commit()
    await db_session.refresh(sa)
    token = create_superadmin_token(sa.id)
    return {"Authorization": f"Bearer {token}"}


# ─── core/platform_settings.py ───────────────────────────────────────────────

async def test_get_setting_returns_defaults_when_empty(db_session):
    for key, expected in PLATFORM_SETTING_DEFAULTS.items():
        val = await get_setting(db_session, key)
        assert val == expected

    # Mutating returned mutable structures must not pollute cache/defaults
    rem = await get_setting(db_session, "expiry_reminder_days")
    rem.append(99)
    assert await get_setting(db_session, "expiry_reminder_days") == [7, 3, 1]


async def test_set_setting_persists_and_invalidates_cache(db_session):
    assert await get_setting(db_session, "trial_days") == 7

    # Out-of-band DB edit is served from 30s cache until invalidated or set_setting runs
    db_session.add(PlatformSetting(key="trial_days", value=21))
    await db_session.commit()
    assert await get_setting(db_session, "trial_days") == 7

    invalidate_platform_setting_cache("trial_days")
    assert await get_setting(db_session, "trial_days") == 21

    await set_setting(db_session, "trial_days", 30)
    assert await get_setting(db_session, "trial_days") == 30

    # Verify DB row reflects 30 even after cache clear
    await db_session.execute(
        update(PlatformSetting).where(PlatformSetting.key == "trial_days").values(value=30)
    )
    invalidate_platform_setting_cache("trial_days")
    assert await get_setting(db_session, "trial_days") == 30


# ─── /api/superadmin/settings Endpoints & Validation ─────────────────────────

async def test_superadmin_get_settings_returns_all_defaults(
    client: AsyncClient, sa_headers
):
    r = await client.get("/api/superadmin/settings", headers=sa_headers)
    assert r.status_code == 200, r.text
    assert r.json() == PLATFORM_SETTING_DEFAULTS


async def test_superadmin_put_settings_valid_values(
    client: AsyncClient, sa_headers
):
    now = datetime.now(timezone.utc)
    updates = {
        "trial_days": 14,
        "trial_grace_days": 3,
        "expiry_reminder_days": [15, 7, 3, 1],
        "maintenance": {
            "noticeActive": True,
            "noticeMessage": "Upgrade window",
            "noticeStartsAt": now.isoformat(),
            "noticeEndsAt": (now + timedelta(hours=2)).isoformat(),
            "restrictActive": False,
            "restrictMessage": "",
            "restrictStartsAt": None,
            "restrictEndsAt": None,
        },
        "whatsapp_credit_rates": {
            "marketing": 4,
            "utility": 1,
            "authentication": 1,
            "service": 0,
            "creditPricePaise": 75,
        },
    }

    for key, val in updates.items():
        r = await client.put(
            f"/api/superadmin/settings/{key}",
            json={"value": val},
            headers=sa_headers,
        )
        assert r.status_code == 200, f"{key}: {r.status_code} {r.text}"
        assert r.json()["key"] == key

    r_all = await client.get("/api/superadmin/settings", headers=sa_headers)
    assert r_all.status_code == 200
    data = r_all.json()
    assert data["trial_days"] == 14
    assert data["trial_grace_days"] == 3
    assert data["expiry_reminder_days"] == [15, 7, 3, 1]
    assert data["maintenance"]["noticeActive"] is True
    assert data["whatsapp_credit_rates"]["creditPricePaise"] == 75


@pytest.mark.parametrize(
    ("key", "bad_value"),
    [
        ("trial_days", -1),
        ("trial_days", 91),
        ("trial_days", True),
        ("trial_days", "7"),
        ("trial_days", 7.5),
        ("trial_grace_days", -1),
        ("trial_grace_days", 91),
        ("trial_grace_days", False),
        ("expiry_reminder_days", []),
        ("expiry_reminder_days", [1, 2, 3, 4, 5, 6]),
        ("expiry_reminder_days", [0]),
        ("expiry_reminder_days", [61]),
        ("expiry_reminder_days", [7, 7]),
        ("expiry_reminder_days", [True]),
        ("expiry_reminder_days", "7"),
        ("maintenance", "not-an-object"),
        ("maintenance", {"noticeActive": "yes"}),
        ("maintenance", {"noticeMessage": 123}),
        ("maintenance", {"noticeStartsAt": 12345}),
        ("maintenance", {"noticeStartsAt": "not-a-timestamp"}),
        ("maintenance", {"unknownKey": True}),
        (
            "maintenance",
            {
                "noticeStartsAt": "2026-12-12T10:00:00Z",
                "noticeEndsAt": "2026-12-12T09:00:00Z",
            },
        ),
        ("whatsapp_credit_rates", "not-an-object"),
        (
            "whatsapp_credit_rates",
            {
                "marketing": -1,
                "utility": 1,
                "authentication": 1,
                "service": 1,
                "creditPricePaise": 50,
            },
        ),
        (
            "whatsapp_credit_rates",
            {
                "marketing": True,
                "utility": 1,
                "authentication": 1,
                "service": 1,
                "creditPricePaise": 50,
            },
        ),
        (
            "whatsapp_credit_rates",
            {
                "marketing": 3,
                "utility": 1.5,
                "authentication": 1,
                "service": 1,
                "creditPricePaise": 50,
            },
        ),
        ("whatsapp_credit_rates", {"marketing": 3}),
    ],
)
async def test_superadmin_put_settings_validation_422(
    client: AsyncClient, sa_headers, key, bad_value
):
    r = await client.put(
        f"/api/superadmin/settings/{key}",
        json={"value": bad_value},
        headers=sa_headers,
    )
    assert r.status_code == 422, f"{key}={bad_value!r} -> {r.status_code} {r.text}"


async def test_superadmin_put_unknown_setting_key_404(
    client: AsyncClient, sa_headers
):
    r = await client.put(
        "/api/superadmin/settings/nonexistent_key",
        json={"value": 123},
        headers=sa_headers,
    )
    assert r.status_code == 404
