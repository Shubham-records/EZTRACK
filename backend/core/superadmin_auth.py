"""
core/superadmin_auth.py — Platform Superadmin Authentication
==============================================================
Isolated from gym/staff auth:
  - Tokens carry {"scope": "superadmin", "sa": <SuperAdmin.id>} with 60-minute expiry.
  - Tokens have NO 'sub' and NO 'gymId' claims, so gym dependencies reject them.
  - require_superadmin() reads ONLY the Authorization: Bearer <token> header (never cookies)
    and verifies the SuperAdmin row exists in PostgreSQL.
"""

import uuid
from datetime import timedelta

from fastapi import Depends, HTTPException, Request, status
from jose import JWTError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core.config import settings
from core.database import get_async_db
from core.security import create_access_token, decode_access_token
from models.platform import SuperAdmin

SUPERADMIN_TOKEN_EXPIRE_MINUTES = 60


def is_superadmin_configured() -> bool:
    """Return True when both bootstrap env vars SUPERADMIN_USERNAME and SUPERADMIN_PASSWORD_HASH are set."""
    return bool(
        settings.SUPERADMIN_USERNAME
        and settings.SUPERADMIN_USERNAME.strip()
        and settings.SUPERADMIN_PASSWORD_HASH
        and settings.SUPERADMIN_PASSWORD_HASH.strip()
    )


def create_superadmin_token(superadmin_id: str | uuid.UUID) -> str:
    """Create a 60-minute superadmin JWT with no 'sub' or 'gymId' claims."""
    return create_access_token(
        data={
            "scope": "superadmin",
            "sa": str(superadmin_id),
        },
        expires_delta=timedelta(minutes=SUPERADMIN_TOKEN_EXPIRE_MINUTES),
    )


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

    return sa
