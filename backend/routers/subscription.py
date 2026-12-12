"""
routers/subscription.py - Gym owner plan subscription & coupon checkout.

Owner-only. Exempt from GymReadOnlyMiddleware so expired / trial-ended gyms can renew.
Payments are coupon-only for now: a non-zero final amount returns 402 until a gateway exists.
"""

import logging
import uuid
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core.coupons import (
    CouponError,
    PriceQuote,
    add_months,
    build_quote,
    load_active_tier,
    serialize_coupon_info,
)
from core.database import get_async_db
from core.dependencies import get_current_gym, require_owner
from core.gym_access import get_gym_access_state, invalidate_gym_access_cache
from core.subscription import broadcast_plan_limit_invalidation, invalidate_plan_limit_cache
from models import CouponRedemption, Gym, GymSubscription, PlanPayment, PlanTier

logger = logging.getLogger(__name__)
router = APIRouter()


class QuoteRequest(BaseModel):
    planTierId: uuid.UUID
    couponCode: Optional[str] = Field(default=None, max_length=64)


def _iso(dt: datetime | None) -> str | None:
    return dt.isoformat() if dt is not None else None


def _utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)


def _serialize_tier(t: PlanTier) -> dict:
    return {
        "id": str(t.id),
        "code": t.code,
        "name": t.name,
        "description": t.description,
        "priceMonthlyPaise": int(t.priceMonthlyPaise),
        "whatsappCreditsMonthly": t.whatsappCreditsMonthly,
        "maxMembers": t.maxMembers,
        "maxStaff": t.maxStaff,
        "maxBranches": t.maxBranches,
        "features": list(t.features) if t.features is not None else None,
        "isHighlighted": bool(t.isHighlighted),
    }


def _serialize_quote(q: PriceQuote) -> dict:
    return {
        "amount": q.amount,
        "discount": q.discount,
        "finalAmount": q.finalAmount,
        "months": q.months,
        "coupon": serialize_coupon_info(q.coupon),
    }


def _coupon_http_error(exc: CouponError) -> HTTPException:
    return HTTPException(status_code=400, detail=exc.reason)


@router.get("")
@router.get("/", include_in_schema=False)
async def get_subscription(
    current_gym: Gym = Depends(get_current_gym),
    _rbac=Depends(require_owner),
    db: AsyncSession = Depends(get_async_db),
):
    sub = (
        await db.execute(select(GymSubscription).where(GymSubscription.gymId == current_gym.id))
    ).scalars().first()
    tiers = (
        await db.execute(
            select(PlanTier)
            .where(PlanTier.isActive == True)  # noqa: E712
            .order_by(PlanTier.sortOrder.asc(), PlanTier.createdAt.asc())
        )
    ).scalars().all()
    access = await get_gym_access_state(db, current_gym.id)
    current_tier = None
    if sub is not None and sub.planTierId is not None:
        tier = next((t for t in tiers if t.id == sub.planTierId), None)
        if tier is None:
            tier = (await db.execute(select(PlanTier).where(PlanTier.id == sub.planTierId))).scalars().first()
        current_tier = _serialize_tier(tier) if tier else None
    return {
        "plan": sub.plan if sub else None,
        "planTier": current_tier,
        "status": sub.status if sub else None,
        "trialEndsAt": _iso(sub.trialEndsAt) if sub else None,
        "currentPeriodEnd": _iso(sub.currentPeriodEnd) if sub else None,
        "readOnly": bool(access.get("readOnly")),
        "readOnlyReason": access.get("reason"),
        "message": access.get("message"),
        "plans": [_serialize_tier(t) for t in tiers],
    }


@router.post("/quote")
@router.post("/quote/", include_in_schema=False)
async def quote_plan(
    body: QuoteRequest,
    current_gym: Gym = Depends(get_current_gym),
    _rbac=Depends(require_owner),
    db: AsyncSession = Depends(get_async_db),
):
    try:
        tier = await load_active_tier(db, body.planTierId)
        quote = await build_quote(db, current_gym.id, tier, body.couponCode)
    except CouponError as exc:
        raise _coupon_http_error(exc)
    return _serialize_quote(quote)


@router.post("/checkout")
@router.post("/checkout/", include_in_schema=False)
async def checkout_plan(
    body: QuoteRequest,
    current_gym: Gym = Depends(get_current_gym),
    _rbac=Depends(require_owner),
    db: AsyncSession = Depends(get_async_db),
):
    gym_id = current_gym.id
    try:
        tier = await load_active_tier(db, body.planTierId)
        # Re-validate with the coupon row locked so concurrent redemptions serialize.
        quote = await build_quote(db, gym_id, tier, body.couponCode, for_update=True)
    except CouponError as exc:
        await db.rollback()
        raise _coupon_http_error(exc)

    if quote.finalAmount > 0:
        await db.rollback()
        return JSONResponse(
            status_code=402,
            content={
                "code": "PAYMENT_UNAVAILABLE",
                "detail": "Online payment is coming soon. Use a coupon or contact support.",
            },
        )

    now = datetime.now(timezone.utc)
    coupon = quote.coupon

    sub = (
        await db.execute(
            select(GymSubscription).where(GymSubscription.gymId == gym_id).with_for_update()
        )
    ).scalars().first()
    if sub is None:
        sub = GymSubscription(gymId=gym_id)
        db.add(sub)

    base = now
    existing_end = _utc(sub.currentPeriodEnd)
    if sub.status == "active" and existing_end is not None and existing_end > now:
        base = existing_end

    payment = PlanPayment(
        gymId=gym_id,
        planTierId=tier.id,
        months=quote.months,
        amount=quote.amount,
        discount=quote.discount,
        finalAmount=0,
        couponId=coupon.id if coupon else None,
        provider="coupon",
        status="paid",
        providerRef=coupon.code if coupon else None,
        paidAt=now,
    )
    db.add(payment)
    if coupon is not None:
        db.add(
            CouponRedemption(
                couponId=coupon.id,
                gymId=gym_id,
                planTierId=tier.id,
                amountBefore=quote.amount,
                discount=quote.discount,
                amountAfter=0,
            )
        )
        coupon.redeemedCount = (coupon.redeemedCount or 0) + 1

    sub.planTierId = tier.id
    sub.plan = tier.code
    sub.maxMembers = tier.maxMembers
    sub.maxStaff = tier.maxStaff
    sub.maxBranches = tier.maxBranches
    sub.status = "active"
    sub.currentPeriodStart = now if base is now else sub.currentPeriodStart or now
    sub.currentPeriodEnd = add_months(base, quote.months)
    sub.purgeAfter = None
    sub.readOnlyReason = None

    await db.commit()

    gym_key = str(gym_id)
    for resource in ("members", "staff", "branches"):
        invalidate_plan_limit_cache(gym_key, resource)
        await broadcast_plan_limit_invalidation(gym_key, resource)
    invalidate_gym_access_cache(gym_key)

    logger.info("PLAN_ACTIVATED gym=%s plan=%s months=%s coupon=%s", gym_key, tier.code, quote.months, coupon.code if coupon else None)
    return {
        "activated": True,
        "plan": tier.code,
        "currentPeriodEnd": _iso(sub.currentPeriodEnd),
        "paymentId": str(payment.id),
        **_serialize_quote(quote),
    }
