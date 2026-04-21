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
import logging
from fastapi import Depends, HTTPException, status, Request
from jose import jwt, JWTError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core.database import get_async_db
from core.config import settings
from core.security import JWT_AUDIENCE, JWT_ISSUER, decode_access_token  # SEC-NEW-02
from models import Gym, User

logger = logging.getLogger(__name__)

async def get_token(request: Request) -> str:
    """SEC-01: Extract JWT strictly from HttpOnly cookie — no header fallback."""
    token = request.cookies.get("access_token")
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing access token cookie",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return token

ROLE_RANK = {"OWNER": 3, "MANAGER": 2, "STAFF": 1}


# ─── Primary gym dependency (unchanged — all existing routes use this) ─────────

async def get_current_gym(
    request: Request,
    token: str = Depends(get_token),
    db: AsyncSession = Depends(get_async_db),
) -> Gym:
    """
    Decode the JWT, validate the gymId, and return the Gym entity.
    SEC-02: Auto-validates branchId query param for STAFF — 403 if accessing an unauthorized branch.
    """
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )
    from sqlalchemy import text
    try:
        payload = decode_access_token(token)
        gymId: str | None = payload.get("sub") or payload.get("gymId")
        if gymId is None:
            raise credentials_exception
        await db.execute(text("SELECT set_config('app.current_gym_id', :gym_id, false)"), {"gym_id": gymId})
    except JWTError:
        raise credentials_exception

    stmt = select(Gym).where(Gym.id == gymId, Gym.isDeleted == False)
    res = await db.execute(stmt)
    gym = res.scalars().first()
    if gym is None:
        raise credentials_exception

    user_id = payload.get("userId")

    # SEC-HIGH-05: Enforce branch access for STAFF on explicit branchId/branch_id params.
    branch_id_param = request.query_params.get("branchId") or request.query_params.get("branch_id")
    if branch_id_param and user_id:
        from models import UserBranchAccess
        stmt_access = select(UserBranchAccess).where(
            UserBranchAccess.userId == user_id,
            UserBranchAccess.branchId == branch_id_param,
            UserBranchAccess.gymId == gymId,
        )
        res_access = await db.execute(stmt_access)
        if not res_access.scalars().first():
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You do not have access to this branch.",
            )

    # SEC-HIGH-05: When STAFF queries by member_id, verify that member belongs to
    # one of their assigned branches — prevents cross-branch data leakage via memberId.
    member_id_param = request.query_params.get("member_id") or request.query_params.get("memberId")
    if member_id_param and user_id:
        from models import Member, UserBranchAccess
        stmt_member = select(Member.branchId).where(
            Member.id == member_id_param,
            Member.gymId == gymId,
            Member.isDeleted == False,
        )
        member_res = await db.execute(stmt_member)
        member_branch = member_res.scalar()
        if member_branch is not None:
            stmt_allowed = select(UserBranchAccess).where(
                UserBranchAccess.userId == user_id,
                UserBranchAccess.branchId == member_branch,
                UserBranchAccess.gymId == gymId,
            )
            allowed_res = await db.execute(stmt_allowed)
            if not allowed_res.scalars().first():
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="You do not have access to this member's branch.",
                )

    return gym


# ─── Token payload extractor ──────────────────────────────────────────────────

def _decode_payload(token: str) -> dict:
    """Decode JWT and return payload dict; raises 401 on failure.
    SEC-NEW-02: Validates audience claim.
    """
    try:
        return decode_access_token(token)
    except JWTError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Could not validate credentials",
            headers={"WWW-Authenticate": "Bearer"},
        )


# ─── Caller identity: returns (role, username) ────────────────────────────────

async def get_caller_role(
    token: str = Depends(get_token),
    db: AsyncSession = Depends(get_async_db),
) -> tuple[str, str]:
    """
    Return (role, gymId) of the caller.
    - If token contains 'userId' → look up the User and return their role.
    - Otherwise (gym-owner token) → return ('OWNER', gym.username).
    This is the source of truth for RBAC checks.
    """
    payload = _decode_payload(token)
    # DATA-04: Read gymId purely from 'sub' claim
    gymId: str | None = payload.get("sub") or payload.get("gymId")
    
    # SW-04: Set session variable for PostgreSQL RLS isolation
    from sqlalchemy import text
    if gymId:
        await db.execute(text("SELECT set_config('app.current_gym_id', :gym_id, false)"), {"gym_id": gymId})

    userId: str | None = payload.get("userId")  # staff tokens include this
    # We no longer read username from JWT (DATA-04). We'll query it if needed or return a placeholder.
    # Return placeholder username since it's only logged, not used for auth.
    username: str = "redacted_user"

    if userId:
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
            return (user.role or "STAFF", user.username)
        # userId in token but no active DB record → 401 (user deleted or invalid)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Could not validate credentials — account inactive or not found.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    # Gym-owner token — no userId in payload
    stmt = select(Gym).where(Gym.id == gymId, Gym.isDeleted == False)
    res = await db.execute(stmt)
    gym = res.scalars().first()
    
    if not gym:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Could not validate credentials",
        )
    return ("OWNER", gym.username)


# ─── RBAC gate dependencies ───────────────────────────────────────────────────

def require_owner(
    caller: tuple = Depends(get_caller_role),
) -> None:
    """
    Dependency that blocks non-OWNER callers with HTTP 403.
    Inject with: _rbac=Depends(require_owner)
    """
    role, _ = caller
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
    role, _ = caller
    if ROLE_RANK.get(role, 0) < ROLE_RANK["MANAGER"]:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Manager or Owner access required",
        )


# ─── Branch-level access gate (AUDIT-FIX P0-4 / RBAC-03) ─────────────────────

async def require_branch_access(
    branch_id: str,
    token: str = Depends(get_token),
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

    payload = _decode_payload(token)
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
    token: str = Depends(get_token),
    db: AsyncSession = Depends(get_async_db),
) -> list | None:
    """
    SEC-02: Returns allowed branch UUIDs for STAFF callers; None for MANAGER/OWNER (unrestricted).
    Used in list endpoints to restrict STAFF to their assigned branches.
    Empty list → STAFF has no branch assignment → 403.
    """
    from models import UserBranchAccess

    payload = _decode_payload(token)
    user_id = payload.get("userId")
    gym_id = payload.get("sub") or payload.get("gymId")

    if not user_id:
        return None  # gym-owner token — all branches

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
