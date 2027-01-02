"""
core/superadmin_auth.py — Platform Superadmin Authentication
==============================================================
Isolated from gym/staff auth:
  - Tokens carry {"scope": "superadmin", "sa": <SuperAdmin.id>}.
  - Tokens have NO 'sub' and NO 'gymId' claims, so gym dependencies reject them.
  - require_superadmin() reads ONLY the Authorization: Bearer <token> header (never cookies)
    and verifies the SuperAdmin row exists in PostgreSQL.
"""

import hashlib
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from typing import Callable

from fastapi import Depends, HTTPException, Request, status
from jose import JWTError
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core import identity
from core.config import settings
from core.database import get_async_db
from core.security import (
    DUMMY_HASH,
    create_access_token,
    decode_access_token,
    verify_password_async,
)
from models.platform import SuperAdmin

SUPERADMIN_TOKEN_EXPIRE_MINUTES = 60
SUPERADMIN_SESSION_ACCESS_EXPIRE_MINUTES = 30


def is_superadmin_configured() -> bool:
    """Return True when both bootstrap env vars SUPERADMIN_USERNAME and SUPERADMIN_PASSWORD_HASH are set."""
    return bool(
        settings.SUPERADMIN_USERNAME
        and settings.SUPERADMIN_USERNAME.strip()
        and settings.SUPERADMIN_PASSWORD_HASH
        and settings.SUPERADMIN_PASSWORD_HASH.strip()
    )


def _password_version(password_hash: str) -> str:
    """Return a short mark that changes when the password hash changes."""
    return hashlib.sha256(password_hash.encode()).hexdigest()[:16]


def create_superadmin_token(
    superadmin_id: str | uuid.UUID,
    expires_minutes: int = SUPERADMIN_TOKEN_EXPIRE_MINUTES,
    password_hash: str | None = None,
) -> str:
    """Create a superadmin JWT with no 'sub' or 'gymId' claims.

    With password_hash, the token stops when the password changes.
    """
    data = {
        "scope": "superadmin",
        "sa": str(superadmin_id),
    }
    if password_hash is not None:
        data["pwv"] = _password_version(password_hash)
    return create_access_token(
        data=data,
        expires_delta=timedelta(minutes=expires_minutes),
    )


async def is_superadmin_identifier(
    db: AsyncSession,
    identifier: str | None,
) -> tuple[bool, SuperAdmin | None, bool]:
    """Check if identifier belongs to a superadmin or the env bootstrap account.

    Returns (is_sa_name, preloaded_sa, any_sa_exists).
    """
    norm = identity.normalize(identifier)
    if not norm:
        any_sa = (await db.execute(select(SuperAdmin.id).limit(1))).scalar() is not None
        return (False, None, any_sa)

    sa = await identity.resolve_superadmin(db, norm)
    if sa is not None:
        return (True, sa, True)

    any_sa = (await db.execute(select(SuperAdmin.id).limit(1))).scalar() is not None
    if not any_sa and is_superadmin_configured():
        sa_user_norm = identity.normalize(settings.SUPERADMIN_USERNAME) or ""
        if sa_user_norm and secrets.compare_digest(
            norm.encode("utf-8"),
            sa_user_norm.encode("utf-8"),
        ):
            return (True, None, False)

    return (False, None, any_sa)


async def authenticate_superadmin(
    db: AsyncSession,
    username: str,
    password: str,
    *,
    require_configured: bool = False,
    preloaded_sa: SuperAdmin | None = None,
    any_sa_exists: bool | None = None,
    on_verified: Callable[[SuperAdmin | None], None] | None = None,
    commit: bool = True,
) -> SuperAdmin | None:
    """Verify superadmin credentials (including env bootstrap) with constant-time bcrypt.

    Runs one bcrypt check in normal paths. Raises HTTP 503 if require_configured is
    True and neither a SuperAdmin row nor env bootstrap credentials exist.
    """
    norm = identity.normalize(username) or ""
    now = datetime.now(timezone.utc)

    sa = preloaded_sa if preloaded_sa is not None else await identity.resolve_superadmin(db, norm)
    if sa is not None:
        password_ok = await verify_password_async(password, sa.password)
        if not password_ok:
            return None
        if on_verified is not None:
            on_verified(sa)
        sa.lastLoginAt = now
        if commit:
            await db.commit()
        return sa

    if any_sa_exists is None:
        any_sa_exists = (await db.execute(select(SuperAdmin.id).limit(1))).scalar() is not None

    if any_sa_exists:
        # Ignore env credentials once any SuperAdmin row exists.
        await verify_password_async(password, DUMMY_HASH)
        return None

    if not is_superadmin_configured():
        if require_configured:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Superadmin not configured",
            )
        await verify_password_async(password, DUMMY_HASH)
        return None

    sa_user = (settings.SUPERADMIN_USERNAME or "").strip()
    sa_user_norm = identity.normalize(sa_user) or ""
    sa_hash = (settings.SUPERADMIN_PASSWORD_HASH or "").strip()

    # Run both checks to avoid leaking username validity through timing.
    username_ok = bool(norm) and secrets.compare_digest(
        norm.encode("utf-8"),
        sa_user_norm.encode("utf-8"),
    )
    password_ok = await verify_password_async(password, sa_hash)
    if not (username_ok and password_ok):
        return None

    if on_verified is not None:
        on_verified(None)

    sa = SuperAdmin(
        username=sa_user,
        password=sa_hash,
        lastLoginAt=now,
    )
    try:
        db.add(sa)
        await db.flush()
        await identity.claim_superadmin(db, sa_user, sa.id)
        if commit:
            await db.commit()
            await db.refresh(sa)
        return sa
    except IntegrityError:
        await db.rollback()
        sa = await identity.resolve_superadmin(db, sa_user_norm)
        if sa is None or not await verify_password_async(password, sa.password):
            return None
        sa.lastLoginAt = now
        if commit:
            await db.commit()
        return sa
    except HTTPException:
        await db.rollback()
        raise


async def require_superadmin(
    request: Request,
    db: AsyncSession = Depends(get_async_db),
) -> SuperAdmin:
    """Validate Authorization Bearer token for platform superadmin access.

    Reads exclusively from the Authorization header (never cookies).
    Rejects with 401 unless scope == 'superadmin' and sa resolves to a SuperAdmin row.
    """
    creds_exc = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate superadmin credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )

    auth_header = request.headers.get("Authorization")
    if not auth_header:
        raise creds_exc

    parts = auth_header.split(" ", 1)
    if len(parts) != 2 or parts[0] != "Bearer" or not parts[1].strip():
        raise creds_exc

    token = parts[1].strip()
    try:
        payload = decode_access_token(token)
    except JWTError:
        raise creds_exc

    if not isinstance(payload, dict):
        raise creds_exc
    if payload.get("scope") != "superadmin":
        raise creds_exc
    if "sub" in payload or "gymId" in payload:
        raise creds_exc

    sa_id = payload.get("sa")
    if not isinstance(sa_id, str) or not sa_id.strip():
        raise creds_exc

    try:
        parsed_id = uuid.UUID(sa_id)
    except (ValueError, TypeError):
        raise creds_exc

    sa = (
        await db.execute(select(SuperAdmin).where(SuperAdmin.id == parsed_id))
    ).scalars().first()
    if sa is None:
        raise creds_exc

    # Tokens from before this release have no pwv. They end after 60 minutes at most.
    token_pwv = payload.get("pwv")
    if token_pwv is not None and token_pwv != _password_version(sa.password):
        raise creds_exc

    return sa
