"""
core/superadmin_auth.py — Platform Superadmin Authentication
==============================================================
Isolated from gym/staff auth:
  - Tokens carry {"scope": "superadmin", "sa": <username>} with 60-minute expiry.
  - Tokens have NO 'sub' and NO 'gymId' claims, so gym dependencies reject them.
  - require_superadmin() reads ONLY the Authorization: Bearer <token> header (never cookies).
"""

import secrets
from datetime import timedelta

from fastapi import HTTPException, Request, status
from jose import JWTError

from core.config import settings
from core.security import create_access_token, decode_access_token

SUPERADMIN_TOKEN_EXPIRE_MINUTES = 60


def is_superadmin_configured() -> bool:
    """Return True when both SUPERADMIN_USERNAME and SUPERADMIN_PASSWORD_HASH are non-empty."""
    return bool(
        settings.SUPERADMIN_USERNAME
        and settings.SUPERADMIN_USERNAME.strip()
        and settings.SUPERADMIN_PASSWORD_HASH
        and settings.SUPERADMIN_PASSWORD_HASH.strip()
    )


def create_superadmin_token() -> str:
    """Create a 60-minute superadmin JWT with no 'sub' or 'gymId' claims."""
    if not is_superadmin_configured():
        raise RuntimeError("Superadmin credentials are not configured.")
    return create_access_token(
        data={
            "scope": "superadmin",
            "sa": settings.SUPERADMIN_USERNAME,
        },
        expires_delta=timedelta(minutes=SUPERADMIN_TOKEN_EXPIRE_MINUTES),
    )


async def require_superadmin(request: Request) -> str:
    """Validate Authorization Bearer token for platform superadmin access.

    Reads exclusively from the Authorization header (never cookies).
    Rejects with 401 unless scope == 'superadmin' and sa matches SUPERADMIN_USERNAME.
    """
    creds_exc = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate superadmin credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )

    if not is_superadmin_configured():
        raise creds_exc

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

    sa = payload.get("sa")
    configured_user = settings.SUPERADMIN_USERNAME
    if (
        not isinstance(sa, str)
        or not configured_user
        or not secrets.compare_digest(sa.encode("utf-8"), configured_user.encode("utf-8"))
    ):
        raise creds_exc

    return sa
