"""
routers/superadmin.py — Platform Superadmin API (Step 1)
========================================================
Read-only platform administration & diagnostics endpoints.
Authentication uses a separate Bearer-only JWT scope ('superadmin') and
never accepts cookies or gym/staff tokens.
"""

import logging
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status as http_status
from pydantic import BaseModel, Field
from sqlalchemy import func, or_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core import identity
from core.audit_utils import request_ip_var
from core.config import settings
from core.database import get_async_db
from core.rate_limit import rate_limit
from core.security import verify_password_async
from core.superadmin_auth import (
    SUPERADMIN_TOKEN_EXPIRE_MINUTES,
    create_superadmin_token,
    is_superadmin_configured,
    require_superadmin,
)
from models import Branch, Gym, GymSubscription, LoginIdentity, Member, User

logger = logging.getLogger(__name__)
router = APIRouter()


class SuperadminLoginRequest(BaseModel):
    username: str = Field(..., max_length=128)
    password: str = Field(..., max_length=128)


def _iso(dt: datetime | None) -> str | None:
    return dt.isoformat() if dt is not None else None


def _active_member_filters():
    return (Member.isDeleted == False, Member.deletedAt.is_(None))


def _active_staff_filters():
    return (User.isActive == True, User.deletedAt.is_(None))


def _active_branch_filters():
    return (Branch.isDeleted.is_not(True),)


# ─── Auth ────────────────────────────────────────────────────────────────────

@router.post("/login")
@router.post("/login/", include_in_schema=False)
@rate_limit("5/minute")
async def superadmin_login(
    request: Request,
    body: SuperadminLoginRequest,
):
    """Authenticate platform superadmin and issue a 60-minute Bearer token."""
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

    ip_addr = request_ip_var.get() or (request.client.host if request.client else "unknown")

    if not (username_ok and password_ok):
        logger.warning("SUPERADMIN_LOGIN_FAILED ip=%s", ip_addr)
        raise HTTPException(
            status_code=http_status.HTTP_401_UNAUTHORIZED,
            detail="Invalid credentials",
        )

    access_token = create_superadmin_token()
    # AuditLog requires a non-null Gym.id FK, so platform superadmin logins
    # are recorded via the structured application logger.
    logger.info("SUPERADMIN_LOGIN_SUCCESS username=%s ip=%s", sa_user, ip_addr)

    return {
        "access_token": access_token,
        "token_type": "bearer",
        "expires_in": SUPERADMIN_TOKEN_EXPIRE_MINUTES * 60,
    }


@router.get("/me")
@router.get("/me/", include_in_schema=False)
async def superadmin_me(
    username: str = Depends(require_superadmin),
):
    """Return the authenticated superadmin username."""
    return {"username": username}


# ─── Dashboard ───────────────────────────────────────────────────────────────

@router.get("/dashboard")
@router.get("/dashboard/", include_in_schema=False)
async def superadmin_dashboard(
    _sa: str = Depends(require_superadmin),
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


# ─── Gyms List & Detail ──────────────────────────────────────────────────────

@router.get("/gyms")
@router.get("/gyms/", include_in_schema=False)
async def list_gyms(
    q: Optional[str] = Query(default=None),
    status: Optional[str] = Query(default=None),
    plan: Optional[str] = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=25, ge=1, le=100),
    include_deleted: bool = Query(default=False),
    _sa: str = Depends(require_superadmin),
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
            GymSubscription.status,
            GymSubscription.trialEndsAt,
            GymSubscription.currentPeriodEnd,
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
            "status": row.status,
            "trialEndsAt": _iso(row.trialEndsAt),
            "currentPeriodEnd": _iso(row.currentPeriodEnd),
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
    _sa: str = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Detailed view of a single gym (never exposes password hash)."""
    try:
        parsed_gym_id = uuid.UUID(str(gym_id))
    except (ValueError, TypeError):
        raise HTTPException(status_code=http_status.HTTP_404_NOT_FOUND, detail="Gym not found")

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
        "subscription": (
            {
                "id": str(sub.id),
                "plan": sub.plan,
                "status": sub.status,
                "maxBranches": sub.maxBranches,
                "maxMembers": sub.maxMembers,
                "maxStaff": sub.maxStaff,
                "trialEndsAt": _iso(sub.trialEndsAt),
                "currentPeriodStart": _iso(sub.currentPeriodStart),
                "currentPeriodEnd": _iso(sub.currentPeriodEnd),
                "externalSubId": sub.externalSubId,
                "createdAt": _iso(sub.createdAt),
                "updatedAt": _iso(sub.updatedAt),
            }
            if sub
            else None
        ),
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


# ─── Account / Identity Lookup ───────────────────────────────────────────────

@router.get("/lookup")
@router.get("/lookup/", include_in_schema=False)
async def lookup_identifier(
    identifier: str = Query(default=""),
    _sa: str = Depends(require_superadmin),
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
