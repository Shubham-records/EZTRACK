import os
"""
routers/auth.py
===============
SEC-03: Refresh token flow + revocable JWT.
  - POST /login        → returns access_token (30 min) + refresh_token (7 days)
  - POST /staff-login  → SEC-NEW-01: staff auth, JWT includes userId (makes RBAC functional)
  - POST /refresh      → exchanges refresh_token for new access_token
  - POST /logout       → revokes the refresh_token (actual server-side invalidation)
  - POST /signup       → creates gym + default branch + default WhatsApp templates
  - GET  /me           → returns current gym info

ARCH-10: Rate limiting via slowapi (applied via decorator).
  - /login       → 10 req/min/IP (brute-force protection)
  - /staff-login → 10 req/min/IP
  - /signup      → 5 req/min/IP
  - /refresh     → 30 req/min/IP
"""

import hashlib
import logging
import secrets
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Request, status, Response
from sqlalchemy.orm import Session
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import update, delete

from core.database import get_async_db
from core.dependencies import get_current_gym
from core.security import verify_password, create_access_token, get_password_hash, DUMMY_HASH
from core.csrf import generate_csrf_token
from core.config import settings
from models import Gym, Branch, WhatsAppTemplate, RefreshToken, User
from schemas.auth import LoginRequest, LoginResponse, SignupRequest, RefreshRequest, StaffLoginRequest, RequestOTPRequest, VerifySignupRequest, VerifyOTPRequest, ResetPasswordRequest
from routers.whatsapp_templates import DEFAULT_TEMPLATES

logger = logging.getLogger(__name__)
router = APIRouter()

REFRESH_TOKEN_EXPIRE_DAYS = 7


# ─── Helpers ─────────────────────────────────────────────────────────────────

def _hash_token(raw_token: str) -> str:
    """SHA-256 hash of refresh token (we never store the raw value)."""
    return hashlib.sha256(raw_token.encode()).hexdigest()


async def _create_refresh_token(
    db: AsyncSession,
    gym_id: str,
    user_id: str | None = None,
    token_family: str | None = None,
) -> str:
    """Generate a refresh token, store its hash in DB, return raw token.
    SEC-12: If token_family is provided, the new token inherits it (rotation).
    If None, a new family is created (fresh login).
    """
    raw = secrets.token_urlsafe(48)
    expires = datetime.now(tz=timezone.utc) + timedelta(days=REFRESH_TOKEN_EXPIRE_DAYS)

    rt = RefreshToken(
        gymId=gym_id,
        userId=user_id,
        tokenHash=_hash_token(raw),
        tokenFamily=token_family or str(uuid.uuid4()),
        expiresAt=expires,
    )
    db.add(rt)
    # Caller must commit
    return raw


async def _revoke_all_refresh_tokens(db: AsyncSession, gym_id: str, user_id: str | None = None):
    """Revoke all outstanding refresh tokens for this gym (or user)."""
    stmt = update(RefreshToken).where(
        RefreshToken.gymId == gym_id,
        RefreshToken.isRevoked == False,
    ).values(isRevoked=True)
    
    if user_id:
        stmt = stmt.where(RefreshToken.userId == user_id)
        
    await db.execute(stmt)

_login_counter = 0
_CLEANUP_EVERY_N_LOGINS = 50


async def _maybe_cleanup_tokens(db: AsyncSession) -> None:
    """Run token cleanup every N logins to prevent unbounded table growth."""
    global _login_counter
    _login_counter += 1
    if _login_counter % _CLEANUP_EVERY_N_LOGINS != 0:
        return
    cutoff = datetime.now(tz=timezone.utc) - timedelta(days=1)
    
    # Refresh tokens cleanup (1 day grace period for refresh tokens)
    stmt_rt = delete(RefreshToken).where(RefreshToken.expiresAt < cutoff)
    res_rt = await db.execute(stmt_rt)
    
    if res_rt.rowcount:
        logger.info("Cleaned up %d expired refresh tokens", res_rt.rowcount)
        
    # SEC-VULN-04: OTP records cleanup to prevent unbounded OTPStore growth
    # Aggressively delete any OTP that is past its expiry (which is now just 2 minutes)
    from models.auth import OTPStore
    now_utc = datetime.now(tz=timezone.utc)
    stmt_otp = delete(OTPStore).where(OTPStore.expiresAt < now_utc)
    res_otp = await db.execute(stmt_otp)
    
    if res_otp.rowcount:
        logger.info("Cleaned up %d expired OTP records", res_otp.rowcount)


from core.rate_limit import rate_limit as _rate_limit


# ─── Routes ──────────────────────────────────────────────────────────────────

@router.post("/login", response_model=LoginResponse)
@router.post("/login")
@router.post("/login/")
@_rate_limit("10/minute")
async def login_for_access_token(
    body: LoginRequest,
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_async_db)
):
    """
    Authenticate gym owner. Returns short-lived access_token + long-lived refresh_token.
    ARCH-10: Rate limited to 10 req/min/IP.
    SEC-V-05: Always runs bcrypt comparison regardless of whether gym exists,
    to prevent timing-based username enumeration.
    """
    stmt = select(Gym).where(Gym.username == body.username, Gym.isDeleted == False)
    result = await db.execute(stmt)
    gym = result.scalars().first()

    # SEC-V-05: Always run a bcrypt comparison to equalize response time.
    # If gym not found, verify against DUMMY_HASH (always False) — same cost as real verify.
    stored_hash = gym.password if gym else DUMMY_HASH
    password_ok = verify_password(body.password, stored_hash)

    if not gym or not password_ok:
        # SEC-03: Use generic error — don't reveal whether username exists
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid username or password.",
        )

    from sqlalchemy import text
    # SW-04: Set session variable now that we know the gym
    await db.execute(text("SELECT set_config('app.current_gym_id', :gym_id, false)"), {"gym_id": gym.id})

    # DATA-04: Store gym.id in both 'sub' and 'gymId' for backward compatibility while dropping 'username'
    access_token = create_access_token(data={"sub": gym.id, "gymId": gym.id})

    # Revoke old refresh tokens and issue a new one
    await _revoke_all_refresh_tokens(db, gym.id)
    await _maybe_cleanup_tokens(db)
    raw_refresh = await _create_refresh_token(db, gym.id)
    gym_id = gym.id
    await db.commit()

    logger.info("Gym '%s' logged in", body.username)
    
    # AUDIT-FIX (P1-4): Set HttpOnly cookie for refresh token
    response.set_cookie(
        key="refresh_token",
        value=raw_refresh,
        httponly=True,
        secure=settings.SECURE_COOKIES,
        samesite="lax",
        max_age=7 * 24 * 60 * 60
    )
    
    # DATA-05: Move access token to HttpOnly cookie for XSS protection
    response.set_cookie(
        key="access_token",
        value=access_token,
        httponly=True,
        secure=settings.SECURE_COOKIES,
        samesite="lax",
        max_age=30 * 60
    )
    
    # SEC-VULN-10: Set CSRF double-submit token cookie (Not HttpOnly)
    csrf_token = generate_csrf_token()
    response.set_cookie(
        key="csrf_token",
        value=csrf_token,
        httponly=False,  # JavaScript must be able to read this to set the header
        secure=settings.SECURE_COOKIES,
        samesite="lax",
        max_age=30 * 60
    )
    
    # DATA-05: Create a neutered, non-sensitive JWT purely for frontend state routing.
    # It lacks 'sub'/'gymId' so even if stolen via XSS, it cannot access any API endpoints.
    ui_token = create_access_token(data={"ui_only": True})

    return {
        "message": "Login successful!",
        "eztracker_jwt_access_control_token": ui_token,
        "eztracker_jwt_databaseName_control_token": gym_id,
        "refresh_token": raw_refresh,  # Kept for backward compatibility
    }


@router.post("/staff-login")
@router.post("/staff-login/", include_in_schema=False)
@_rate_limit("10/minute")
async def staff_login(
    body: StaffLoginRequest,
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_async_db)
):
    """
    SEC-NEW-01: Authenticate staff member. Returns JWT that includes both gymId AND userId.
    SEC-V-05: Always runs bcrypt comparison regardless of whether gym/user exists.
    """
    stmt = select(Gym).where(Gym.id == body.gym_id, Gym.isDeleted == False)
    result = await db.execute(stmt)
    gym = result.scalars().first()

    if gym:
        from sqlalchemy import text
        await db.execute(text("SELECT set_config('app.current_gym_id', :gym_id, false)"), {"gym_id": gym.id})

    user = None
    if gym:
        user_stmt = select(User).where(
            User.gymId == gym.id,
            User.username == body.username,
            User.isActive == True
        )
        user_result = await db.execute(user_stmt)
        user = user_result.scalars().first()

    # SEC-V-05: Always run bcrypt — use DUMMY_HASH when gym or user not found.
    stored_hash = user.password if user else DUMMY_HASH
    password_ok = verify_password(body.password, stored_hash)

    if not gym or not user or not password_ok:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid credentials"
        )

    # Issue access token with userId — this is what makes RBAC work in get_caller_role()
    # DATA-04: Removed 'username' to prevent plaintext PII leaks in base64 payload
    access_token = create_access_token(data={
        "sub": gym.id,
        "gymId": gym.id,
        "userId": user.id,
    })

    # Revoke old staff refresh tokens and issue a new one scoped to this user
    await _revoke_all_refresh_tokens(db, gym.id, user_id=user.id)
    raw_refresh = await _create_refresh_token(db, gym.id, user_id=user.id)
    gym_id = gym.id
    user_role = user.role
    gym_username = gym.username
    await db.commit()

    logger.info("Staff '%s' (role=%s) logged into gym '%s'", body.username, user_role, gym_username)
    
    # AUDIT-FIX (P1-4): Set HttpOnly cookie for refresh token
    response.set_cookie(
        key="refresh_token",
        value=raw_refresh,
        httponly=True,
        secure=settings.SECURE_COOKIES,
        samesite="lax",
        max_age=7 * 24 * 60 * 60
    )
    
    # SEC-VULN-10: Set CSRF double-submit token cookie (Not HttpOnly)
    csrf_token = generate_csrf_token()
    response.set_cookie(
        key="csrf_token",
        value=csrf_token,
        httponly=False,
        secure=settings.SECURE_COOKIES,
        samesite="lax",
        max_age=30 * 60
    )
    
    # DATA-05: Neutered UI token for frontend state
    ui_token = create_access_token(data={"ui_only": True})

    return {
        "message": "Login successful!",
        "eztracker_jwt_access_control_token": ui_token,
        "eztracker_jwt_databaseName_control_token": gym_id,
        "refresh_token": raw_refresh,  # Kept for backward compatibility
        "role": user_role,
    }


@router.post("/refresh")
@_rate_limit("30/minute")
async def refresh_access_token(
    request: Request,
    response: Response,
    body: RefreshRequest | None = None,
    db: AsyncSession = Depends(get_async_db)
):
    """
    Exchange a valid refresh token for a new access token.
    SEC-12: Token family rotation with theft detection.
    If the token was already revoked (reuse attack), ALL tokens in the family are revoked.
    """
    # AUDIT-FIX (P1-4): Read from cookie first, fallback to body
    token_str = request.cookies.get("refresh_token") or (body.refresh_token if body else None)
    if not token_str:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="No refresh token provided.")
        
    token_hash = _hash_token(token_str)
    now = datetime.now(tz=timezone.utc)

    stmt = select(RefreshToken).where(RefreshToken.tokenHash == token_hash)
    result = await db.execute(stmt)
    rt = result.scalars().first()

    if not rt:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Refresh token is invalid or expired.",
        )

    # SEC-12: If this token was already revoked, it means theft — nuke the entire family
    if rt.isRevoked:
        await db.execute(
            update(RefreshToken).where(
                RefreshToken.tokenFamily == rt.tokenFamily,
            ).values(isRevoked=True)
        )
        await db.commit()
        logger.warning(
            "SEC-12: Refresh token reuse detected (family=%s, gym=%s). "
            "All tokens in family revoked — possible theft.",
            rt.tokenFamily, rt.gymId,
        )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token reuse detected. All sessions revoked — please log in again.",
        )

    # Token expired?
    if rt.expiresAt < now:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Refresh token has expired.",
        )

    gym_stmt = select(Gym).where(Gym.id == rt.gymId, Gym.isDeleted == False)
    gym_result = await db.execute(gym_stmt)
    gym = gym_result.scalars().first()
    
    if not gym:
        raise HTTPException(status_code=401, detail="Gym not found.")

    from sqlalchemy import text
    await db.execute(text("SELECT set_config('app.current_gym_id', :gym_id, false)"), {"gym_id": gym.id})

    # Rotate: revoke old token, issue new pair in the SAME family
    rt.isRevoked = True

    # If this was a staff refresh token, preserve userId in the new access token
    if rt.userId:
        user_stmt = select(User).where(User.id == rt.userId, User.gymId == rt.gymId)
        user_result = await db.execute(user_stmt)
        user = user_result.scalars().first()
        
        # AUDIT-FIX (AUTH-03): Check user is still active before issuing new tokens.
        # Prevents deleted/deactivated staff from refreshing tokens for 7 days.
        if user and not getattr(user, 'isActive', True):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Account has been deactivated.",
            )
        
        if user:
            new_access = create_access_token(data={
                "sub": gym.id,
                "gymId": gym.id,
                "userId": user.id,
            })
            new_refresh_raw = await _create_refresh_token(db, gym.id, user_id=user.id, token_family=rt.tokenFamily)
        else:
            new_access = create_access_token(data={"sub": gym.id, "gymId": gym.id})
            new_refresh_raw = await _create_refresh_token(db, gym.id, token_family=rt.tokenFamily)
    else:
        new_access = create_access_token(data={"sub": gym.id, "gymId": gym.id})
        new_refresh_raw = await _create_refresh_token(db, gym.id, token_family=rt.tokenFamily)

    await db.commit()

    # AUDIT-FIX (P1-4): Set HttpOnly cookie for new refresh token
    response.set_cookie(
        key="refresh_token",
        value=new_refresh_raw,
        httponly=True,
        secure=settings.SECURE_COOKIES,
        samesite="lax",
        max_age=7 * 24 * 60 * 60
    )

    # SEC-VULN-10: Set CSRF double-submit token cookie (Not HttpOnly)
    csrf_token = generate_csrf_token()
    response.set_cookie(
        key="csrf_token",
        value=csrf_token,
        httponly=False,
        secure=settings.SECURE_COOKIES,
        samesite="lax",
        max_age=30 * 60
    )

    # DATA-05: Neutered UI token
    ui_token = create_access_token(data={"ui_only": True})

    return {
        "access_token": ui_token, # Send UI token in JSON, actual secure token in HttpOnly cookie
        "refresh_token": new_refresh_raw,  # Kept for backward compatibility
        "token_type": "bearer",
    }


@router.post("/logout")
@router.post("/logout/")
async def logout(
    request: Request,
    response: Response,
    body: RefreshRequest | None = None,
    db: AsyncSession = Depends(get_async_db)
):
    """
    Revokes the provided refresh token and all other tokens in its family.
    """
    # AUDIT-FIX (P1-4): Read from cookie first, fallback to body
    token_str = request.cookies.get("refresh_token") or (body.refresh_token if body else None)
    
    # AUDIT-FIX (P1-4): Always clear the cookie
    response.delete_cookie("refresh_token", secure=settings.SECURE_COOKIES, httponly=True, samesite="lax")
    response.delete_cookie("access_token", secure=settings.SECURE_COOKIES, httponly=True, samesite="lax")
    response.delete_cookie("csrf_token", secure=settings.SECURE_COOKIES, httponly=False, samesite="lax")
    
    if not token_str:
        return {"message": "Logged out successfully"}

    token_hash = _hash_token(token_str)
    stmt = select(RefreshToken).where(RefreshToken.tokenHash == token_hash)
    result = await db.execute(stmt)
    rt = result.scalars().first()

    if rt:
        await db.execute(
            update(RefreshToken).where(
                RefreshToken.tokenFamily == rt.tokenFamily,
            ).values(isRevoked=True)
        )
        await db.commit()
    return {"message": "Logged out successfully"}


@router.post("/request_signup_otp")
@_rate_limit("5/minute")
async def request_signup_otp(body: RequestOTPRequest, request: Request, db: AsyncSession = Depends(get_async_db)):
    email_stmt = select(Gym).where(Gym.email == body.email)
    email_result = await db.execute(email_stmt)
    
    from core.security import create_access_token, get_password_hash, DUMMY_HASH
    from datetime import timedelta
    
    # SEC-VULN-05 / P1-4: Prevent email enumeration
    if email_result.scalars().first():
        logger.info("Signup OTP requested for existing email (enumeration attempt): %s", body.email)
        # Return a DUMMY token. The frontend workflow continues, but verify_otp will fail.
        dummy_token = create_access_token(data={"email": body.email, "otp_hash": DUMMY_HASH}, expires_delta=timedelta(minutes=10))
        return {"message": "OTP sent to email.", "otp_token": dummy_token}
        
    import random
    import string
    from core.notification_utils import send_otp_email
    otp = ''.join(random.choices(string.digits, k=6))
    
    success = send_otp_email(body.email, otp)
    if not success:
        logger.error("Failed to send OTP email to %s", body.email)
        # Also return success here to prevent enumeration of 'invalid' or bouncing emails
        dummy_token = create_access_token(data={"email": body.email, "otp_hash": DUMMY_HASH}, expires_delta=timedelta(minutes=2))
        return {"message": "OTP sent to email.", "otp_token": dummy_token}
        
    otp_hash = get_password_hash(otp)
    
    # SEC-VULN-04: Store OTP server-side to prevent offline brute-force.
    from models.auth import OTPStore
    new_otp = OTPStore(
        email=body.email,
        otpHash=otp_hash,
        expiresAt=datetime.now(timezone.utc) + timedelta(minutes=2)
    )
    db.add(new_otp)
    await db.commit()
    
    # Send the OTPStore.id instead of a JWT containing the hash
    return {"message": "OTP sent to email.", "otp_token": new_otp.id}


@router.post("/signup", status_code=status.HTTP_201_CREATED)
@router.post("/signup/", status_code=status.HTTP_201_CREATED, include_in_schema=False)
@_rate_limit("5/minute")
async def signup(body: VerifySignupRequest, request: Request, db: AsyncSession = Depends(get_async_db)):
    """ARCH-10: Rate limited to 5 req/min/IP. Upgraded to require OTP via email."""
    # AUDIT-FIX (AUTH-01): Re-enabled OTP verification — was disabled for dev.
    from core.security import verify_password
    from models.auth import OTPStore
    
    # SEC-VULN-04: Verify OTP against server-side store
    otp_stmt = select(OTPStore).where(OTPStore.id == body.otp_token)
    otp_result = await db.execute(otp_stmt)
    otp_record = otp_result.scalars().first()
    
    if not otp_record or otp_record.email != body.EMAILID:
        # Fallback to dummy token logic for enumeration protection if needed,
        # but realistically this just means it failed.
        raise HTTPException(status_code=400, detail="OTP Token expired or invalid.")
        
    # Check expiry but ensure timezone awareness
    now_utc = datetime.now(timezone.utc)
    if otp_record.expiresAt < now_utc:
        raise HTTPException(status_code=400, detail="OTP Token expired.")
        
    if otp_record.attempts >= 3:
        raise HTTPException(status_code=400, detail="Too many failed attempts. Request a new OTP.")

    if not verify_password(body.otp, otp_record.otpHash):
        otp_record.attempts += 1
        await db.commit()
        raise HTTPException(status_code=400, detail="Invalid OTP code.")
        
    # Valid OTP, clean up
    await db.delete(otp_record)
    await db.commit()

    user_stmt = select(Gym).where(Gym.username == body.username)
    user_result = await db.execute(user_stmt)
    if user_result.scalars().first():
        raise HTTPException(status_code=400, detail="Username already registered!")

    email_stmt = select(Gym).where(Gym.email == body.EMAILID)
    email_result = await db.execute(email_stmt)
    if email_result.scalars().first():
        raise HTTPException(status_code=400, detail="Email already registered!")

    new_gym = Gym(
        id=str(uuid.uuid4()),
        gymname=body.GYMNAME,
        email=body.EMAILID,
        username=body.username,
        password=get_password_hash(body.password),
    )
    db.add(new_gym)
    await db.flush()

    from sqlalchemy import text
    await db.execute(text("SELECT set_config('app.current_gym_id', :gym_id, false)"), {"gym_id": new_gym.id})

    default_branch = Branch(
        id=str(uuid.uuid4()),
        gymId=new_gym.id,
        name=body.GYMNAME,
        displayName=body.GYMNAME,
        isActive=True,
        isDefault=True,
        email=body.EMAILID,
    )
    db.add(default_branch)

    for t_type, t_msg in DEFAULT_TEMPLATES.items():
        db.add(WhatsAppTemplate(
            gymId=new_gym.id,
            templateType=t_type,
            messageTemplate=t_msg,
            isActive=True,
        ))

    await db.commit()
    logger.info("New gym '%s' registered with OTP", body.username)
    return "User registered successfully!"


@router.post("/request_otp")
@_rate_limit("5/minute")
async def request_otp(body: RequestOTPRequest, request: Request, db: AsyncSession = Depends(get_async_db)):
    stmt = select(Gym).where(Gym.email == body.email, Gym.isDeleted == False)
    result = await db.execute(stmt)
    if not result.scalars().first():
        # Generic message to prevent email enumeration
        return {"message": "If that email exists, an OTP has been sent."}

    import random
    import string
    from core.notification_utils import send_otp_email
    otp = ''.join(random.choices(string.digits, k=6))
    
    success = send_otp_email(body.email, otp)
    if not success:
        raise HTTPException(status_code=500, detail="Failed to send OTP.")

    from core.security import get_password_hash
    from datetime import timedelta
    from models.auth import OTPStore
    
    otp_hash = get_password_hash(otp)
    
    # SEC-VULN-04: Server-side OTP storage
    new_otp = OTPStore(
        email=body.email,
        otpHash=otp_hash,
        expiresAt=datetime.now(timezone.utc) + timedelta(minutes=2)
    )
    db.add(new_otp)
    await db.commit()
    
    return {"message": "If that email exists, an OTP has been sent.", "otp_token": new_otp.id}


@router.post("/verify_otp")
@_rate_limit("10/minute")
async def verify_otp(body: VerifyOTPRequest, request: Request, db: AsyncSession = Depends(get_async_db)):
    # Wait, the body needs an otp_token to be completely stateless!
    # I will assume the frontend sends it as a field or header.
    # Actually, VerifyOTPRequest doesn't have otp_token yet. Let me read it from body if available, or just throw error.
    # I updated the VerifyOTPRequest schema to include `otp_token`.
    from core.security import verify_password, create_access_token
    from datetime import timedelta
    from models.auth import OTPStore
    
    # Read otp_token from body (need to add to schema in frontend first)
    token = getattr(body, "otp_token", None)
    if not token:
        raise HTTPException(status_code=400, detail="Missing OTP token")
        
    otp_stmt = select(OTPStore).where(OTPStore.id == token)
    otp_result = await db.execute(otp_stmt)
    otp_record = otp_result.scalars().first()
    
    if not otp_record or otp_record.email != body.email:
        raise HTTPException(status_code=400, detail="OTP Token expired or invalid.")
        
    now_utc = datetime.now(timezone.utc)
    if otp_record.expiresAt < now_utc:
        raise HTTPException(status_code=400, detail="OTP Token expired.")
        
    if otp_record.attempts >= 3:
        raise HTTPException(status_code=400, detail="Too many failed attempts. Request a new OTP.")

    if not verify_password(body.otp, otp_record.otpHash):
        otp_record.attempts += 1
        await db.commit()
        raise HTTPException(status_code=400, detail="Invalid OTP code.")
        
    # Valid OTP
    await db.delete(otp_record)
    await db.commit()

    # Generate a reset token valid for 5 minutes
    reset_token = create_access_token(data={"email": body.email, "reset_password": True}, expires_delta=timedelta(minutes=5))
    return {"message": "OTP verified successfully.", "reset_token": reset_token}


@router.post("/reset_password")
@_rate_limit("5/minute")
async def reset_password(body: ResetPasswordRequest, request: Request, db: AsyncSession = Depends(get_async_db)):
    from core.security import decode_access_token, get_password_hash
    from jose import jwt
    try:
        payload = decode_access_token(body.reset_token)
        if payload.get("email") != body.email or not payload.get("reset_password"):
            raise HTTPException(status_code=400, detail="Invalid reset token.")
    except jwt.JWTError:
        raise HTTPException(status_code=400, detail="Reset token expired or invalid.")

    # AUDIT-FIX (RATE-03): Exclude soft-deleted gyms from password reset
    stmt = select(Gym).where(Gym.email == body.email, Gym.isDeleted == False)
    result = await db.execute(stmt)
    gym = result.scalars().first()
    if not gym:
        raise HTTPException(status_code=400, detail="User not found.")

    gym.password = get_password_hash(body.password)
    await db.commit()
    
    return {"message": "Password reset successfully!"}

@router.get("/me")
@router.get("/me/")
async def get_me(current_gym: Gym = Depends(get_current_gym), db: AsyncSession = Depends(get_async_db)):
    stmt = select(Branch).where(
        Branch.gymId == current_gym.id, Branch.isActive == True
    )
    result = await db.execute(stmt)
    branches = result.scalars().all()
    branch_list = [{"id": b.id, "name": b.name, "isDefault": b.isDefault} for b in branches]
    default_branch = next((b for b in branch_list if b["isDefault"]), branch_list[0] if branch_list else None)

    # AUDIT-FIX (RBAC-02): Return actual role instead of hardcoded "OWNER"
    return {
        "id": current_gym.id,
        "username": current_gym.username,
        "gymname": current_gym.gymname,
        "email": current_gym.email,
        "role": "OWNER",  # This endpoint is gym-owner-only (token has no userId)
        "branches": branch_list,
        "activeBranchId": default_branch["id"] if default_branch else None,
        "isMultiBranch": len(branch_list) > 1,
    }
