"""
core/platform_settings.py — Global Platform Settings with In-Process TTL Cache
===============================================================================
Reads/writes PlatformSetting JSONB rows with defaults and a 30-second
in-process LRUTTLCache invalidated immediately on set_setting().
"""

import copy
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import func
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core.cache import LRUTTLCache
from models.platform import PlatformSetting

PLATFORM_SETTING_TTL_SECONDS = 30
# Rows with this prefix are job claims of the WhatsApp worker, not settings.
WHATSAPP_JOB_KEY_PREFIX = "whatsapp_job_"

PLATFORM_SETTING_DEFAULTS: dict[str, Any] = {
    "trial_days": 7,
    "trial_grace_days": 7,
    "expiry_reminder_days": [7, 3, 1],
    "maintenance": {
        "noticeActive": False,
        "noticeMessage": "",
        "noticeStartsAt": None,
        "noticeEndsAt": None,
        "restrictActive": False,
        "restrictMessage": "",
        "restrictStartsAt": None,
        "restrictEndsAt": None,
    },
    "whatsapp_credit_rates": {
        "marketing": 3,
        "utility": 1,
        "authentication": 1,
        "service": 1,
        "creditPricePaise": 50,
    },
    "whatsapp_sending": {
        "stopped": False,
    },
}

_platform_settings_cache = LRUTTLCache(maxsize=64, ttl=PLATFORM_SETTING_TTL_SECONDS)


def invalidate_platform_setting_cache(key: str | None = None) -> None:
    """Drop a cached platform setting (or all cached platform settings)."""
    if key is None:
        _platform_settings_cache.clear()
    else:
        _platform_settings_cache.pop(key, None)


async def get_setting(db: AsyncSession, key: str) -> Any:
    """Return the stored platform setting for `key`, or its default if absent."""
    cached = _platform_settings_cache.get(key)
    if cached is not None:
        return copy.deepcopy(cached["value"])

    row = (
        await db.execute(select(PlatformSetting).where(PlatformSetting.key == key))
    ).scalars().first()

    if row is not None:
        val = copy.deepcopy(row.value)
    elif key in PLATFORM_SETTING_DEFAULTS:
        val = copy.deepcopy(PLATFORM_SETTING_DEFAULTS[key])
    else:
        return None

    _platform_settings_cache.set(key, {"value": copy.deepcopy(val)})
    return val


async def get_all_settings(db: AsyncSession) -> dict[str, Any]:
    """Return all known platform settings merged with stored overrides."""
    result = copy.deepcopy(PLATFORM_SETTING_DEFAULTS)
    rows = (await db.execute(select(PlatformSetting))).scalars().all()
    for row in rows:
        if row.key.startswith(WHATSAPP_JOB_KEY_PREFIX):
            continue
        val = copy.deepcopy(row.value)
        result[row.key] = val
        _platform_settings_cache.set(row.key, {"value": copy.deepcopy(val)})
    for key, default_val in result.items():
        if _platform_settings_cache.get(key) is None:
            _platform_settings_cache.set(key, {"value": copy.deepcopy(default_val)})
    return result


async def set_setting(db: AsyncSession, key: str, value: Any) -> Any:
    """Upsert a platform setting in PostgreSQL and invalidate its cache entry."""
    stmt = (
        pg_insert(PlatformSetting)
        .values(key=key, value=value, updatedAt=func.now())
        .on_conflict_do_update(
            index_elements=[PlatformSetting.key],
            set_={"value": value, "updatedAt": func.now()},
        )
    )
    await db.execute(stmt)
    await db.commit()
    invalidate_platform_setting_cache(key)
    return copy.deepcopy(value)


def _parse_utc_dt(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)
    if isinstance(value, str) and value.strip():
        try:
            dt = datetime.fromisoformat(value.strip())
            return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)
        except ValueError:
            return None
    return None


def _is_window_active(active: bool, starts_at: Any, ends_at: Any, now: datetime) -> bool:
    if not active:
        return False
    start_dt = _parse_utc_dt(starts_at)
    end_dt = _parse_utc_dt(ends_at)
    if start_dt is not None and now < start_dt:
        return False
    if end_dt is not None and now > end_dt:
        return False
    return True


def build_public_maintenance(maint: Any, now: datetime | None = None) -> dict[str, Any]:
    """Compute public maintenance/notice payload with live window flags against UTC now."""
    maint_dict = maint if isinstance(maint, dict) else {}
    ref_now = _parse_utc_dt(now) if now is not None else datetime.now(timezone.utc)
    if ref_now is None:
        ref_now = datetime.now(timezone.utc)

    notice_active = bool(maint_dict.get("noticeActive", False))
    restrict_active = bool(maint_dict.get("restrictActive", False))

    return {
        "noticeActive": notice_active,
        "noticeMessage": maint_dict.get("noticeMessage", ""),
        "noticeStartsAt": maint_dict.get("noticeStartsAt"),
        "noticeEndsAt": maint_dict.get("noticeEndsAt"),
        "restrictActive": restrict_active,
        "restrictMessage": maint_dict.get("restrictMessage", ""),
        "restrictStartsAt": maint_dict.get("restrictStartsAt"),
        "restrictEndsAt": maint_dict.get("restrictEndsAt"),
        "noticeVisible": _is_window_active(
            notice_active,
            maint_dict.get("noticeStartsAt"),
            maint_dict.get("noticeEndsAt"),
            ref_now,
        ),
        "restrictInEffect": _is_window_active(
            restrict_active,
            maint_dict.get("restrictStartsAt"),
            maint_dict.get("restrictEndsAt"),
            ref_now,
        ),
    }
