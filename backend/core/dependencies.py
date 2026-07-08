"""
core/dependencies.py — FastAPI dependency injection
=====================================================
SEC-01 / SEC-02: RBAC dependencies added.
  - get_current_gym()   — validates JWT, returns Gym object (unchanged)
  - get_current_user()  — extracts calling User (staff) if present in JWT; falls
                          back to gym-owner context so existing routes are unaffected
  - require_owner()     — raises 403 if caller is not a gym OWNER
  - require_owner_or_manager() — raises 403 if caller is below MANAGER level

Usage in routers
----------------
    from core.dependencies import get_current_gym, require_owner

    @router.delete("/{id}")
    def delete_member(id: str, current_gym: Gym = Depends(get_current_gym),
                      _=Depends(require_owner)):
        ...
"""
import os
import logging
from datetime import datetime
from types import SimpleNamespace
from fastapi import Depends, HTTPException, status, Request
from jose import jwt, JWTError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core.database import get_async_db
from core.config import settings
from core.security import JWT_AUDIENCE, JWT_ISSUER, decode_access_token  # SEC-NEW-02
from core.cache import LRUTTLCache
from models import Gym, User

logger = logging.getLogger(__name__)

# On Vercel, pg_notify LISTEN is disabled — caches can only expire by TTL.
# Use shorter TTLs so stale data from a PUT /settings or staff-update doesn't
# persist across the full default window.
_IS_VERCEL = os.getenv("VERCEL") == "1" or os.getenv("VERCEL_ENV") is not None
_TTL_GYM  = 10 if _IS_VERCEL else 60   # gym row changes rarely
_TTL_ROLE = 10 if _IS_VERCEL else 30   # role/branch changes on staff mgmt actions

# Short-lived caches for the most frequent per-request DB lookups.
_gym_cache: LRUTTLCache = LRUTTLCache(maxsize=500,  ttl=_TTL_GYM)
_user_role_cache: LRUTTLCache = LRUTTLCache(maxsize=2000, ttl=_TTL_ROLE)
# SW-06: cache UserBranchAccess checks keyed on "userId:branchId:gymId"
_branch_access_cache: LRUTTLCache = LRUTTLCache(maxsize=2000, ttl=_TTL_ROLE)
# Issue-2 fix: cache member→branchId mapping so each request with ?memberId=X
# doesn't add an extra SELECT Member.branchId round-trip.
_member_branch_cache: LRUTTLCache = LRUTTLCache(maxsize=5000, ttl=_TTL_ROLE)


def invalidate_gym_cache(gym_id: str) -> None:
    """Call after Gym.gymname/email/isDeleted changes so the next request re-reads from DB."""
    _gym_cache.pop(str(gym_id), None)


def invalidate_user_role_cache(user_id: str) -> None:
    """Call after staff deactivation or role change so the next request re-reads from DB."""
    _user_role_cache.pop(str(user_id), None)


def invalidate_branch_access_cache(user_id: str) -> None:
    """Call after UserBranchAccess changes so the next request re-reads from DB."""
    _branch_access_cache.pop_by_prefix(f"{user_id}:")


def invalidate_member_branch_cache(member_id: str) -> None:
    """Call after Member.branchId changes so branch-access checks re-read from DB."""
    _member_branch_cache.pop_by_prefix(f"{member_id}:")


def _invalidate_user_role_cache_local(user_id: str) -> None:
    """Clears both role and branch-access caches for a user. Called by pg_notify listener."""
    invalidate_user_role_cache(user_id)
    invalidate_branch_access_cache(user_id)


# MED-32: Removed _register_caches() and global registry call. cache.py now late-imports _invalidate_user_role_cache_local.

async def get_token(request: Request) -> str:
    """Extract JWT from HttpOnly cookie, with Authorization header fallback.
    
    SEC-01 REVISED: Modern browsers (Chrome 128+) block third-party cookies by default.
    When the frontend (pages.dev) and backend (vercel.app) are on different domains,
    the access_token cookie is dropped by the browser. We now accept the Authorization
    header as a fallback.
    """
    token = request.cookies.get("access_token")
    if not token:
        # Fallback to Authorization header
        auth_header = request.headers.get("Authorization")
        if auth_header and auth_header.startswith("Bearer "):
            token = auth_header.split(" ")[1]

    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing access token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return token


async def get_jwt_payload(token: str = Depends(get_token)) -> dict:
    """Decode the JWT exactly once per request.

    HIGH-S-06: FastAPI deduplicates Depends — both get_current_gym and
    get_caller_role depend on this, so decode_access_token() runs once.
    Rejects ui_only tokens (neutered session indicator JWTs).
    """
    _creds_exc = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )
    try:
        payload = decode_access_token(token)
    except JWTError:
        raise _creds_exc
    if payload.get("ui_only"):
        raise _creds_exc
    return payload

ROLE_RANK = {"OWNER": 3, "MANAGER": 2, "STAFF": 1}


# ─── Primary gym dependency (unchanged — all existing routes use this) ─────────

async def get_current_gym(
    request: Request,
    payload: dict = Depends(get_jwt_payload),
    db: AsyncSession = Depends(get_async_db),
) -> Gym:
    """
    Validate the JWT gymId, set RLS context, and return the Gym entity.
    SEC-02: Auto-validates branchId query param for STAFF — 403 if accessing an unauthorized branch.
    HIGH-S-06: JWT already decoded once by Depends(get_jwt_payload).
    """
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )
    from sqlalchemy import text
    gymId: str | None = payload.get("sub") or payload.get("gymId")
    if gymId is None:
        raise credentials_exception

    # WA-RLS-FIX: On cache hit the RLS set_config is the only DB call — fast but still
    # a round-trip.  On cache miss we combine set_config + SELECT Gym into one query
    # (reduces cold-gym from 2 round-trips to 1).  Full elimination of the per-request
    # set_config round-trip on cache hits requires a contextvars + session-event approach
    # (M-complexity deferred; tracked in audit section 4).
    _cached_gym = _gym_cache.get(gymId)
    if _cached_gym:
        # Cache hit: set RLS variable (unavoidable on transaction-mode pooler)
        await db.execute(
            text("SELECT set_config('app.current_gym_id', :gym_id, true)"),
            {"gym_id": gymId},
        )
        gym = SimpleNamespace(**_cached_gym["data"])
    else:
        # Cache miss: two separate queries.
        # The combined-query optimization was abandoned because asyncpg's type handling
        # and SQLAlchemy's text() named-param parser conflict when mixing text and UUID
        # parameters in a single statement. The gym is cached after the first miss so
        # the extra round-trip is irrelevant in practice.
        import uuid as _uuid

        # 1. Set RLS variable (set_config expects text — plain str is correct here)
        await db.execute(
            text("SELECT set_config('app.current_gym_id', :gid, true)"),
            {"gid": gymId},
        )
        # 2. Fetch the Gym row — ORM handles UUID type automatically, no casting needed
        gym_res = await db.execute(
            select(Gym).where(
                Gym.id == _uuid.UUID(gymId),
                Gym.isDeleted == False,
            )
        )
        gym_obj = gym_res.scalars().first()
        if gym_obj is None:
            raise credentials_exception
        # Build a plain dict for the LRU cache, stripping SQLAlchemy internal state
        gym_dict = {k: v for k, v in gym_obj.__dict__.items() if not k.startswith("_")}
        _gym_cache.set(gymId, {"data": gym_dict})
        gym = SimpleNamespace(**gym_dict)
    if gym is None:
        raise credentials_exception

    user_id = payload.get("userId")

    # SEC-HIGH-05: Enforce branch access for STAFF on explicit branchId/branch_id params.
    branch_id_param = request.query_params.get("branchId") or request.query_params.get("branch_id")
    if branch_id_param and user_id:
        from models import UserBranchAccess
        _bac_key = f"{user_id}:{branch_id_param}:{gymId}"
        _has_access = _branch_access_cache.get(_bac_key)
        if _has_access is None:
            stmt_access = select(UserBranchAccess).where(
                UserBranchAccess.userId == user_id,
                UserBranchAccess.branchId == branch_id_param,
                UserBranchAccess.gymId == gymId,
            )
            res_access = await db.execute(stmt_access)
            _has_access = res_access.scalars().first() is not None
            _branch_access_cache.set(_bac_key, _has_access)
        if not _has_access:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You do not have access to this branch.",
            )

    # SEC-HIGH-05: When STAFF queries by member_id, verify that member belongs to
    # one of their assigned branches — prevents cross-branch data leakage via memberId.
    member_id_param = request.query_params.get("member_id") or request.query_params.get("memberId")
    if member_id_param and user_id:
        from models import Member, UserBranchAccess
        # Issue-2 fix: cache member→branchId to avoid a DB round-trip on every request.
        _mbr_cache_key = f"{member_id_param}:{gymId}"
        _cached_branch = _member_branch_cache.get(_mbr_cache_key)
        if _cached_branch is None:
            stmt_member = select(Member.branchId).where(
                Member.id == member_id_param,
                Member.gymId == gymId,
                Member.isDeleted == False,
            )
            member_res = await db.execute(stmt_member)
            member_branch = member_res.scalar()
            # "" sentinel = "member exists but has no branch" (distinct from cache-miss None)
            _member_branch_cache.set(_mbr_cache_key, member_branch or "")
        else:
            member_branch = _cached_branch if _cached_branch != "" else None

        if member_branch is not None:
            _bac_key = f"{user_id}:{member_branch}:{gymId}"
            _has_access = _branch_access_cache.get(_bac_key)
            if _has_access is None:
                stmt_allowed = select(UserBranchAccess).where(
                    UserBranchAccess.userId == user_id,
                    UserBranchAccess.branchId == member_branch,
                    UserBranchAccess.gymId == gymId,
                )
                allowed_res = await db.execute(stmt_allowed)
                _has_access = allowed_res.scalars().first() is not None
                _branch_access_cache.set(_bac_key, _has_access)
            if not _has_access:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="You do not have access to this member's branch.",
                )

    return gym


# ─── Caller identity: returns (role, username, user_id_or_none) ──────────────

async def get_caller_role(
    payload: dict = Depends(get_jwt_payload),
    db: AsyncSession = Depends(get_async_db),
) -> tuple[str, str, str | None]:
    """
    Return (role, username, user_id_or_none) of the caller.
    - Staff token (has 'userId'): (role, username, userId)
    - Gym-owner token: ('OWNER', gym.username, None)
    user_id_or_none can be stored as lastEditedByUserId for FK referential integrity.
    HIGH-S-06: JWT decoded once by Depends(get_jwt_payload); set_config already
    done by get_current_gym (always present on protected routes).
    """
    # DATA-04: Read gymId purely from 'sub' claim
    gymId: str | None = payload.get("sub") or payload.get("gymId")

    userId: str | None = payload.get("userId")  # staff tokens include this

    if userId:
        # Cache hit: skip SELECT FROM User for staff role lookup
        _cached_role = _user_role_cache.get(userId)
        if _cached_role:
            return _cached_role["data"]

        # SEC-V-08: Also check isActive — deleted staff members' access tokens
        # must be rejected immediately, not allowed to run until natural expiry.
        stmt = select(User).where(
            User.id == userId,
            User.gymId == gymId,
            User.isActive == True,   # SEC-V-08: blocks tokens for deleted staff
        )
        res = await db.execute(stmt)
        user = res.scalars().first()

        if user:
            role_tuple = (user.role or "STAFF", user.username, str(user.id))
            _user_role_cache.set(userId, {"data": role_tuple})
            return role_tuple
        # userId in token but no active DB record → 401 (user deleted or invalid)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Could not validate credentials — account inactive or not found.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    # Gym-owner token — no userId in payload; use gym cache if warm
    _cached_gym = _gym_cache.get(gymId)
    if _cached_gym:
        return ("OWNER", _cached_gym["data"].get("username", "owner"), None)

    stmt = select(Gym).where(Gym.id == gymId, Gym.isDeleted == False)
    res = await db.execute(stmt)
    gym = res.scalars().first()

    if not gym:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Could not validate credentials",
        )
    return ("OWNER", gym.username, None)


# ─── RBAC gate dependencies ───────────────────────────────────────────────────

def require_owner(
    caller: tuple = Depends(get_caller_role),
) -> None:
    """
    Dependency that blocks non-OWNER callers with HTTP 403.
    Inject with: _rbac=Depends(require_owner)
    """
    role, *_ = caller
    if ROLE_RANK.get(role, 0) < ROLE_RANK["OWNER"]:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Owner access required",
        )


def require_owner_or_manager(
    caller: tuple = Depends(get_caller_role),
) -> None:
    """
    Dependency that blocks STAFF-only callers.
    OWNERs and MANAGERs pass through.
    """
    role, *_ = caller
    if ROLE_RANK.get(role, 0) < ROLE_RANK["MANAGER"]:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Manager or Owner access required",
        )


# ─── Branch-level access gate (AUDIT-FIX P0-4 / RBAC-03) ─────────────────────

async def require_branch_access(
    branch_id: str,
    payload: dict = Depends(get_jwt_payload),
    db: AsyncSession = Depends(get_async_db),
) -> None:
    """
    AUDIT-FIX (P0-4 / RBAC-03): Enforce branch-level access for staff.

    Checks that the calling user has an entry in UserBranchAccess for the
    given branch_id. OWNERs bypass the check (they have access to all branches).

    Usage in routers:
        @router.get("/{branch_id}/members")
        async def get_branch_members(
            branch_id: str,
            _branch=Depends(require_branch_access),
            ...
        ):
    """
    from models import UserBranchAccess

    gym_id = payload.get("sub") or payload.get("gymId")
    user_id = payload.get("userId")

    # Gym-owner tokens (no userId) have unrestricted branch access
    if not user_id:
        return

    # Staff/Manager: must have explicit branch access
    stmt = select(UserBranchAccess).where(
        UserBranchAccess.userId == user_id,
        UserBranchAccess.branchId == branch_id,
        UserBranchAccess.gymId == gym_id,
    )
    res = await db.execute(stmt)
    access = res.scalars().first()

    if not access:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have access to this branch.",
        )


# ─── Branch filter for data queries (SEC-02) ─────────────────────────────────

async def get_branch_filter(
    payload: dict = Depends(get_jwt_payload),
    db: AsyncSession = Depends(get_async_db),
) -> list | None:
    """
    SEC-02: Returns allowed branch UUIDs for STAFF callers; None for MANAGER/OWNER (unrestricted).
    Used in list endpoints to restrict STAFF to their assigned branches.
    Empty list → STAFF has no branch assignment → 403.
    HIGH-S-06: JWT decoded once by Depends(get_jwt_payload).
    """
    from models import UserBranchAccess

    role = payload.get("role")
    user_id = payload.get("userId")
    gym_id = payload.get("sub") or payload.get("gymId")

    if role == "OWNER" or (role is None and not user_id):
        return None  # gym-owner token — all branches
    
    if not user_id:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token: missing user ID for staff")

    stmt_user = select(User).where(
        User.id == user_id,
        User.gymId == gym_id,
        User.isActive == True,
    )
    res = await db.execute(stmt_user)
    user = res.scalars().first()
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="User not found")

    if ROLE_RANK.get(user.role, 0) >= ROLE_RANK["MANAGER"]:
        return None  # MANAGER/OWNER — all branches

    # STAFF: return their assigned branch IDs
    stmt_branches = select(UserBranchAccess.branchId).where(
        UserBranchAccess.userId == user_id,
        UserBranchAccess.gymId == gym_id,
    )
    res_branches = await db.execute(stmt_branches)
    return [row[0] for row in res_branches.fetchall()]
