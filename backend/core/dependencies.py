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
from fastapi import Depends, HTTPException, status
from fastapi.security import OAuth2PasswordBearer
from jose import jwt, JWTError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core.database import get_async_db
from core.config import settings
from core.security import JWT_AUDIENCE, JWT_ISSUER, decode_access_token  # SEC-NEW-02
from models.all_models import Gym, User

logger = logging.getLogger(__name__)

oauth2_scheme = OAuth2PasswordBearer(tokenUrl="api/auth/login")

ROLE_RANK = {"OWNER": 3, "MANAGER": 2, "STAFF": 1}


# ─── Primary gym dependency (unchanged — all existing routes use this) ─────────

async def get_current_gym(
    token: str = Depends(oauth2_scheme),
    db: AsyncSession = Depends(get_async_db),
) -> Gym:
    """
    Decode the JWT, validate the gymId, and return the Gym entity.
    Used by every authenticated route.
    """
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )
    from sqlalchemy import text
    try:
        # SEC-NEW-02 & SEC-V-06: Validate audience claim & support key rotation
        payload = decode_access_token(token)
        gymId: str | None = payload.get("gymId")
        if gymId is None:
            raise credentials_exception
            
        # SW-04: Set session variable for PostgreSQL RLS isolation
        await db.execute(text("SELECT set_config('app.current_gym_id', :gym_id, false)"), {"gym_id": gymId})
        
    except JWTError:
        raise credentials_exception

    stmt = select(Gym).where(Gym.id == gymId, Gym.isDeleted == False)
    res = await db.execute(stmt)
    gym = res.scalars().first()
    
    if gym is None:
        raise credentials_exception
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
    token: str = Depends(oauth2_scheme),
    db: AsyncSession = Depends(get_async_db),
) -> tuple[str, str]:
    """
    Return (role, username) of the caller.
    - If token contains 'userId' → look up the User and return their role.
    - Otherwise (gym-owner token) → return ('OWNER', gym.username).
    This is the source of truth for RBAC checks.
    """
    payload = _decode_payload(token)
    gymId: str | None = payload.get("gymId")
    
    # SW-04: Set session variable for PostgreSQL RLS isolation
    from sqlalchemy import text
    if gymId:
        await db.execute(text("SELECT set_config('app.current_gym_id', :gym_id, false)"), {"gym_id": gymId})

    userId: str | None = payload.get("userId")  # staff tokens include this
    username: str = payload.get("username", "")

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
