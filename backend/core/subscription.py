from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.sql import func
from fastapi import HTTPException, status
from models.all_models import GymSubscription, Member, User, Branch

async def get_subscription(db: AsyncSession, gym_id: str):
    stmt = select(GymSubscription).where(GymSubscription.gymId == gym_id)
    result = await db.execute(stmt)
    return result.scalars().first()

async def check_plan_limit(db: AsyncSession, gym_id: str, resource: str):
    """Check if gym has reached plan limit for a resource type."""
    sub = await get_subscription(db, gym_id)
    if not sub:
        return  # No subscription = unlimited (free tier default/legacy)
    
    limits = {
        "members": (sub.maxMembers, Member, Member.isDeleted == False),
        "staff": (sub.maxStaff, User, User.isActive == True),
        "branches": (sub.maxBranches, Branch, Branch.isActive == True),
    }
    
    if resource not in limits:
        return
    
    max_count, model, filter_clause = limits[resource]
    if max_count:
        count = await db.scalar(
            select(func.count(model.id)).where(model.gymId == gym_id, filter_clause)
        )
        if count >= max_count:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN, 
                detail=f"{resource.capitalize()} limit reached ({max_count}) for your current plan."
            )
