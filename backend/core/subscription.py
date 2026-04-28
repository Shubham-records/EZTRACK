from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.sql import func
from fastapi import HTTPException, status
from models import GymSubscription, Member, User, Branch
from core.cache import LRUTTLCache

# Short TTL: plan-limit checks are write-time guards — 60s staleness is acceptable
# since over-limit by 1 for 60s is far less harmful than a DB query on every create.
_plan_limit_count_cache: LRUTTLCache = LRUTTLCache(maxsize=500, ttl=60)


def invalidate_plan_limit_cache(gym_id: str, resource: str) -> None:
    """Call after any successful create/delete of a plan-limited resource."""
    _plan_limit_count_cache.pop(f"{gym_id}:{resource}", None)


def _invalidate_plan_limit_local(payload: str) -> None:
    """Called by the pg_notify listener. payload = 'gym_id:resource'."""
    _plan_limit_count_cache.pop(payload, None)


async def broadcast_plan_limit_invalidation(gym_id: str, resource: str, db=None) -> None:
    """
    WA-03: Broadcast plan-limit cache invalidation to all workers via pg_notify.
    Call after invalidate_plan_limit_cache() on the write path so other workers
    drop their local cached count instead of serving up to 60 s of stale data.
    """
    from sqlalchemy import text
    # HIGH-W-01: unified 'gym_changed' channel; sub_payload = 'gym_id:resource'
    sub_payload = f"{gym_id}:{resource}"
    notify_sql = text("SELECT pg_notify('gym_changed', :payload)")
    try:
        if db is not None:
            await db.execute(notify_sql, {"payload": f"plan_limit:{sub_payload}"})
        else:
            from core.database import async_engine
            async with async_engine.connect() as conn:
                await conn.execute(notify_sql, {"payload": f"plan_limit:{sub_payload}"})
                await conn.commit()
    except Exception as exc:
        import logging
        logging.getLogger(__name__).error(
            "Failed to broadcast plan_limit invalidation for %s: %s", sub_payload, exc
        )


async def get_subscription(db: AsyncSession, gym_id: str):
    stmt = select(GymSubscription).where(GymSubscription.gymId == gym_id)
    result = await db.execute(stmt)
    return result.scalars().first()

FREE_TIER_LIMITS = {"members": 200, "staff": 3, "branches": 1}

async def check_plan_limit(db: AsyncSession, gym_id: str, resource: str):
    """
    SEC-05: Check if gym has reached plan limit for a resource type.
    When no GymSubscription row exists, free-tier limits apply (prevents unlimited bypass).

    SCH-07 (scope decision): Limits apply ONLY to: members, staff, branches.
    Invoices and ProteinStock entries are intentionally unlimited — they represent
    transactions and inventory, not seat/seat-like resources. Invoices may be created
    for walk-in customers (customerName, no memberId) independently of member count.
    If invoice or stock limits are ever needed, add maxInvoices/maxProducts fields to
    GymSubscription and extend this function + FREE_TIER_LIMITS accordingly.
    """
    sub = await get_subscription(db, gym_id)

    if resource not in {"members", "staff", "branches"}:
        return

    model_map = {
        "members":  (Member, Member.isDeleted == False),
        "staff":    (User,   User.isActive == True),
        "branches": (Branch, Branch.isActive == True),
    }

    if sub:
        max_count_map = {"members": sub.maxMembers, "staff": sub.maxStaff, "branches": sub.maxBranches}
        max_count = max_count_map.get(resource)
    else:
        max_count = FREE_TIER_LIMITS.get(resource)

    if not max_count:
        return  # zero or None = unlimited for this resource on this plan

    model, filter_clause = model_map[resource]
    _cache_key = f"{gym_id}:{resource}"
    _cached = _plan_limit_count_cache.get(_cache_key)
    if _cached is not None:
        count = _cached["data"]
    else:
        count = await db.scalar(
            select(func.count(model.id)).where(model.gymId == gym_id, filter_clause)
        )
        _plan_limit_count_cache.set(_cache_key, {"data": count})

    if count >= max_count:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"{resource.capitalize()} limit reached ({max_count}) for your current plan.",
        )
