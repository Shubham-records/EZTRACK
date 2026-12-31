"""Self-service account endpoints for gym owners and staff."""

import asyncio
import logging
import time
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core import identity, rate_limit as rl_mod
from core.audit_utils import log_audit
from core.cache import broadcast_gym_changed
from core.database import get_async_db
from core.dependencies import get_caller_role, get_current_gym, invalidate_gym_cache
from core.rate_limit import rate_limit
from core.security import create_access_token, get_password_hash, verify_password_async
from models import Gym, User
from models.auth import OTPStore
from routers.auth import (
    _create_refresh_token,
    _hash_otp_lookup,
    _issue_otp,
    _revoke_all_refresh_tokens,
    _set_auth_cookies,
)
from schemas.account import (
    ChangeEmailRequest,
    ChangePasswordRequest,
    ChangeUsernameRequest,
    ConfirmEmailChangeRequest,
    ProfileUpdateRequest,
)

logger = logging.getLogger(__name__)
router = APIRouter()

PW_MAX_ATTEMPTS = 5
PW_WINDOW_SECONDS = 15 * 60


def _require_primary_owner(caller: tuple[str, str, str | None]) -> str:
    """Allow only the primary gym owner (token with user_id None)."""
    _role, username, user_id = caller
    if user_id is not None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Primary owner access required.",
        )
    return username


async def _get_locked_gym(db: AsyncSession, gym_id) -> Gym:
    """Load the active Gym row with a row lock for write or password checks."""
    gym = (
        await db.execute(
            select(Gym)
            .where(Gym.id == gym_id, Gym.isDeleted == False)
            .with_for_update()
        )
    ).scalars().first()
    if gym is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Could not validate credentials",
        )
    return gym


async def _verify_current_password(
    account_key: str,
    plain_password: str,
    stored_hash: str,
) -> None:
    """Check current password off the event loop and block after 5 wrong guesses in 15 minutes."""
    key = ("account_pw", account_key)
    now = time.time()
    recent = [t for t in rl_mod._login_attempts.get(key, []) if now - t < PW_WINDOW_SECONDS]
    if recent:
        rl_mod._login_attempts[key] = recent
    else:
        rl_mod._login_attempts.pop(key, None)

    if len(recent) >= PW_MAX_ATTEMPTS:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many wrong password attempts. Try again in 15 minutes.",
        )

    ok = await verify_password_async(plain_password, stored_hash)
    if not ok:
        now_fail = time.time()
        updated = [
            t for t in rl_mod._login_attempts.get(key, [])
            if now_fail - t < PW_WINDOW_SECONDS
        ]
        updated.append(now_fail)
        rl_mod._login_attempts[key] = updated
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Current password is incorrect.",
        )

    rl_mod._login_attempts.pop(key, None)


@router.patch("/profile")
@rate_limit("10/minute")
async def update_profile(
    body: ProfileUpdateRequest,
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    caller: tuple = Depends(get_caller_role),
    db: AsyncSession = Depends(get_async_db),
):
    """Update Gym.gymname for the primary gym owner."""
    _require_primary_owner(caller)
    gym = await _get_locked_gym(db, current_gym.id)

    old_name = gym.gymname
    gym.gymname = body.gymName

    log_audit(
        db,
        gym.id,
        "Gym",
        gym.id,
        "UPDATE_PROFILE",
        {"gymname": {"old": old_name, "new": gym.gymname}},
        gym.username,
    )
    await broadcast_gym_changed("gym", str(gym.id), db=db)
    await db.commit()
    invalidate_gym_cache(str(gym.id))

    return {"message": "Profile updated successfully.", "gymName": gym.gymname}


@router.post("/change-password")
@rate_limit("10/minute")
async def change_password(
    body: ChangePasswordRequest,
    request: Request,
    response: Response,
    current_gym: Gym = Depends(get_current_gym),
    caller: tuple = Depends(get_caller_role),
    db: AsyncSession = Depends(get_async_db),
):
    """Change the password for the caller's own account and rotate tokens."""
    _role, _username, user_id = caller

    if user_id is None:
        gym = await _get_locked_gym(db, current_gym.id)
        await _verify_current_password(f"gym:{gym.id}", body.currentPassword, gym.password)
        if body.newPassword == body.currentPassword:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="New password must be different.",
            )

        gym.password = await asyncio.to_thread(get_password_hash, body.newPassword)
        await _revoke_all_refresh_tokens(db, gym.id, user_id=None)
        raw_refresh = await _create_refresh_token(db, gym.id)
        access_token = create_access_token(
            data={"sub": str(gym.id), "gymId": str(gym.id), "role": "OWNER"}
        )
        log_audit(
            db,
            gym.id,
            "Gym",
            gym.id,
            "CHANGE_PASSWORD",
            {"password_changed": True},
            gym.username,
        )
        await broadcast_gym_changed("gym", str(gym.id), db=db)
        await db.commit()
        invalidate_gym_cache(str(gym.id))
    else:
        parsed_user_id = uuid.UUID(str(user_id))
        user = (
            await db.execute(
                select(User)
                .where(
                    User.id == parsed_user_id,
                    User.gymId == current_gym.id,
                    User.isActive == True,
                )
                .with_for_update()
            )
        ).scalars().first()
        if user is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Could not validate credentials",
            )

        await _verify_current_password(f"user:{user.id}", body.currentPassword, user.password)
        if body.newPassword == body.currentPassword:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="New password must be different.",
            )

        user.password = await asyncio.to_thread(get_password_hash, body.newPassword)
        await _revoke_all_refresh_tokens(db, current_gym.id, user_id=user.id)
        raw_refresh = await _create_refresh_token(db, current_gym.id, user_id=user.id)
        user_role = user.role or "STAFF"
        access_token = create_access_token(
            data={
                "sub": str(current_gym.id),
                "gymId": str(current_gym.id),
                "userId": str(user.id),
                "role": user_role,
            }
        )
        log_audit(
            db,
            current_gym.id,
            "Staff",
            user.id,
            "CHANGE_PASSWORD",
            {"password_changed": True},
            user.username,
        )
        await db.commit()

    csrf_token = _set_auth_cookies(response, access_token, raw_refresh)
    return {
        "message": "Password changed successfully.",
        "access_token": access_token,
        "refresh_token": raw_refresh,
        "token_type": "bearer",
        "csrf_token": csrf_token,
    }


@router.post("/change-username")
@rate_limit("10/minute")
async def change_username(
    body: ChangeUsernameRequest,
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    caller: tuple = Depends(get_caller_role),
    db: AsyncSession = Depends(get_async_db),
):
    """Change the primary owner's login username."""
    _require_primary_owner(caller)
    gym = await _get_locked_gym(db, current_gym.id)

    await _verify_current_password(f"gym:{gym.id}", body.currentPassword, gym.password)

    old_username = gym.username
    if body.newUsername == identity.normalize(old_username):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="New username must be different.",
        )

    await identity.claim(db, body.newUsername, "username", gym.id, user_id=None)
    await identity.release(db, old_username, user_id=None, gym_id=gym.id)
    gym.username = body.newUsername

    log_audit(
        db,
        gym.id,
        "Gym",
        gym.id,
        "CHANGE_USERNAME",
        {"username": {"old": old_username, "new": body.newUsername}},
        body.newUsername,
    )
    await broadcast_gym_changed("gym", str(gym.id), db=db)
    await db.commit()
    invalidate_gym_cache(str(gym.id))

    return {"message": "Username updated successfully.", "username": gym.username}


@router.post("/change-email/request")
@rate_limit("5/minute")
async def request_email_change(
    body: ChangeEmailRequest,
    request: Request,
    background_tasks: BackgroundTasks,
    current_gym: Gym = Depends(get_current_gym),
    caller: tuple = Depends(get_caller_role),
    db: AsyncSession = Depends(get_async_db),
):
    """Verify current password and send an OTP to the new email address."""
    _require_primary_owner(caller)
    gym = await _get_locked_gym(db, current_gym.id)

    await _verify_current_password(f"gym:{gym.id}", body.currentPassword, gym.password)

    if body.newEmail == identity.normalize(gym.email):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="New email must be different.",
        )

    if await identity.exists(db, body.newEmail):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Email already taken",
        )

    token_scope = f"email_change:{gym.id}:"
    otp_token = await _issue_otp(
        db,
        body.newEmail,
        background_tasks=background_tasks,
        token_scope=token_scope,
    )

    log_audit(
        db,
        gym.id,
        "Gym",
        gym.id,
        "REQUEST_EMAIL_CHANGE",
        {"email_change_requested": True},
        gym.username,
    )
    await db.commit()

    return {"message": "OTP sent to new email.", "otp_token": otp_token}


@router.post("/change-email/confirm")
@rate_limit("10/minute")
async def confirm_email_change(
    body: ConfirmEmailChangeRequest,
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    caller: tuple = Depends(get_caller_role),
    db: AsyncSession = Depends(get_async_db),
):
    """Verify the scoped OTP and update the primary owner's login email."""
    _require_primary_owner(caller)

    lookup_hash = _hash_otp_lookup(body.otp_token, f"email_change:{current_gym.id}:")
    otp_record = (
        await db.execute(
            select(OTPStore)
            .where(OTPStore.lookupTokenHash == lookup_hash, OTPStore.tokenType == "otp")
            .with_for_update()
        )
    ).scalars().first()

    if not otp_record:
        raise HTTPException(status_code=400, detail="OTP Token expired or invalid.")

    if otp_record.expiresAt < datetime.now(timezone.utc):
        raise HTTPException(status_code=400, detail="OTP Token expired.")

    if otp_record.attempts >= 3:
        raise HTTPException(
            status_code=400,
            detail="Too many failed attempts. Request a new OTP.",
        )

    if not await verify_password_async(body.otp, otp_record.otpHash):
        otp_record.attempts += 1
        await db.commit()
        raise HTTPException(status_code=400, detail="Invalid OTP code.")

    gym = await _get_locked_gym(db, current_gym.id)
    new_email = identity.normalize(otp_record.email)
    old_email = identity.normalize(gym.email)

    await db.delete(otp_record)
    await identity.claim(db, new_email, "email", gym.id, user_id=None)
    await identity.release(db, old_email, user_id=None, gym_id=gym.id)
    gym.email = new_email

    # Do not notify the old email: core/notification_utils.py only provides OTP emails.
    log_audit(
        db,
        gym.id,
        "Gym",
        gym.id,
        "CHANGE_EMAIL",
        {"email_changed": True},
        gym.username,
    )
    await broadcast_gym_changed("gym", str(gym.id), db=db)
    await db.commit()
    invalidate_gym_cache(str(gym.id))

    return {"message": "Email updated successfully.", "email": gym.email}
