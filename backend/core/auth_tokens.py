"""Shared refresh-token and auth-cookie helpers for gym and superadmin sessions."""

import hashlib
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import Response
from sqlalchemy import and_, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from core.config import settings
from core.csrf import generate_csrf_token
from models import RefreshToken

REFRESH_TOKEN_EXPIRE_HOURS = 6
SUPERADMIN_REFRESH_TOKEN_EXPIRE_HOURS = 12
ACCESS_COOKIE_MAX_AGE_SECONDS = 30 * 60
LOST_ANSWER_GRACE_SECONDS = 30


def hash_token(raw_token: str) -> str:
    """Return the SHA-256 hex digest of a refresh token."""
    return hashlib.sha256(raw_token.encode()).hexdigest()


async def create_refresh_token(
    db: AsyncSession,
    gym_id: str | uuid.UUID | None = None,
    user_id: str | uuid.UUID | None = None,
    token_family: str | None = None,
    *,
    superadmin_id: str | uuid.UUID | None = None,
    expire_hours: int | None = None,
) -> str:
    """Create and stage a RefreshToken row for one owner (gym/staff or superadmin)."""
    import secrets

    if superadmin_id is not None:
        if gym_id is not None or user_id is not None:
            raise ValueError("Superadmin refresh token cannot have gym_id or user_id")
        ttl_hours = expire_hours or SUPERADMIN_REFRESH_TOKEN_EXPIRE_HOURS
    else:
        if gym_id is None:
            raise ValueError("Gym refresh token requires gym_id")
        ttl_hours = expire_hours or REFRESH_TOKEN_EXPIRE_HOURS

    raw = secrets.token_urlsafe(48)
    expires = datetime.now(tz=timezone.utc) + timedelta(hours=ttl_hours)

    rt = RefreshToken(
        gymId=gym_id,
        userId=user_id,
        superAdminId=superadmin_id,
        tokenHash=hash_token(raw),
        tokenFamily=token_family or str(uuid.uuid4()),
        expiresAt=expires,
        # The time of the insert, not of the transaction start. A caller that waited for
        # a row lock must not make a token that looks older than the token before it.
        createdAt=func.clock_timestamp(),
    )
    db.add(rt)
    return raw


async def revoke_all_refresh_tokens(
    db: AsyncSession,
    gym_id: str | uuid.UUID,
    user_id: str | uuid.UUID | None = None,
) -> None:
    """Revoke all active refresh tokens for a gym owner or one staff user."""
    filters = [RefreshToken.gymId == gym_id, RefreshToken.isRevoked == False]
    if user_id is not None:
        filters.append(RefreshToken.userId == user_id)
    else:
        filters.append(RefreshToken.userId.is_(None))

    await db.execute(
        update(RefreshToken)
        .where(and_(*filters))
        .values(isRevoked=True)
    )


async def revoke_all_superadmin_refresh_tokens(
    db: AsyncSession,
    superadmin_id: str | uuid.UUID,
) -> None:
    """Revoke all active refresh tokens for a superadmin."""
    await db.execute(
        update(RefreshToken)
        .where(
            RefreshToken.superAdminId == superadmin_id,
            RefreshToken.isRevoked == False,
        )
        .values(isRevoked=True)
    )


async def revoke_token_family(db: AsyncSession, rt: RefreshToken) -> None:
    """Revoke all refresh tokens in the token family for that token owner."""
    if rt.superAdminId is not None:
        owner_filter = RefreshToken.superAdminId == rt.superAdminId
    elif rt.gymId is not None:
        owner_filter = RefreshToken.gymId == rt.gymId
    else:
        return

    await db.execute(
        update(RefreshToken)
        .where(
            RefreshToken.tokenFamily == rt.tokenFamily,
            owner_filter,
        )
        .values(isRevoked=True)
    )


async def replace_lost_successor(db: AsyncSession, rt: RefreshToken) -> bool:
    """Permit a used token one more time when its answer was probably lost.

    A page that closes during a refresh never stores the new token. The family must have
    exactly one token newer than this one. That token must be active and from the last
    seconds. Then revoke it and return True. A used successor makes a second newer token,
    so it never matches. Logout and a password change revoke the full family, so they
    never match. The caller must hold the lock on the SuperAdmin row or the Gym row.
    """
    # A None value becomes IS NULL. A gym token never matches a superadmin token.
    same_owner = (
        RefreshToken.tokenFamily == rt.tokenFamily,
        RefreshToken.superAdminId == rt.superAdminId,
        RefreshToken.gymId == rt.gymId,
        RefreshToken.userId == rt.userId,
    )
    newer = (
        await db.execute(
            select(RefreshToken.id)
            .where(*same_owner, RefreshToken.createdAt > rt.createdAt)
            .limit(2)
        )
    ).scalars().all()
    if len(newer) != 1:
        return False

    result = await db.execute(
        update(RefreshToken)
        .where(
            RefreshToken.id == newer[0],
            RefreshToken.isRevoked == False,
            RefreshToken.createdAt > func.now() - timedelta(seconds=LOST_ANSWER_GRACE_SECONDS),
        )
        # The past end time stops a grace for the lost token itself.
        .values(isRevoked=True, expiresAt=func.now() - timedelta(days=1))
    )
    return result.rowcount > 0


def set_auth_cookies(
    response: Response,
    access_token: str,
    raw_refresh: str,
    *,
    refresh_max_age: int = REFRESH_TOKEN_EXPIRE_HOURS * 3600,
) -> str:
    """Set HttpOnly auth cookies and the CSRF cookie, and return the CSRF token."""
    response.set_cookie(
        key="refresh_token",
        value=raw_refresh,
        httponly=True,
        secure=settings.SECURE_COOKIES,
        samesite="none",
        max_age=refresh_max_age,
    )
    response.set_cookie(
        key="access_token",
        value=access_token,
        httponly=True,
        secure=settings.SECURE_COOKIES,
        samesite="none",
        max_age=ACCESS_COOKIE_MAX_AGE_SECONDS,
    )
    csrf_token = generate_csrf_token(access_token)
    response.set_cookie(
        key="csrf_token",
        value=csrf_token,
        httponly=False,
        secure=settings.SECURE_COOKIES,
        samesite="none",
        max_age=refresh_max_age,
    )
    return csrf_token
