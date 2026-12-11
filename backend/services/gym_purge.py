"""
services/gym_purge.py — Permanent Gym Purge & Trial Lifecycle Sweep
===================================================================
Handles:
  - purge_gym_data(db, gym_id, require_trial=True): atomically deletes all
    tenant data for a gym (respecting FK topological order via sorted_tables)
    inside one transaction, guarded by SELECT ... FOR UPDATE.
  - run_trial_lifecycle(db, now=None): marks expired trials with purgeAfter
    and readOnlyReason='trial_ended', and purges trial gyms past purgeAfter.
"""

import logging
import uuid
from datetime import datetime, timedelta, timezone

from sqlalchemy import or_, text
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

import models  # noqa: F401 — ensure all ORM tables are registered on Base.metadata
from core.cache import _invalidate_local
from core.database import Base
from core.dependencies import invalidate_gym_cache
from core.gym_access import invalidate_gym_access_cache
from core.platform_settings import get_setting
from core.subscription import invalidate_plan_limit_cache
from models import Gym, GymSubscription, LoginIdentity, User

logger = logging.getLogger(__name__)


def _ensure_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _coerce_col_value(col, gym_uuid: uuid.UUID):
    """Return UUID or str depending on the SQLAlchemy column type."""
    col_type = col.type
    if isinstance(col_type, PGUUID) or getattr(col_type, "as_uuid", False) or "UUID" in type(col_type).__name__.upper():
        return gym_uuid
    return str(gym_uuid)


def _build_gym_match_predicate(
    table,
    gym_uuid: uuid.UUID,
    visited: frozenset[str] = frozenset(),
):
    """Build a SQLAlchemy WHERE clause selecting rows belonging to `gym_uuid`."""
    if table.name in (Gym.__tablename__, GymSubscription.__tablename__):
        return None

    if "gymId" in table.c:
        col = table.c["gymId"]
        pred = col == _coerce_col_value(col, gym_uuid)
        if table.name == LoginIdentity.__tablename__:
            user_table = User.__table__
            pred = or_(
                pred,
                table.c.userId.in_(
                    select(user_table.c.id).where(
                        user_table.c.gymId == _coerce_col_value(user_table.c.gymId, gym_uuid)
                    )
                ),
            )
        return pred

    fk_preds = []
    for fk in table.foreign_keys:
        parent_table = fk.column.table
        if parent_table.name == table.name or parent_table.name in visited:
            continue
        if parent_table.name == Gym.__tablename__:
            fk_preds.append(fk.parent == _coerce_col_value(fk.parent, gym_uuid))
        else:
            parent_pred = _build_gym_match_predicate(
                parent_table,
                gym_uuid,
                visited | {table.name},
            )
            if parent_pred is not None:
                fk_preds.append(
                    fk.parent.in_(select(fk.column).where(parent_pred))
                )

    if not fk_preds:
        return None
    return or_(*fk_preds) if len(fk_preds) > 1 else fk_preds[0]


async def purge_gym_data(
    db: AsyncSession,
    gym_id: str | uuid.UUID,
    *,
    require_trial: bool = True,
) -> dict[str, int]:
    """Permanently delete a gym and all of its tenant data in a single transaction.

    When `require_trial=True` (the default for automated trial purges), re-checks
    inside the transaction with `SELECT ... FOR UPDATE` that the gym has a
    `GymSubscription` whose status is `'trial'`, refusing otherwise.
    """
    gym_uuid = uuid.UUID(str(gym_id))
    counts: dict[str, int] = {}

    try:
        gym_row = (
            await db.execute(
                select(Gym).where(Gym.id == gym_uuid).with_for_update()
            )
        ).scalars().first()
        if gym_row is None:
            raise ValueError(f"Gym {gym_uuid} not found")

        sub_row = (
            await db.execute(
                select(GymSubscription)
                .where(GymSubscription.gymId == gym_uuid)
                .with_for_update()
            )
        ).scalars().first()

        if require_trial and (sub_row is None or sub_row.status != "trial"):
            raise ValueError(
                f"Refusing to purge gym {gym_uuid}: subscription status is "
                f"{sub_row.status if sub_row else None!r} (expected 'trial')"
            )

        await db.execute(
            text("SELECT set_config('app.current_gym_id', :gid, true)"),
            {"gid": str(gym_uuid)},
        )

        for table in reversed(Base.metadata.sorted_tables):
            pred = _build_gym_match_predicate(table, gym_uuid)
            if pred is None:
                continue
            res = await db.execute(table.delete().where(pred))
            counts[table.name] = int(res.rowcount or 0)

        sub_table = GymSubscription.__table__
        sub_res = await db.execute(
            sub_table.delete().where(
                sub_table.c.gymId == _coerce_col_value(sub_table.c.gymId, gym_uuid)
            )
        )
        counts[sub_table.name] = int(sub_res.rowcount or 0)

        gym_table = Gym.__table__
        gym_res = await db.execute(
            gym_table.delete().where(
                gym_table.c.id == _coerce_col_value(gym_table.c.id, gym_uuid)
            )
        )
        counts[gym_table.name] = int(gym_res.rowcount or 0)

        await db.commit()
    except Exception:
        await db.rollback()
        raise

    gym_id_str = str(gym_uuid)
    invalidate_gym_cache(gym_id_str)
    invalidate_gym_access_cache(gym_id_str)
    _invalidate_local(gym_id_str)
    for resource in ("members", "staff", "branches"):
        invalidate_plan_limit_cache(gym_id_str, resource)

    non_zero = {k: v for k, v in counts.items() if v > 0}
    logger.info("Purged gym %s (deleted counts: %s)", gym_id_str, non_zero)
    return counts


async def run_trial_lifecycle(
    db: AsyncSession,
    now: datetime | None = None,
) -> dict[str, int]:
    """Process trial expiry grace periods and permanently purge expired trials.

    (a) For subscriptions with status='trial', trialEndsAt <= now, and purgeAfter IS NULL:
        set purgeAfter = trialEndsAt + trial_grace_days and readOnlyReason = 'trial_ended'.
    (b) For subscriptions with status='trial' and purgeAfter <= now:
        permanently delete the gym and all its data via purge_gym_data().
    """
    ref_now = _ensure_utc(now) if now is not None else datetime.now(timezone.utc)
    if ref_now is None:
        ref_now = datetime.now(timezone.utc)

    grace_val = await get_setting(db, "trial_grace_days")
    grace_days = int(grace_val) if grace_val is not None else 7

    expired_trials = (
        await db.execute(
            select(GymSubscription).where(
                GymSubscription.status == "trial",
                GymSubscription.trialEndsAt.is_not(None),
                GymSubscription.trialEndsAt <= ref_now,
                GymSubscription.purgeAfter.is_(None),
            )
        )
    ).scalars().all()

    marked_count = 0
    for sub in expired_trials:
        trial_end_utc = _ensure_utc(sub.trialEndsAt)
        if trial_end_utc is None:
            continue
        sub.purgeAfter = trial_end_utc + timedelta(days=grace_days)
        sub.readOnlyReason = "trial_ended"
        invalidate_gym_access_cache(str(sub.gymId))
        marked_count += 1

    if marked_count > 0:
        await db.commit()

    due_gym_ids = (
        await db.execute(
            select(GymSubscription.gymId).where(
                GymSubscription.status == "trial",
                GymSubscription.purgeAfter.is_not(None),
                GymSubscription.purgeAfter <= ref_now,
            )
        )
    ).scalars().all()
    # End the read transaction cleanly before per-gym purge transactions
    await db.commit()

    purged_count = 0
    for gid in due_gym_ids:
        try:
            await purge_gym_data(db, gid, require_trial=True)
            purged_count += 1
        except ValueError as exc:
            logger.info("Trial purge skipped for gym %s: %s", gid, exc)
        except Exception as exc:
            logger.error("Trial purge failed for gym %s: %s", gid, exc)

    return {"graceMarked": marked_count, "purged": purged_count}
