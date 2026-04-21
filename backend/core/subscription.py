from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.sql import func
from fastapi import HTTPException, status
from models import GymSubscription, Member, User, Branch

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
    count = await db.scalar(
        select(func.count(model.id)).where(model.gymId == gym_id, filter_clause)
    )
    if count >= max_count:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"{resource.capitalize()} limit reached ({max_count}) for your current plan.",
        )
