"""
routers/superadmin.py — Platform Superadmin API (Steps 1 & 2a)
==============================================================
Platform administration, plan catalog, platform settings, subscription management,
and diagnostics endpoints. Authentication uses a separate Bearer-only JWT scope
('superadmin') backed by the SuperAdmin table (with one-time env bootstrap when empty).
"""

import asyncio
import logging
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status as http_status
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StrictStr,
    ValidationError,
    field_validator,
    model_validator,
)
from sqlalchemy import func, or_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core import identity
from core.audit_utils import request_ip_var
from core.config import settings
from core.database import get_async_db
from core.gym_access import invalidate_gym_access_cache
from core.platform_settings import PLATFORM_SETTING_DEFAULTS, get_all_settings, set_setting
from core.rate_limit import rate_limit
from core.security import DUMMY_HASH, get_password_hash, verify_password_async
from core.subscription import broadcast_plan_limit_invalidation, invalidate_plan_limit_cache
from core.superadmin_auth import (
    SUPERADMIN_TOKEN_EXPIRE_MINUTES,
    create_superadmin_token,
    is_superadmin_configured,
    require_superadmin,
)
from services.gym_purge import purge_gym_data
from models import (
    Branch,
    Coupon,
    CouponRedemption,
    Gym,
    GymSubscription,
    LoginIdentity,
    Member,
    PlanPayment,
    PlanTier,
    RefreshToken,
    SuperAdmin,
    User,
)

logger = logging.getLogger(__name__)
router = APIRouter()


class SuperadminLoginRequest(BaseModel):
    username: str = Field(..., max_length=128)
    password: str = Field(..., max_length=128)


class SuperadminChangePasswordRequest(BaseModel):
    currentPassword: str = Field(..., min_length=1, max_length=128)
    newPassword: str = Field(..., min_length=10, max_length=128)


class SuperadminMeUpdateRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=128)

    @field_validator("username")
    @classmethod
    def _clean_username(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned or any(ch.isspace() for ch in cleaned):
            raise ValueError("Username must be non-empty and contain no whitespace")
        return cleaned


class PlanTierCreateRequest(BaseModel):
    code: str = Field(..., min_length=1, max_length=64)
    name: str = Field(..., min_length=1, max_length=128)
    description: Optional[str] = None
    priceMonthlyPaise: int = Field(default=0, ge=0)
    priceYearlyPaise: Optional[int] = Field(default=None, ge=0)
    whatsappCreditsMonthly: int = Field(default=0, ge=0)
    maxMembers: Optional[int] = Field(default=None, ge=0)
    maxStaff: Optional[int] = Field(default=None, ge=0)
    maxBranches: Optional[int] = Field(default=None, ge=0)


    features: Optional[list[str]] = None
    isPublic: bool = True
    isActive: bool = True
    sortOrder: int = 0
    isHighlighted: bool = False

    @field_validator("code")
    @classmethod
    def _clean_code(cls, v: str) -> str:
        cleaned = v.strip().lower()
        if not cleaned or any(ch.isspace() for ch in cleaned):
            raise ValueError("Plan code must be non-empty and contain no whitespace")
        return cleaned

    @field_validator("name")
    @classmethod
    def _clean_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Plan name must not be empty")
        return cleaned


class PlanTierUpdateRequest(BaseModel):
    code: Optional[str] = Field(default=None, min_length=1, max_length=64)
    name: Optional[str] = Field(default=None, min_length=1, max_length=128)
    description: Optional[str] = None
    priceMonthlyPaise: Optional[int] = Field(default=None, ge=0)
    priceYearlyPaise: Optional[int] = Field(default=None, ge=0)
    whatsappCreditsMonthly: Optional[int] = Field(default=None, ge=0)
    maxMembers: Optional[int] = Field(default=None, ge=0)
    maxStaff: Optional[int] = Field(default=None, ge=0)
    maxBranches: Optional[int] = Field(default=None, ge=0)


    features: Optional[list[str]] = None
    isPublic: Optional[bool] = None
    isActive: Optional[bool] = None
    sortOrder: Optional[int] = None
    isHighlighted: Optional[bool] = None

    @field_validator("code")
    @classmethod
    def _clean_code(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip().lower()
        if not cleaned or any(ch.isspace() for ch in cleaned):
            raise ValueError("Plan code must be non-empty and contain no whitespace")
        return cleaned

    @field_validator("name")
    @classmethod
    def _clean_name(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Plan name must not be empty")
        return cleaned


class PlatformSettingUpdateRequest(BaseModel):
    value: Any


class MaintenanceSettingSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    noticeActive: StrictBool = False
    noticeMessage: StrictStr = ""
    noticeStartsAt: Optional[datetime] = None
    noticeEndsAt: Optional[datetime] = None
    restrictActive: StrictBool = False
    restrictMessage: StrictStr = ""
    restrictStartsAt: Optional[datetime] = None
    restrictEndsAt: Optional[datetime] = None

    @field_validator("noticeStartsAt", "noticeEndsAt", "restrictStartsAt", "restrictEndsAt", mode="before")
    @classmethod
    def _validate_iso_datetime(cls, v: Any) -> Any:
        if v is None:
            return None
        if isinstance(v, bool) or not isinstance(v, (str, datetime)):
            raise ValueError("Timestamp must be an ISO-8601 datetime string or null")
        if isinstance(v, str) and not v.strip():
            return None
        return v

    @model_validator(mode="after")
    def _validate_windows(self):
        if self.noticeStartsAt and self.noticeEndsAt:
            if _ensure_utc(self.noticeStartsAt) > _ensure_utc(self.noticeEndsAt):
                raise ValueError("noticeStartsAt must not be after noticeEndsAt")
        if self.restrictStartsAt and self.restrictEndsAt:
            if _ensure_utc(self.restrictStartsAt) > _ensure_utc(self.restrictEndsAt):
                raise ValueError("restrictStartsAt must not be after restrictEndsAt")
        return self


class WhatsAppCreditRatesSchema(BaseModel):
    model_config = ConfigDict(extra="forbid")

    marketing: StrictInt = Field(..., ge=0)
    utility: StrictInt = Field(..., ge=0)
    authentication: StrictInt = Field(..., ge=0)
    service: StrictInt = Field(..., ge=0)
    creditPricePaise: StrictInt = Field(..., ge=0)


class GymSubscriptionPatchRequest(BaseModel):
    planTierId: Optional[uuid.UUID] = None
    status: Optional[Literal["trial", "active", "past_due", "cancelled"]] = None
    trialEndsAt: Optional[datetime] = None
    currentPeriodStart: Optional[datetime] = None
    currentPeriodEnd: Optional[datetime] = None
    maxMembers: Optional[int] = Field(default=None, ge=0)
    maxStaff: Optional[int] = Field(default=None, ge=0)
    maxBranches: Optional[int] = Field(default=None, ge=0)


class GymPurgeRequest(BaseModel):
    confirmGymName: str = Field(..., min_length=1)


def _iso(dt: datetime | None) -> str | None:
    return dt.isoformat() if dt is not None else None


def _ensure_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _parse_uuid(raw_id: str, detail: str = "Not found") -> uuid.UUID:
    try:
        return uuid.UUID(str(raw_id))
    except (ValueError, TypeError):
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail=detail)


def _active_member_filters():
    return (Member.isDeleted == False, Member.deletedAt.is_(None))


def _active_staff_filters():
    return (User.isActive == True, User.deletedAt.is_(None))


def _active_branch_filters():
    return (Branch.isDeleted.is_not(True),)


def _serialize_plan(tier: PlanTier) -> dict[str, Any]:
    return {
        "id": str(tier.id),
        "code": tier.code,
        "name": tier.name,
        "description": tier.description,
        "priceMonthlyPaise": tier.priceMonthlyPaise,
        "priceYearlyPaise": tier.priceYearlyPaise,
        "whatsappCreditsMonthly": tier.whatsappCreditsMonthly,
        "maxMembers": tier.maxMembers,
        "maxStaff": tier.maxStaff,
        "maxBranches": tier.maxBranches,
        "features": list(tier.features) if tier.features is not None else None,
        "isPublic": bool(tier.isPublic),
        "isActive": bool(tier.isActive),
        "sortOrder": tier.sortOrder,
        "isHighlighted": bool(tier.isHighlighted),
        "createdAt": _iso(tier.createdAt),
        "updatedAt": _iso(tier.updatedAt),
    }


def _serialize_subscription(sub: GymSubscription) -> dict[str, Any]:
    return {
        "id": str(sub.id),
        "gymId": str(sub.gymId),
        "plan": sub.plan,
        "planTierId": str(sub.planTierId) if sub.planTierId is not None else None,
        "status": sub.status,
        "maxBranches": sub.maxBranches,
        "maxMembers": sub.maxMembers,
        "maxStaff": sub.maxStaff,
        "trialEndsAt": _iso(sub.trialEndsAt),
        "currentPeriodStart": _iso(sub.currentPeriodStart),
        "currentPeriodEnd": _iso(sub.currentPeriodEnd),
        "purgeAfter": _iso(sub.purgeAfter),
        "readOnlyReason": sub.readOnlyReason,
        "externalSubId": sub.externalSubId,
        "createdAt": _iso(sub.createdAt),
        "updatedAt": _iso(sub.updatedAt),
    }


def _validate_setting_value(key: str, value: Any) -> Any:
    if key not in PLATFORM_SETTING_DEFAULTS:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="Unknown setting key")

    if key in ("trial_days", "trial_grace_days"):
        if isinstance(value, bool) or not isinstance(value, int) or value < 0 or value > 90:
            raise HTTPException(
                status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"{key} must be an integer between 0 and 90",
            )
        return value

    if key == "expiry_reminder_days":
        if not isinstance(value, list) or not (1 <= len(value) <= 5):
            raise HTTPException(
                status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="expiry_reminder_days must be a list of 1 to 5 integers",
            )
        for day in value:
            if isinstance(day, bool) or not isinstance(day, int) or day < 1 or day > 60:
                raise HTTPException(
                    status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Each expiry_reminder_days entry must be an integer between 1 and 60",
                )
        if len(set(value)) != len(value):
            raise HTTPException(
                status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="expiry_reminder_days entries must be unique",
            )
        return list(value)

    if key == "maintenance":
        if not isinstance(value, dict):
            raise HTTPException(
                status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="maintenance must be an object",
            )
        try:
            parsed = MaintenanceSettingSchema.model_validate(value)
        except ValidationError as exc:
            raise HTTPException(
                status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=exc.errors(include_context=False, include_url=False),
            ) from exc
        return {
            "noticeActive": parsed.noticeActive,
            "noticeMessage": parsed.noticeMessage,
            "noticeStartsAt": _iso(_ensure_utc(parsed.noticeStartsAt)),
            "noticeEndsAt": _iso(_ensure_utc(parsed.noticeEndsAt)),
            "restrictActive": parsed.restrictActive,
            "restrictMessage": parsed.restrictMessage,
            "restrictStartsAt": _iso(_ensure_utc(parsed.restrictStartsAt)),
            "restrictEndsAt": _iso(_ensure_utc(parsed.restrictEndsAt)),
        }

    if key == "whatsapp_credit_rates":
        if not isinstance(value, dict):
            raise HTTPException(
                status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="whatsapp_credit_rates must be an object",
            )
        try:
            parsed = WhatsAppCreditRatesSchema.model_validate(value)
        except ValidationError as exc:
            raise HTTPException(
                status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=exc.errors(include_context=False, include_url=False),
            ) from exc
        return parsed.model_dump()

    raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="Unknown setting key")


# ─── Auth ────────────────────────────────────────────────────────────────────

@router.post("/login")
@router.post("/login/", include_in_schema=False)
@rate_limit("5/minute")
async def superadmin_login(
    request: Request,
    body: SuperadminLoginRequest,
    db: AsyncSession = Depends(get_async_db),
):
    """Authenticate platform superadmin and issue a 60-minute Bearer token."""
    ip_addr = request_ip_var.get() or (request.client.host if request.client else "unknown")
    now = datetime.now(timezone.utc)

    sa = (
        await db.execute(select(SuperAdmin).where(SuperAdmin.username == body.username))
    ).scalars().first()

    if sa is not None:
        password_ok = await verify_password_async(body.password, sa.password)
        if not password_ok:
            logger.warning("SUPERADMIN_LOGIN_FAILED ip=%s", ip_addr)
            raise HTTPException(
                status_code=http_status.HTTP_401_UNAUTHORIZED,
                detail="Invalid credentials",
            )
        sa.lastLoginAt = now
        await db.commit()
    else:
        any_sa = (await db.execute(select(SuperAdmin.id).limit(1))).scalar()
        if any_sa is not None:
            # Once any SuperAdmin row exists in DB, env credentials are ignored.
            await verify_password_async(body.password, DUMMY_HASH)
            logger.warning("SUPERADMIN_LOGIN_FAILED ip=%s", ip_addr)
            raise HTTPException(
                status_code=http_status.HTTP_401_UNAUTHORIZED,
                detail="Invalid credentials",
            )

        if not is_superadmin_configured():
            raise HTTPException(
                status_code=http_status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Superadmin not configured",
            )

        sa_user = settings.SUPERADMIN_USERNAME or ""
        sa_hash = settings.SUPERADMIN_PASSWORD_HASH or ""

        # Run both checks unconditionally to avoid leaking username validity via timing.
        username_ok = secrets.compare_digest(
            body.username.encode("utf-8"),
            sa_user.encode("utf-8"),
        )
        password_ok = await verify_password_async(body.password, sa_hash)

        if not (username_ok and password_ok):
            logger.warning("SUPERADMIN_LOGIN_FAILED ip=%s", ip_addr)
            raise HTTPException(
                status_code=http_status.HTTP_401_UNAUTHORIZED,
                detail="Invalid credentials",
            )

        sa = SuperAdmin(
            username=sa_user,
            password=sa_hash,
            lastLoginAt=now,
        )
        db.add(sa)
        try:
            await db.commit()
            await db.refresh(sa)
        except IntegrityError:
            await db.rollback()
            sa = (
                await db.execute(select(SuperAdmin).where(SuperAdmin.username == sa_user))
            ).scalars().first()
            if sa is None or not await verify_password_async(body.password, sa.password):
                raise HTTPException(
                    status_code=http_status.HTTP_401_UNAUTHORIZED,
                    detail="Invalid credentials",
                )
            sa.lastLoginAt = now
            await db.commit()

    access_token = create_superadmin_token(sa.id)
    logger.info("SUPERADMIN_LOGIN_SUCCESS username=%s ip=%s", sa.username, ip_addr)

    return {
        "access_token": access_token,
        "token_type": "bearer",
        "expires_in": SUPERADMIN_TOKEN_EXPIRE_MINUTES * 60,
    }


@router.get("/me")
@router.get("/me/", include_in_schema=False)
async def superadmin_me(
    sa: SuperAdmin = Depends(require_superadmin),
):
    """Return the authenticated superadmin username."""
    return {"username": sa.username}


@router.patch("/me")
@router.patch("/me/", include_in_schema=False)
async def update_superadmin_me(
    body: SuperadminMeUpdateRequest,
    sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Update the authenticated superadmin username."""
    if body.username != sa.username:
        conflict = (
            await db.execute(
                select(SuperAdmin.id).where(
                    SuperAdmin.username == body.username,
                    SuperAdmin.id != sa.id,
                )
            )
        ).scalar()
        if conflict is not None:
            raise HTTPException(
                status_code=http_status.HTTP_409_CONFLICT,
                detail="Username already taken",
            )
        sa.username = body.username
        try:
            await db.commit()
            await db.refresh(sa)
        except IntegrityError as exc:
            await db.rollback()
            raise HTTPException(
                status_code=http_status.HTTP_409_CONFLICT,
                detail="Username already taken",
            ) from exc

    return {"username": sa.username}


@router.post("/change-password")
@router.post("/change-password/", include_in_schema=False)
async def superadmin_change_password(
    body: SuperadminChangePasswordRequest,
    sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Verify current password and update the superadmin bcrypt password hash."""
    if not await verify_password_async(body.currentPassword, sa.password):
        raise HTTPException(
            status_code=http_status.HTTP_400_BAD_REQUEST,
            detail="Current password is incorrect",
        )

    sa.password = await asyncio.to_thread(get_password_hash, body.newPassword)
    await db.commit()
    logger.info("SUPERADMIN_PASSWORD_CHANGED username=%s", sa.username)
    return {"message": "Password updated successfully"}


# ─── Plan Tiers CRUD ─────────────────────────────────────────────────────────

@router.get("/plans")
@router.get("/plans/", include_in_schema=False)
async def list_plans(
    include_inactive: bool = Query(default=True),
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """List plan tiers ordered by sortOrder."""
    stmt = select(PlanTier)
    if not include_inactive:
        stmt = stmt.where(PlanTier.isActive == True)
    stmt = stmt.order_by(PlanTier.sortOrder.asc(), PlanTier.createdAt.asc())
    tiers = (await db.execute(stmt)).scalars().all()
    return [_serialize_plan(t) for t in tiers]


@router.post("/plans", status_code=http_status.HTTP_201_CREATED)
@router.post("/plans/", status_code=http_status.HTTP_201_CREATED, include_in_schema=False)
async def create_plan(
    body: PlanTierCreateRequest,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Create a new subscription plan tier."""
    existing = (
        await db.execute(select(PlanTier.id).where(PlanTier.code == body.code))
    ).scalar()
    if existing is not None:
        raise HTTPException(
            status_code=http_status.HTTP_409_CONFLICT,
            detail="Plan code already exists",
        )

    tier = PlanTier(**body.model_dump())
    db.add(tier)
    try:
        await db.commit()
        await db.refresh(tier)
    except IntegrityError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=http_status.HTTP_409_CONFLICT,
            detail="Plan code already exists",
        ) from exc
    return _serialize_plan(tier)


@router.patch("/plans/{plan_id}")
@router.patch("/plans/{plan_id}/", include_in_schema=False)
async def update_plan(
    plan_id: str,
    body: PlanTierUpdateRequest,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Update fields on an existing plan tier."""
    parsed_id = _parse_uuid(plan_id, detail="Plan not found")
    tier = (
        await db.execute(select(PlanTier).where(PlanTier.id == parsed_id))
    ).scalars().first()
    if tier is None:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="Plan not found")

    updates = body.model_dump(exclude_unset=True)
    if "code" in updates:
        if updates["code"] is None:
            raise HTTPException(
                status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Plan code cannot be null",
            )
        if updates["code"] != tier.code:
            conflict = (
                await db.execute(
                    select(PlanTier.id).where(
                        PlanTier.code == updates["code"],
                        PlanTier.id != tier.id,
                    )
                )
            ).scalar()
            if conflict is not None:
                raise HTTPException(
                    status_code=http_status.HTTP_409_CONFLICT,
                    detail="Plan code already exists",
                )

    if "name" in updates and updates["name"] is None:
        raise HTTPException(
            status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Plan name cannot be null",
        )

    for non_null_field in ("priceMonthlyPaise", "whatsappCreditsMonthly", "isPublic", "isActive", "sortOrder", "isHighlighted"):
        if non_null_field in updates and updates[non_null_field] is None:
            raise HTTPException(
                status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"{non_null_field} cannot be null",
            )

    for field, val in updates.items():
        setattr(tier, field, val)

    try:
        await db.commit()
        await db.refresh(tier)
    except IntegrityError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=http_status.HTTP_409_CONFLICT,
            detail="Plan code already exists",
        ) from exc

    return _serialize_plan(tier)


@router.delete("/plans/{plan_id}")
@router.delete("/plans/{plan_id}/", include_in_schema=False)
async def deactivate_plan(
    plan_id: str,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Soft-delete a plan tier by marking isActive=False."""
    parsed_id = _parse_uuid(plan_id, detail="Plan not found")
    tier = (
        await db.execute(select(PlanTier).where(PlanTier.id == parsed_id))
    ).scalars().first()
    if tier is None:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="Plan not found")

    tier.isActive = False
    await db.commit()
    await db.refresh(tier)
    return _serialize_plan(tier)


# ─── Platform Settings ───────────────────────────────────────────────────────

@router.get("/settings")
@router.get("/settings/", include_in_schema=False)
async def get_platform_settings(
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Return all platform settings with defaults for unset keys."""
    return await get_all_settings(db)


@router.put("/settings/{key}")
@router.put("/settings/{key}/", include_in_schema=False)
async def update_platform_setting(
    key: str,
    body: PlatformSettingUpdateRequest,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Validate and update a single platform setting key."""
    validated_value = _validate_setting_value(key, body.value)
    stored = await set_setting(db, key, validated_value)
    if key == "maintenance":
        invalidate_gym_access_cache()
    return {"key": key, "value": stored}


# ─── Dashboard ───────────────────────────────────────────────────────────────

@router.get("/dashboard")
@router.get("/dashboard/", include_in_schema=False)
async def superadmin_dashboard(
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Platform-wide counts and subscription summary."""
    now = datetime.now(timezone.utc)
    cutoff_7d = now - timedelta(days=7)
    cutoff_30d = now - timedelta(days=30)
    trial_window_end = now + timedelta(days=7)

    total_gyms = int(
        (await db.execute(select(func.count(Gym.id)).where(Gym.isDeleted == False))).scalar()
        or 0
    )
    deleted_gyms = int(
        (await db.execute(select(func.count(Gym.id)).where(Gym.isDeleted == True))).scalar()
        or 0
    )

    status_rows = (
        await db.execute(
            select(GymSubscription.status, func.count(GymSubscription.id))
            .select_from(GymSubscription)
            .join(Gym, Gym.id == GymSubscription.gymId)
            .where(Gym.isDeleted == False)
            .group_by(GymSubscription.status)
        )
    ).all()
    gyms_by_status = {
        (row[0] or "unknown"): int(row[1] or 0)
        for row in status_rows
    }

    total_members = int(
        (
            await db.execute(
                select(func.count(Member.id))
                .select_from(Member)
                .join(Gym, Gym.id == Member.gymId)
                .where(Gym.isDeleted == False, *_active_member_filters())
            )
        ).scalar()
        or 0
    )

    total_active_staff = int(
        (
            await db.execute(
                select(func.count(User.id))
                .select_from(User)
                .join(Gym, Gym.id == User.gymId)
                .where(Gym.isDeleted == False, *_active_staff_filters())
            )
        ).scalar()
        or 0
    )

    new_gyms_7d = int(
        (
            await db.execute(
                select(func.count(Gym.id)).where(
                    Gym.isDeleted == False,
                    Gym.createdAt >= cutoff_7d,
                )
            )
        ).scalar()
        or 0
    )

    new_gyms_30d = int(
        (
            await db.execute(
                select(func.count(Gym.id)).where(
                    Gym.isDeleted == False,
                    Gym.createdAt >= cutoff_30d,
                )
            )
        ).scalar()
        or 0
    )

    trials_ending_7d = int(
        (
            await db.execute(
                select(func.count(GymSubscription.id))
                .select_from(GymSubscription)
                .join(Gym, Gym.id == GymSubscription.gymId)
                .where(
                    Gym.isDeleted == False,
                    GymSubscription.trialEndsAt.is_not(None),
                    GymSubscription.trialEndsAt >= now,
                    GymSubscription.trialEndsAt <= trial_window_end,
                )
            )
        ).scalar()
        or 0
    )

    return {
        "totalGyms": total_gyms,
        "deletedGyms": deleted_gyms,
        "gymsByStatus": gyms_by_status,
        "totalMembers": total_members,
        "totalActiveStaff": total_active_staff,
        "newGyms7d": new_gyms_7d,
        "newGyms30d": new_gyms_30d,
        "trialsEnding7d": trials_ending_7d,
    }


# ─── Gyms List, Detail & Management ──────────────────────────────────────────

@router.get("/gyms")
@router.get("/gyms/", include_in_schema=False)
async def list_gyms(
    q: Optional[str] = Query(default=None),
    status: Optional[str] = Query(default=None),
    plan: Optional[str] = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=25, ge=1, le=100),
    include_deleted: bool = Query(default=False),
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Paginated list of gyms with subscription metadata and grouped resource counts."""
    conditions = []
    if not include_deleted:
        conditions.append(Gym.isDeleted == False)

    q_clean = (q or "").strip()
    if q_clean:
        escaped = q_clean.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        pattern = f"%{escaped}%"
        conditions.append(
            or_(
                Gym.gymname.ilike(pattern, escape="\\"),
                Gym.email.ilike(pattern, escape="\\"),
                Gym.username.ilike(pattern, escape="\\"),
            )
        )

    status_clean = (status or "").strip()
    if status_clean:
        conditions.append(GymSubscription.status == status_clean)

    plan_clean = (plan or "").strip()
    if plan_clean:
        conditions.append(GymSubscription.plan == plan_clean)

    total = int(
        (
            await db.execute(
                select(func.count(Gym.id))
                .select_from(Gym)
                .outerjoin(GymSubscription, GymSubscription.gymId == Gym.id)
                .where(*conditions)
            )
        ).scalar()
        or 0
    )

    member_counts_sq = (
        select(
            Member.gymId.label("gym_id"),
            func.count(Member.id).label("cnt"),
        )
        .where(*_active_member_filters())
        .group_by(Member.gymId)
        .subquery()
    )
    staff_counts_sq = (
        select(
            User.gymId.label("gym_id"),
            func.count(User.id).label("cnt"),
        )
        .where(*_active_staff_filters())
        .group_by(User.gymId)
        .subquery()
    )
    branch_counts_sq = (
        select(
            Branch.gymId.label("gym_id"),
            func.count(Branch.id).label("cnt"),
        )
        .where(*_active_branch_filters())
        .group_by(Branch.gymId)
        .subquery()
    )

    stmt = (
        select(
            Gym.id,
            Gym.gymname,
            Gym.email,
            Gym.username,
            Gym.createdAt,
            Gym.isDeleted,
            GymSubscription.plan,
            GymSubscription.planTierId,
            GymSubscription.status,
            GymSubscription.trialEndsAt,
            GymSubscription.currentPeriodEnd,
            GymSubscription.purgeAfter,
            GymSubscription.readOnlyReason,
            func.coalesce(member_counts_sq.c.cnt, 0).label("memberCount"),
            func.coalesce(staff_counts_sq.c.cnt, 0).label("staffCount"),
            func.coalesce(branch_counts_sq.c.cnt, 0).label("branchCount"),
        )
        .select_from(Gym)
        .outerjoin(GymSubscription, GymSubscription.gymId == Gym.id)
        .outerjoin(member_counts_sq, member_counts_sq.c.gym_id == Gym.id)
        .outerjoin(staff_counts_sq, staff_counts_sq.c.gym_id == Gym.id)
        .outerjoin(branch_counts_sq, branch_counts_sq.c.gym_id == Gym.id)
        .where(*conditions)
        .order_by(Gym.createdAt.desc().nullslast(), Gym.id.asc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    rows = (await db.execute(stmt)).all()

    items = [
        {
            "id": str(row.id),
            "gymname": row.gymname,
            "email": row.email,
            "username": row.username,
            "createdAt": _iso(row.createdAt),
            "isDeleted": bool(row.isDeleted),
            "plan": row.plan,
            "planTierId": str(row.planTierId) if row.planTierId is not None else None,
            "status": row.status,
            "trialEndsAt": _iso(row.trialEndsAt),
            "currentPeriodEnd": _iso(row.currentPeriodEnd),
            "purgeAfter": _iso(row.purgeAfter),
            "readOnlyReason": row.readOnlyReason,
            "memberCount": int(row.memberCount or 0),
            "staffCount": int(row.staffCount or 0),
            "branchCount": int(row.branchCount or 0),
        }
        for row in rows
    ]

    return {
        "items": items,
        "total": total,
        "page": page,
        "page_size": page_size,
    }


@router.get("/gyms/{gym_id}")
@router.get("/gyms/{gym_id}/", include_in_schema=False)
async def get_gym_detail(
    gym_id: str,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Detailed view of a single gym (never exposes password hash)."""
    parsed_gym_id = _parse_uuid(gym_id, detail="Gym not found")

    gym = (
        await db.execute(select(Gym).where(Gym.id == parsed_gym_id))
    ).scalars().first()
    if not gym:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="Gym not found")

    sub = (
        await db.execute(
            select(GymSubscription).where(GymSubscription.gymId == parsed_gym_id)
        )
    ).scalars().first()

    branch_rows = (
        await db.execute(
            select(Branch)
            .where(Branch.gymId == parsed_gym_id, *_active_branch_filters())
            .order_by(Branch.isDefault.desc(), Branch.createdAt.asc())
        )
    ).scalars().all()

    member_count = int(
        (
            await db.execute(
                select(func.count(Member.id)).where(
                    Member.gymId == parsed_gym_id,
                    *_active_member_filters(),
                )
            )
        ).scalar()
        or 0
    )
    staff_count = int(
        (
            await db.execute(
                select(func.count(User.id)).where(
                    User.gymId == parsed_gym_id,
                    *_active_staff_filters(),
                )
            )
        ).scalar()
        or 0
    )

    default_branch = next(
        (b for b in branch_rows if b.isDefault),
        branch_rows[0] if branch_rows else None,
    )

    return {
        "id": str(gym.id),
        "gymname": gym.gymname,
        "email": gym.email,
        "username": gym.username,
        "slug": gym.slug,
        "isDeleted": bool(gym.isDeleted),
        "deletedAt": _iso(gym.deletedAt),
        "deleteReason": gym.deleteReason,
        "createdAt": _iso(gym.createdAt),
        "updatedAt": _iso(gym.updatedAt),
        "subscription": _serialize_subscription(sub) if sub else None,
        "branches": [
            {
                "id": str(b.id),
                "name": b.name,
                "displayName": b.displayName,
                "isDefault": bool(b.isDefault),
                "isActive": bool(b.isActive),
            }
            for b in branch_rows
        ],
        "memberCount": member_count,
        "staffCount": staff_count,
        "branchCount": len(branch_rows),
        "ownerContact": {
            "username": gym.username,
            "email": gym.email,
            "phone": default_branch.phone if default_branch else None,
            "whatsapp": default_branch.whatsapp if default_branch else None,
        },
    }


@router.patch("/gyms/{gym_id}/subscription")
@router.patch("/gyms/{gym_id}/subscription/", include_in_schema=False)
async def patch_gym_subscription(
    gym_id: str,
    body: GymSubscriptionPatchRequest,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Create or update a gym's subscription tier, status, period dates, or limit overrides."""
    parsed_gym_id = _parse_uuid(gym_id, detail="Gym not found")
    gym = (
        await db.execute(select(Gym).where(Gym.id == parsed_gym_id))
    ).scalars().first()
    if gym is None:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="Gym not found")

    sub = (
        await db.execute(
            select(GymSubscription).where(GymSubscription.gymId == parsed_gym_id)
        )
    ).scalars().first()
    if sub is None:
        sub = GymSubscription(gymId=parsed_gym_id)
        db.add(sub)

    provided = body.model_fields_set

    if "planTierId" in provided:
        if body.planTierId is None:
            sub.planTierId = None
        else:
            tier = (
                await db.execute(select(PlanTier).where(PlanTier.id == body.planTierId))
            ).scalars().first()
            if tier is None:
                raise HTTPException(
                    status_code=http_status.HTTP_404_NOT_FOUND,
                    detail="Plan tier not found",
                )
            sub.planTierId = tier.id
            sub.plan = tier.code
            sub.maxMembers = tier.maxMembers
            sub.maxStaff = tier.maxStaff
            sub.maxBranches = tier.maxBranches

    if "status" in provided:
        if body.status is None:
            raise HTTPException(
                status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="status cannot be null",
            )
        sub.status = body.status

    if "trialEndsAt" in provided:
        sub.trialEndsAt = _ensure_utc(body.trialEndsAt)
    if "currentPeriodStart" in provided:
        sub.currentPeriodStart = _ensure_utc(body.currentPeriodStart)
    if "currentPeriodEnd" in provided:
        sub.currentPeriodEnd = _ensure_utc(body.currentPeriodEnd)
    if "maxMembers" in provided:
        sub.maxMembers = body.maxMembers
    if "maxStaff" in provided:
        sub.maxStaff = body.maxStaff
    if "maxBranches" in provided:
        sub.maxBranches = body.maxBranches

    now = datetime.now(timezone.utc)
    if sub.status == "active" and sub.currentPeriodEnd is not None:
        if _ensure_utc(sub.currentPeriodEnd) > now:
            sub.purgeAfter = None
            sub.readOnlyReason = None

    await db.commit()
    await db.refresh(sub)

    gym_id_str = str(parsed_gym_id)
    for resource in ("members", "staff", "branches"):
        invalidate_plan_limit_cache(gym_id_str, resource)
        await broadcast_plan_limit_invalidation(gym_id_str, resource)
    invalidate_gym_access_cache(gym_id_str)

    return _serialize_subscription(sub)


@router.post("/gyms/{gym_id}/purge")
@router.post("/gyms/{gym_id}/purge/", include_in_schema=False)
async def purge_gym(
    gym_id: str,
    body: GymPurgeRequest,
    sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Permanently purge a gym and all of its data after exact gymname confirmation."""
    parsed_gym_id = _parse_uuid(gym_id, detail="Gym not found")
    gym = (
        await db.execute(select(Gym).where(Gym.id == parsed_gym_id))
    ).scalars().first()
    if gym is None:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="Gym not found")

    if body.confirmGymName != gym.gymname:
        raise HTTPException(
            status_code=http_status.HTTP_400_BAD_REQUEST,
            detail="confirmGymName does not match gymname",
        )

    gym_name = gym.gymname
    deleted_counts = await purge_gym_data(db, parsed_gym_id, require_trial=False)
    logger.info(
        "SUPERADMIN_PURGED_GYM gym=%s gymname=%s superadmin=%s",
        parsed_gym_id,
        gym_name,
        sa.username,
    )
    return {
        "purged": True,
        "gymId": str(parsed_gym_id),
        "gymname": gym_name,
        "deletedCounts": deleted_counts,
    }


@router.post("/gyms/{gym_id}/reset-owner-password")
@router.post("/gyms/{gym_id}/reset-owner-password/", include_in_schema=False)
async def reset_gym_owner_password(
    gym_id: str,
    sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Generate a temporary owner password once, store its hash, and revoke owner refresh tokens."""
    parsed_gym_id = _parse_uuid(gym_id, detail="Gym not found")
    gym = (
        await db.execute(select(Gym).where(Gym.id == parsed_gym_id))
    ).scalars().first()
    if gym is None:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="Gym not found")

    temp_password = secrets.token_urlsafe(9)
    gym.password = await asyncio.to_thread(get_password_hash, temp_password)

    await db.execute(
        update(RefreshToken)
        .where(
            RefreshToken.gymId == parsed_gym_id,
            RefreshToken.userId.is_(None),
            RefreshToken.isRevoked == False,
        )
        .values(isRevoked=True)
    )
    await db.commit()

    logger.info(
        "SUPERADMIN_RESET_OWNER_PASSWORD gym=%s superadmin=%s",
        parsed_gym_id,
        sa.username,
    )
    return {"gymId": str(parsed_gym_id), "temporaryPassword": temp_password}


# ─── Account / Identity Lookup ───────────────────────────────────────────────

@router.get("/lookup")
@router.get("/lookup/", include_in_schema=False)
async def lookup_identifier(
    identifier: str = Query(default=""),
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Case-insensitive lookup across LoginIdentity, Gym, and User accounts."""
    norm = identity.normalize(identifier)
    if not norm:
        return []

    results: dict[tuple[str, str, str | None], dict] = {}

    def _add_owner(gym_obj: Gym) -> None:
        key = ("owner", str(gym_obj.id), None)
        if key not in results:
            results[key] = {
                "type": "owner",
                "gymId": str(gym_obj.id),
                "gymname": gym_obj.gymname,
                "username": gym_obj.username,
                "email": gym_obj.email,
                "role": "OWNER",
            }

    def _add_staff(gym_obj: Gym, user_obj: User) -> None:
        key = ("staff", str(gym_obj.id), str(user_obj.id))
        if key not in results:
            results[key] = {
                "type": "staff",
                "gymId": str(gym_obj.id),
                "gymname": gym_obj.gymname,
                "username": user_obj.username,
                "email": user_obj.email,
                "role": user_obj.role or "STAFF",
            }

    # 1. LoginIdentity table
    li_rows = (
        await db.execute(
            select(LoginIdentity.userId, Gym, User)
            .select_from(LoginIdentity)
            .join(Gym, Gym.id == LoginIdentity.gymId)
            .outerjoin(User, (User.id == LoginIdentity.userId) & (User.gymId == Gym.id))
            .where(func.lower(LoginIdentity.identifier) == norm)
        )
    ).all()
    for li_user_id, gym_obj, user_obj in li_rows:
        if li_user_id is None:
            _add_owner(gym_obj)
        elif user_obj is not None:
            _add_staff(gym_obj, user_obj)

    # 2. Direct Gym.email / Gym.username match
    gym_rows = (
        await db.execute(
            select(Gym).where(
                or_(
                    func.lower(Gym.email) == norm,
                    func.lower(Gym.username) == norm,
                )
            )
        )
    ).scalars().all()
    for gym_obj in gym_rows:
        _add_owner(gym_obj)

    # 3. Direct User.username / User.email match
    user_rows = (
        await db.execute(
            select(Gym, User)
            .select_from(User)
            .join(Gym, Gym.id == User.gymId)
            .where(
                or_(
                    func.lower(User.username) == norm,
                    func.lower(User.email) == norm,
                )
            )
        )
    ).all()
    for gym_obj, user_obj in user_rows:
        _add_staff(gym_obj, user_obj)

    return list(results.values())


# --- Coupons & plan payments -------------------------------------------------

class CouponBase(BaseModel):
    model_config = ConfigDict(extra="forbid")


def _clean_coupon_code(v: str) -> str:
    cleaned = v.strip().upper()
    if not cleaned or len(cleaned) > 64 or not all(ch.isalnum() or ch in "-_" for ch in cleaned):
        raise ValueError("Coupon code must be 1-64 characters: letters, digits, '-' or '_'")
    return cleaned


def _check_discount(discount_type: str, value: int) -> None:
    if discount_type == "percent" and not (1 <= value <= 100):
        raise ValueError("Percent discount must be between 1 and 100")
    if discount_type == "flat" and value < 1:
        raise ValueError("Flat discount must be at least 1 paise")


class CouponCreateRequest(CouponBase):
    code: StrictStr
    description: Optional[StrictStr] = None
    discountType: Literal["percent", "flat"]
    discountValue: StrictInt = Field(..., ge=1)
    planTierIds: Optional[list[uuid.UUID]] = None
    maxRedemptions: Optional[StrictInt] = Field(default=None, ge=1)
    perGymLimit: Optional[StrictInt] = Field(default=1, ge=1)
    validFrom: Optional[datetime] = None
    validUntil: Optional[datetime] = None
    durationMonths: StrictInt = Field(default=1, ge=1, le=60)
    active: StrictBool = True

    @field_validator("code")
    @classmethod
    def _code(cls, v: str) -> str:
        return _clean_coupon_code(v)

    @model_validator(mode="after")
    def _validate(self):
        _check_discount(self.discountType, self.discountValue)
        if self.validFrom and self.validUntil and _ensure_utc(self.validFrom) >= _ensure_utc(self.validUntil):
            raise ValueError("validUntil must be after validFrom")
        return self


class CouponUpdateRequest(CouponBase):
    description: Optional[StrictStr] = None
    discountType: Optional[Literal["percent", "flat"]] = None
    discountValue: Optional[StrictInt] = Field(default=None, ge=1)
    planTierIds: Optional[list[uuid.UUID]] = None
    maxRedemptions: Optional[StrictInt] = Field(default=None, ge=1)
    perGymLimit: Optional[StrictInt] = Field(default=None, ge=1)
    validFrom: Optional[datetime] = None
    validUntil: Optional[datetime] = None
    durationMonths: Optional[StrictInt] = Field(default=None, ge=1, le=60)
    active: Optional[StrictBool] = None


def _serialize_coupon(c: Coupon) -> dict[str, Any]:
    return {
        "id": str(c.id),
        "code": c.code,
        "description": c.description,
        "discountType": c.discountType,
        "discountValue": int(c.discountValue),
        "planTierIds": [str(x) for x in c.planTierIds] if c.planTierIds is not None else None,
        "maxRedemptions": c.maxRedemptions,
        "perGymLimit": c.perGymLimit,
        "redeemedCount": c.redeemedCount,
        "validFrom": _iso(c.validFrom),
        "validUntil": _iso(c.validUntil),
        "durationMonths": c.durationMonths,
        "active": bool(c.active),
        "createdAt": _iso(c.createdAt),
    }


async def _validate_tier_ids(db: AsyncSession, ids: Optional[list[uuid.UUID]]) -> Optional[list[str]]:
    if ids is None:
        return None
    uniq = list(dict.fromkeys(ids))
    if uniq:
        found = (await db.execute(select(PlanTier.id).where(PlanTier.id.in_(uniq)))).scalars().all()
        if len(found) != len(uniq):
            raise HTTPException(
                status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="One or more planTierIds do not exist",
            )
    return [str(x) for x in uniq]


@router.get("/coupons")
@router.get("/coupons/", include_in_schema=False)
async def list_coupons(
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    rows = (await db.execute(select(Coupon).order_by(Coupon.createdAt.desc()))).scalars().all()
    return [_serialize_coupon(c) for c in rows]


@router.post("/coupons", status_code=http_status.HTTP_201_CREATED)
@router.post("/coupons/", status_code=http_status.HTTP_201_CREATED, include_in_schema=False)
async def create_coupon(
    body: CouponCreateRequest,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    if (await db.execute(select(Coupon.id).where(Coupon.code == body.code))).scalar() is not None:
        raise HTTPException(status_code=http_status.HTTP_409_CONFLICT, detail="Coupon code already exists")
    tier_ids = await _validate_tier_ids(db, body.planTierIds)
    coupon = Coupon(
        code=body.code,
        description=body.description,
        discountType=body.discountType,
        discountValue=body.discountValue,
        planTierIds=tier_ids,
        maxRedemptions=body.maxRedemptions,
        perGymLimit=body.perGymLimit,
        validFrom=_ensure_utc(body.validFrom) or datetime.now(timezone.utc),
        validUntil=_ensure_utc(body.validUntil),
        durationMonths=body.durationMonths,
        active=body.active,
    )
    db.add(coupon)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(status_code=http_status.HTTP_409_CONFLICT, detail="Coupon code already exists")
    await db.refresh(coupon)
    return _serialize_coupon(coupon)


@router.patch("/coupons/{coupon_id}")
@router.patch("/coupons/{coupon_id}/", include_in_schema=False)
async def update_coupon(
    coupon_id: str,
    body: CouponUpdateRequest,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    parsed = _parse_uuid(coupon_id, detail="Coupon not found")
    coupon = (await db.execute(select(Coupon).where(Coupon.id == parsed).with_for_update())).scalars().first()
    if coupon is None:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="Coupon not found")

    provided = body.model_fields_set
    for field in ("discountType", "discountValue", "durationMonths", "active", "validFrom"):
        if field in provided and getattr(body, field) is None:
            raise HTTPException(
                status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY, detail=f"{field} cannot be null"
            )

    new_type = body.discountType if "discountType" in provided else coupon.discountType
    new_value = body.discountValue if "discountValue" in provided else int(coupon.discountValue)
    try:
        _check_discount(new_type, new_value)
    except ValueError as exc:
        raise HTTPException(status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc))
    new_from = _ensure_utc(body.validFrom) if "validFrom" in provided else _ensure_utc(coupon.validFrom)
    new_until = _ensure_utc(body.validUntil) if "validUntil" in provided else _ensure_utc(coupon.validUntil)
    if new_from and new_until and new_from >= new_until:
        raise HTTPException(
            status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY, detail="validUntil must be after validFrom"
        )
    if "maxRedemptions" in provided and body.maxRedemptions is not None and body.maxRedemptions < coupon.redeemedCount:
        raise HTTPException(
            status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="maxRedemptions cannot be below the number already redeemed",
        )

    coupon.discountType = new_type
    coupon.discountValue = new_value
    coupon.validFrom = new_from
    coupon.validUntil = new_until
    if "description" in provided:
        coupon.description = body.description
    if "planTierIds" in provided:
        coupon.planTierIds = await _validate_tier_ids(db, body.planTierIds)
    if "maxRedemptions" in provided:
        coupon.maxRedemptions = body.maxRedemptions
    if "perGymLimit" in provided:
        coupon.perGymLimit = body.perGymLimit
    if "durationMonths" in provided:
        coupon.durationMonths = body.durationMonths
    if "active" in provided:
        coupon.active = body.active

    await db.commit()
    await db.refresh(coupon)
    return _serialize_coupon(coupon)


@router.delete("/coupons/{coupon_id}")
@router.delete("/coupons/{coupon_id}/", include_in_schema=False)
async def delete_coupon(
    coupon_id: str,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Delete a coupon only if it has never been redeemed (otherwise deactivate it)."""
    parsed = _parse_uuid(coupon_id, detail="Coupon not found")
    coupon = (await db.execute(select(Coupon).where(Coupon.id == parsed).with_for_update())).scalars().first()
    if coupon is None:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="Coupon not found")
    used = (
        await db.execute(select(func.count(CouponRedemption.id)).where(CouponRedemption.couponId == parsed))
    ).scalar() or 0
    if used or coupon.redeemedCount:
        raise HTTPException(
            status_code=http_status.HTTP_409_CONFLICT,
            detail="Coupon has redemptions and cannot be deleted; deactivate it instead",
        )
    await db.delete(coupon)
    await db.commit()
    return {"message": "Coupon deleted"}


@router.get("/coupons/{coupon_id}/redemptions")
@router.get("/coupons/{coupon_id}/redemptions/", include_in_schema=False)
async def list_coupon_redemptions(
    coupon_id: str,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    parsed = _parse_uuid(coupon_id, detail="Coupon not found")
    if (await db.execute(select(Coupon.id).where(Coupon.id == parsed))).scalar() is None:
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="Coupon not found")
    rows = (
        await db.execute(
            select(CouponRedemption, Gym.gymname, PlanTier.name)
            .join(Gym, Gym.id == CouponRedemption.gymId)
            .outerjoin(PlanTier, PlanTier.id == CouponRedemption.planTierId)
            .where(CouponRedemption.couponId == parsed)
            .order_by(CouponRedemption.createdAt.desc())
        )
    ).all()
    return [
        {
            "id": str(r.id),
            "gymId": str(r.gymId),
            "gymName": gymname,
            "planTierId": str(r.planTierId) if r.planTierId else None,
            "planName": plan_name,
            "amountBefore": int(r.amountBefore),
            "discount": int(r.discount),
            "amountAfter": int(r.amountAfter),
            "createdAt": _iso(r.createdAt),
        }
        for r, gymname, plan_name in rows
    ]


@router.get("/payments")
@router.get("/payments/", include_in_schema=False)
async def list_plan_payments(
    gym_id: Optional[str] = Query(default=None),
    limit: int = Query(default=100, ge=1, le=500),
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    stmt = (
        select(PlanPayment, Gym.gymname, PlanTier.name, Coupon.code)
        .join(Gym, Gym.id == PlanPayment.gymId)
        .outerjoin(PlanTier, PlanTier.id == PlanPayment.planTierId)
        .outerjoin(Coupon, Coupon.id == PlanPayment.couponId)
        .order_by(PlanPayment.createdAt.desc())
        .limit(limit)
    )
    if gym_id is not None:
        stmt = stmt.where(PlanPayment.gymId == _parse_uuid(gym_id, detail="Gym not found"))
    rows = (await db.execute(stmt)).all()
    return [
        {
            "id": str(p.id),
            "gymId": str(p.gymId),
            "gymName": gymname,
            "planTierId": str(p.planTierId) if p.planTierId else None,
            "planName": plan_name,
            "months": p.months,
            "amount": int(p.amount),
            "discount": int(p.discount),
            "finalAmount": int(p.finalAmount),
            "couponId": str(p.couponId) if p.couponId else None,
            "couponCode": code,
            "provider": p.provider,
            "status": p.status,
            "providerRef": p.providerRef,
            "createdAt": _iso(p.createdAt),
            "paidAt": _iso(p.paidAt),
        }
        for p, gymname, plan_name, code in rows
    ]
