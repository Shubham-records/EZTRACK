"""
core/coupons.py - coupon validation and price math for plan checkout.

All money is in paise. A coupon grants `durationMonths` months of the plan per
redemption; without a coupon an order is for one month at the monthly price.
"""

import calendar
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import func
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from models import Coupon, CouponRedemption, PlanTier


class CouponError(Exception):
    """Raised with a user-facing reason when a coupon cannot be applied."""

    def __init__(self, reason: str, code: str = "COUPON_INVALID"):
        super().__init__(reason)
        self.reason = reason
        self.code = code


@dataclass
class PriceQuote:
    amount: int
    discount: int
    finalAmount: int
    months: int
    coupon: Coupon | None


def normalize_code(code: str | None) -> str | None:
    if code is None:
        return None
    cleaned = code.strip().upper()
    return cleaned or None


def add_months(dt: datetime, months: int) -> datetime:
    month_index = dt.month - 1 + months
    year = dt.year + month_index // 12
    month = month_index % 12 + 1
    day = min(dt.day, calendar.monthrange(year, month)[1])
    return dt.replace(year=year, month=month, day=day)


def _utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)


def compute_discount(coupon: Coupon, amount: int) -> int:
    if coupon.discountType == "percent":
        discount = amount * int(coupon.discountValue) // 100
    else:
        discount = int(coupon.discountValue)
    return max(0, min(discount, amount))


async def load_active_tier(db: AsyncSession, plan_tier_id: uuid.UUID) -> PlanTier:
    tier = (await db.execute(select(PlanTier).where(PlanTier.id == plan_tier_id))).scalars().first()
    if tier is None or not tier.isActive:
        raise CouponError("Plan not found or no longer available", code="PLAN_UNAVAILABLE")
    return tier


async def validate_coupon(
    db: AsyncSession, coupon: Coupon | None, gym_id: uuid.UUID, tier: PlanTier
) -> Coupon:
    """Raise CouponError describing why the coupon cannot be used, else return it."""
    if coupon is None:
        raise CouponError("Invalid coupon code")
    if not coupon.active:
        raise CouponError("This coupon is inactive")
    now = datetime.now(timezone.utc)
    if _utc(coupon.validFrom) and _utc(coupon.validFrom) > now:
        raise CouponError("This coupon is not valid yet")
    if _utc(coupon.validUntil) and _utc(coupon.validUntil) <= now:
        raise CouponError("This coupon has expired")
    if coupon.planTierIds is not None and str(tier.id) not in {str(x) for x in coupon.planTierIds}:
        raise CouponError("This coupon is not valid for the selected plan")
    if coupon.maxRedemptions is not None and coupon.redeemedCount >= coupon.maxRedemptions:
        raise CouponError("This coupon has reached its usage limit")
    if coupon.perGymLimit is not None:
        used = (
            await db.execute(
                select(func.count(CouponRedemption.id)).where(
                    CouponRedemption.couponId == coupon.id,
                    CouponRedemption.gymId == gym_id,
                )
            )
        ).scalar() or 0
        if used >= coupon.perGymLimit:
            raise CouponError("This coupon has already been used by your gym")
    return coupon


async def get_coupon_by_code(db: AsyncSession, code: str, for_update: bool = False) -> Coupon | None:
    stmt = select(Coupon).where(Coupon.code == code)
    if for_update:
        stmt = stmt.with_for_update()
    return (await db.execute(stmt)).scalars().first()


async def build_quote(
    db: AsyncSession,
    gym_id: uuid.UUID,
    tier: PlanTier,
    code: str | None,
    for_update: bool = False,
) -> PriceQuote:
    code = normalize_code(code)
    if code is None:
        amount = int(tier.priceMonthlyPaise)
        return PriceQuote(amount=amount, discount=0, finalAmount=amount, months=1, coupon=None)
    coupon = await get_coupon_by_code(db, code, for_update=for_update)
    await validate_coupon(db, coupon, gym_id, tier)
    months = int(coupon.durationMonths or 1)
    amount = int(tier.priceMonthlyPaise) * months
    discount = compute_discount(coupon, amount)
    return PriceQuote(amount=amount, discount=discount, finalAmount=amount - discount, months=months, coupon=coupon)


def serialize_coupon_info(coupon: Coupon | None) -> dict[str, Any] | None:
    if coupon is None:
        return None
    return {
        "code": coupon.code,
        "description": coupon.description,
        "discountType": coupon.discountType,
        "discountValue": int(coupon.discountValue),
        "durationMonths": int(coupon.durationMonths or 1),
    }
