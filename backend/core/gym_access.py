"""
core/gym_access.py — Gym Read-Only Access State & TTL Cache
=============================================================
Computes whether an authenticated gym is restricted to read-only access
due to trial expiry, plan expiry/cancellation, or platform maintenance,
with a 30-second per-gym in-process LRUTTLCache.
"""

import copy
import uuid
from datetime import datetime, timezone
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core.cache import LRUTTLCache
from core.platform_settings import build_public_maintenance, get_setting
from models import GymSubscription

GYM_ACCESS_TTL_SECONDS = 30
_gym_access_cache = LRUTTLCache(maxsize=1000, ttl=GYM_ACCESS_TTL_SECONDS)


def invalidate_gym_access_cache(gym_id: str | uuid.UUID | None = None) -> None:
    """Invalidate cached access state for one gym, or clear all entries when gym_id is None."""
    if gym_id is None:
        _gym_access_cache.clear()
    else:
        _gym_access_cache.pop(str(gym_id), None)


def get_cached_gym_access_state(gym_id: str | uuid.UUID) -> dict[str, Any] | None:
    """Return the cached access state for a gym, or None on a cache miss (no DB access)."""
    cached = _gym_access_cache.get(str(gym_id))
    return copy.deepcopy(cached) if cached is not None else None


def _ensure_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _iso(dt: datetime | None) -> str | None:
    return dt.isoformat() if dt is not None else None


async def get_gym_access_state(db: AsyncSession, gym_id: str | uuid.UUID) -> dict[str, Any]:
    """Return read-only status, reason, dates, and public maintenance state for a gym."""
    gym_key = str(gym_id)
    cached = _gym_access_cache.get(gym_key)
    if cached is not None:
        return copy.deepcopy(cached)

    gym_uuid = uuid.UUID(gym_key)
    sub = (
        await db.execute(
            select(GymSubscription).where(GymSubscription.gymId == gym_uuid)
        )
    ).scalars().first()

    maint = await get_setting(db, "maintenance")
    now = datetime.now(timezone.utc)
    public_maint = build_public_maintenance(maint, now=now)

    trial_ends_at = _ensure_utc(sub.trialEndsAt) if sub else None
    current_period_end = _ensure_utc(sub.currentPeriodEnd) if sub else None
    purge_after = _ensure_utc(sub.purgeAfter) if sub else None

    sub_read_only = False
    sub_reason: str | None = None
    sub_message: str | None = None

    if sub is not None:
        if sub.status == "trial" and trial_ends_at is not None and trial_ends_at <= now:
            sub_read_only = True
            sub_reason = "trial_ended"
            sub_message = "Your free trial has ended. Please subscribe to a plan to continue making changes."
        elif sub.status in ("active", "past_due") and current_period_end is not None and current_period_end <= now:
            sub_read_only = True
            sub_reason = "plan_expired"
            sub_message = "Your subscription plan has expired. Please renew your plan to continue making changes."
        elif sub.status == "cancelled":
            sub_read_only = True
            sub_reason = "plan_expired"
            sub_message = "Your subscription has been cancelled. Please renew your plan to continue making changes."

    if public_maint.get("restrictInEffect"):
        read_only = True
        reason: str | None = "maintenance"
        message: str | None = (
            public_maint.get("restrictMessage")
            or "Platform is currently in read-only maintenance mode."
        )
    else:
        read_only = sub_read_only
        reason = sub_reason
        message = sub_message

    state: dict[str, Any] = {
        "readOnly": read_only,
        "reason": reason,
        "message": message,
        "trialEndsAt": _iso(trial_ends_at),
        "currentPeriodEnd": _iso(current_period_end),
        "purgeAfter": _iso(purge_after),
        "maintenance": public_maint,
    }
    _gym_access_cache.set(gym_key, copy.deepcopy(state))
    return state
