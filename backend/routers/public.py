"""
routers/public.py — Unauthenticated Public Endpoints
====================================================
Exposes public pricing tiers and maintenance/notice status.
All endpoints are GET-only (CSRF-safe) and rate-limited at 60/minute.
"""

from fastapi import APIRouter, Depends, Request
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core.database import get_async_db
from core.platform_settings import build_public_maintenance, get_setting
from core.rate_limit import rate_limit
from models import PlanTier

router = APIRouter()


@router.get("/plans")
@router.get("/plans/", include_in_schema=False)
@rate_limit("60/minute")
async def get_public_plans(
    request: Request,
    db: AsyncSession = Depends(get_async_db),
):
    """Return active, public subscription plan tiers ordered by sortOrder plus trialDays."""
    tiers = (
        await db.execute(
            select(PlanTier)
            .where(PlanTier.isActive == True, PlanTier.isPublic == True)
            .order_by(PlanTier.sortOrder.asc(), PlanTier.createdAt.asc())
        )
    ).scalars().all()
    trial_days = await get_setting(db, "trial_days")

    return {
        "plans": [
            {
                "code": tier.code,
                "name": tier.name,
                "description": tier.description,
                "priceMonthlyPaise": tier.priceMonthlyPaise,
                "priceYearlyPaise": tier.priceYearlyPaise,
                "whatsappCreditsMonthly": tier.whatsappCreditsMonthly,
                "maxMembers": tier.maxMembers,
                "maxStaff": tier.maxStaff,
                "maxBranches": tier.maxBranches,
                "features": list(tier.features) if tier.features is not None else [],
                "isHighlighted": bool(tier.isHighlighted),
                "sortOrder": tier.sortOrder,
            }
            for tier in tiers
        ],
        "trialDays": trial_days,
    }


@router.get("/maintenance")
@router.get("/maintenance/", include_in_schema=False)
@rate_limit("60/minute")
async def get_public_maintenance(
    request: Request,
    db: AsyncSession = Depends(get_async_db),
):
    """Return current maintenance notice/restriction status computed against UTC now."""
    maint = await get_setting(db, "maintenance")
    return build_public_maintenance(maint)
