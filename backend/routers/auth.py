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

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, status, Response
from sqlalchemy.orm import Session
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import update, delete

from core.database import get_async_db
from core.dependencies import get_current_gym, get_jwt_payload
from core.security import verify_password, verify_password_async, create_access_token, get_password_hash, DUMMY_HASH
from core.csrf import generate_csrf_token
from core.config import settings
from models import Gym, Branch, WhatsAppTemplate, RefreshToken, User
from schemas.auth import LoginRequest, LoginResponse, SignupRequest, RefreshRequest, StaffLoginRequest, RequestOTPRequest, VerifySignupRequest, VerifyOTPRequest, ResetPasswordRequest
from routers.whatsapp_templates import DEFAULT_TEMPLATES

logger = logging.getLogger(__name__)
router = APIRouter()

REFRESH_TOKEN_EXPIRE_HOURS = 6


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
    expires = datetime.now(tz=timezone.utc) + timedelta(hours=REFRESH_TOKEN_EXPIRE_HOURS)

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
    """Revoke ALL active refresh tokens for this gym (optionally scoped to one user).

    Called only by password reset to invalidate every active session after a
    credential change.  Login no longer revokes existing sessions — tokens expire
    naturally after 6 hours, and SEC-12 token-family rotation already detects
    any replay of a stolen token.

    BUG-FIX: SQLAlchemy's update().where().values().where() chains REPLACE the
    WHERE clause on the second call instead of ANDing.  Build the full filter
    list first, then pass them all to a single .where() call.
    """
    from sqlalchemy import and_

    filters = [RefreshToken.gymId == gym_id, RefreshToken.isRevoked == False]
    if user_id:
        filters.append(RefreshToken.userId == user_id)

    await db.execute(
        update(RefreshToken)
        .where(and_(*filters))
        .values(isRevoked=True)
    )


from core.rate_limit import rate_limit


async def _issue_otp(db: AsyncSession, email: str, discard: bool = False, background_tasks: BackgroundTasks = None) -> str:
    """
    Generate, store, and send an OTP for `email`. Returns the lookup token.
    Shared by request_signup_otp and request_otp — callers handle the
    pre-check (email must/must-not exist) before calling this.

    MED-SEC-02: When discard=True, stores tokenType="otp_discarded" so SMTP
    latency is equalised for existing vs new emails, but the token cannot be
    redeemed by any verification endpoint (all filter tokenType == "otp").
    """
    from core.notification_utils import send_otp_email, OTP_EXPIRY_MINUTES
    from models.auth import OTPStore

    otp = str(secrets.randbelow(1000000)).zfill(6)
    
    # BUG-25 FIX: Send OTP async to avoid SMTP latency timing attacks
    if background_tasks:
        background_tasks.add_task(send_otp_email, email, otp)
    else:
        import asyncio
        asyncio.create_task(send_otp_email(email, otp))

    otp_hash = get_password_hash(otp)
    token_type = "otp_discarded" if discard else "otp"

    # SEC-MED-02: Serialize with FOR UPDATE; throttle if a valid OTP was sent
    # within the last 60 s to block flood attacks.
    async with db.begin_nested():
        lock_stmt = (
            select(OTPStore)
            .where(OTPStore.email == email, OTPStore.tokenType == "otp")
            .with_for_update()
        )
        existing = (await db.execute(lock_stmt)).scalars().first()
        if existing and existing.createdAt > datetime.now(timezone.utc) - timedelta(seconds=60):
            return "throttled"

        # HIGH-02: delete prior OTP/discarded rows for this email before inserting a new one
        await db.execute(delete(OTPStore).where(OTPStore.email == email, OTPStore.tokenType.in_(["otp", "otp_discarded"])))
        otp_lookup_raw = secrets.token_urlsafe(32)
        otp_lookup_hash = hashlib.sha256(otp_lookup_raw.encode()).hexdigest()
        db.add(OTPStore(
            email=email,
            otpHash=otp_hash,
            lookupTokenHash=otp_lookup_hash,
            tokenType=token_type,
            expiresAt=datetime.now(timezone.utc) + timedelta(minutes=OTP_EXPIRY_MINUTES),
        ))
    await db.commit()
    return otp_lookup_raw


# ─── Routes ──────────────────────────────────────────────────────────────────

@router.post("/login", response_model=LoginResponse)
@router.post("/login/", response_model=LoginResponse, include_in_schema=False)
async def login_for_access_token(
    body: LoginRequest,
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_async_db),
):
    """
    Authenticate gym owner and return access/refresh tokens via HttpOnly cookies.
    """
    from core.rate_limit import check_login_rate_limit
    check_login_rate_limit(request, body.username)
    
    stmt = select(Gym).where(Gym.username == body.username, Gym.isDeleted == False)
    result = await db.execute(stmt)
    gym = result.scalars().first()

    # SEC-V-05: Always run a bcrypt comparison to equalize response time.
    # If gym not found, verify against DUMMY_HASH (always False) — same cost as real verify.
    stored_hash = gym.password if gym else DUMMY_HASH
    password_ok = await verify_password_async(body.password, stored_hash)

    if not gym or not password_ok:
        # SEC-03: Use generic error — don't reveal whether username exists
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid username or password.",
        )

    from sqlalchemy import text
    # SW-04: Set session variable now that we know the gym
    await db.execute(text("SELECT set_config('app.current_gym_id', :gym_id, true)"), {"gym_id": str(gym.id)})

    # DATA-04: Store gym.id in both 'sub' and 'gymId' for backward compatibility while dropping 'username'
    access_token = create_access_token(data={"sub": str(gym.id), "gymId": str(gym.id), "role": "OWNER"})

    # Issue new refresh token — no revocation of existing sessions.
    # Refresh tokens already expire after 6 h; SEC-12 rotation detects theft.
    raw_refresh = await _create_refresh_token(db, gym.id)
    await db.commit()

    logger.info("Gym '%s' logged in", body.username)
    
    # AUDIT-FIX (P1-4): Set HttpOnly cookie for refresh token
    response.set_cookie(
        key="refresh_token",
        value=raw_refresh,
        httponly=True,
        secure=settings.SECURE_COOKIES,
        samesite="none",
        max_age=6 * 60 * 60
    )
    
    # DATA-05: Move access token to HttpOnly cookie for XSS protection
    response.set_cookie(
        key="access_token",
        value=access_token,
        httponly=True,
        secure=settings.SECURE_COOKIES,
        samesite="none",
        max_age=30 * 60
    )
    
    # SEC-VULN-10: Set CSRF double-submit token cookie (Not HttpOnly)
    csrf_token = generate_csrf_token(access_token)
    response.set_cookie(
        key="csrf_token",
        value=csrf_token,
        httponly=False,  # JavaScript must be able to read this to set the header
        secure=settings.SECURE_COOKIES,
        samesite="none",
        max_age=6 * 60 * 60
    )
    
    # SEC-LOW-01: session_indicator is a neutered JWT used ONLY for frontend session
    # expiry detection (ProtectedRoute checks its `exp` claim). It has no sub/gymId
    # and cannot call any API endpoint. Named "session_indicator" to prevent future
    # devs from mistaking it for the real access token (which is in the HttpOnly cookie).
    session_indicator = create_access_token(data={"ui_only": True})

    return {
        "message": "Login successful!",
        "session_indicator": session_indicator,
        "csrf_token": csrf_token,
        "gym_id": str(gym.id),
    }


@router.get("/gym-by-slug/{slug}")
async def gym_by_slug(slug: str, db: AsyncSession = Depends(get_async_db)):
    """
    Public endpoint — resolves a gym slug to its display name.
    Used by the staff login page to show 'Logging in to: Iron Temple' after the user
    enters their gym slug. No auth required.
    """
    stmt = select(Gym).where(Gym.slug == slug.lower().strip(), Gym.isDeleted == False)
    result = await db.execute(stmt)
    gym = result.scalars().first()
    if not gym:
        raise HTTPException(status_code=404, detail="No gym found with that slug.")
    return {"gymName": gym.gymname, "slug": gym.slug}


@router.get("/check-slug/{slug}")
async def check_slug(slug: str, db: AsyncSession = Depends(get_async_db)):
    """
    Public endpoint — checks if a slug is available for registration.
    Used by the signup form for real-time availability feedback.
    """
    import re
    slug = slug.lower().strip()
    pattern = re.compile(r'^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$')
    if not pattern.match(slug):
        return {"available": False, "reason": "Invalid format"}
    stmt = select(Gym.id).where(Gym.slug == slug)
    result = await db.execute(stmt)
    taken = result.scalars().first() is not None
    return {"available": not taken}


@router.post("/staff-login")
@router.post("/staff-login/", include_in_schema=False)
async def staff_login(
    body: StaffLoginRequest,
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_async_db),
):
    """
    SEC-NEW-01: Authenticate staff member. Returns JWT that includes both gymId AND userId.
    SEC-V-05: Always runs bcrypt comparison regardless of whether gym/user exists.
    """
    from core.rate_limit import check_login_rate_limit
    check_login_rate_limit(request, body.username)
    
    stmt = select(Gym).where(Gym.slug == body.gym_slug, Gym.isDeleted == False)
    result = await db.execute(stmt)
    gym = result.scalars().first()

    if gym:
        from sqlalchemy import text
        await db.execute(text("SELECT set_config('app.current_gym_id', :gym_id, true)"), {"gym_id": str(gym.id)})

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
    password_ok = await verify_password_async(body.password, stored_hash)

    if not gym or not user or not password_ok:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid credentials"
        )

    # Issue access token with userId — this is what makes RBAC work in get_caller_role()
    # DATA-04: Removed 'username' to prevent plaintext PII leaks in base64 payload
    access_token = create_access_token(data={
        "sub": str(gym.id),
        "gymId": str(gym.id),
        "userId": str(user.id),
        "role": "STAFF",
    })

    # Issue new refresh token scoped to this staff user — no revocation of existing sessions.
    # Refresh tokens already expire after 6 h; SEC-12 rotation detects theft.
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
        samesite="none",
        max_age=6 * 60 * 60
    )

    # HIGH-SEC-09: access_token cookie was missing from staff_login — staff could not
    # authenticate subsequent requests without it.
    response.set_cookie(
        key="access_token",
        value=access_token,
        httponly=True,
        secure=settings.SECURE_COOKIES,
        samesite="none",
        max_age=30 * 60
    )

    # SEC-VULN-10: Set CSRF double-submit token cookie (Not HttpOnly)
    csrf_token = generate_csrf_token(access_token)
    response.set_cookie(
        key="csrf_token",
        value=csrf_token,
        httponly=False,
        secure=settings.SECURE_COOKIES,
        samesite="none",
        max_age=6 * 60 * 60
    )

    # SEC-LOW-01: session_indicator is a neutered JWT for frontend session expiry detection only.
    session_indicator = create_access_token(data={"ui_only": True})

    return {
        "message": "Login successful!",
        "session_indicator": session_indicator,
        "role": user_role,
        "csrf_token": csrf_token,
    }


@router.post("/refresh")
@rate_limit("30/minute")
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

    # SEC-LOW-REFRESH: FOR UPDATE prevents the race where the gym is soft-deleted
    # between our check and our commit — PostgreSQL will re-evaluate isDeleted=False
    # against the latest committed state after acquiring the row lock.
    gym_stmt = select(Gym).where(Gym.id == rt.gymId, Gym.isDeleted == False).with_for_update()
    gym_result = await db.execute(gym_stmt)
    gym = gym_result.scalars().first()

    if not gym:
        raise HTTPException(status_code=401, detail="Gym not found or has been deactivated.")

    from sqlalchemy import text
    await db.execute(text("SELECT set_config('app.current_gym_id', :gym_id, true)"), {"gym_id": str(gym.id)})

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
                "sub": str(gym.id),
                "gymId": str(gym.id),
                "userId": str(user.id),
                "role": "STAFF",
            })
            new_refresh_raw = await _create_refresh_token(db, gym.id, user_id=user.id, token_family=rt.tokenFamily)
        else:
            # SEC-MED-05: user row was physically deleted without revoking the refresh token.
            # Silently issuing an OWNER-level token here would be a privilege escalation.
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Account not found. Please log in again.",
            )
    else:
        new_access = create_access_token(data={"sub": str(gym.id), "gymId": str(gym.id), "role": "OWNER"})
        new_refresh_raw = await _create_refresh_token(db, gym.id, token_family=rt.tokenFamily)

    await db.commit()

    # AUDIT-FIX (P1-4): Set HttpOnly cookie for new refresh token
    response.set_cookie(
        key="refresh_token",
        value=new_refresh_raw,
        httponly=True,
        secure=settings.SECURE_COOKIES,
        samesite="none",
        max_age=6 * 60 * 60
    )

    # Update the access_token HttpOnly cookie with the new access token
    response.set_cookie(
        key="access_token",
        value=new_access,
        httponly=True,
        secure=settings.SECURE_COOKIES,
        samesite="none",
        max_age=30 * 60,
    )

    # SEC-VULN-10: Set CSRF double-submit token cookie (Not HttpOnly)
    csrf_token = generate_csrf_token(new_access)
    response.set_cookie(
        key="csrf_token",
        value=csrf_token,
        httponly=False,
        secure=settings.SECURE_COOKIES,
        samesite="none",
        max_age=6 * 60 * 60
    )

    # DATA-05: Neutered UI token
    ui_token = create_access_token(data={"ui_only": True})

    return {
        "access_token": ui_token,
        "token_type": "bearer",
        "csrf_token": csrf_token,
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
    response.delete_cookie("refresh_token", secure=settings.SECURE_COOKIES, httponly=True, samesite="none")
    response.delete_cookie("access_token", secure=settings.SECURE_COOKIES, httponly=True, samesite="none")
    response.delete_cookie("csrf_token", secure=settings.SECURE_COOKIES, httponly=False, samesite="none")
    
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
@rate_limit("5/minute")
async def request_signup_otp(body: RequestOTPRequest, request: Request, background_tasks: BackgroundTasks, db: AsyncSession = Depends(get_async_db)):
    # MED-SEC-02: Always call _issue_otp so SMTP latency equalises response time
    # for existing vs new email addresses (prevents timing oracle enumeration).
    # For existing accounts the OTP is written with tokenType="otp_discarded" —
    # the signup verification rejects that type, so the token never grants access.
    email_result = await db.execute(select(Gym).where(Gym.email == body.email))
    email_exists = email_result.scalars().first() is not None

    otp_token = await _issue_otp(db, body.email, discard=email_exists, background_tasks=background_tasks)
    if email_exists:
        logger.info("Signup OTP requested for existing email (enumeration probe): %s", body.email)
    return {"message": "OTP sent to email.", "otp_token": otp_token}


@router.post("/signup", status_code=status.HTTP_201_CREATED)
@router.post("/signup/", status_code=status.HTTP_201_CREATED, include_in_schema=False)
@rate_limit("5/minute")
async def signup(body: VerifySignupRequest, request: Request, db: AsyncSession = Depends(get_async_db)):
    """ARCH-10: Rate limited to 5 req/min/IP. Upgraded to require OTP via email."""
    # AUDIT-FIX (AUTH-01): Re-enabled OTP verification — was disabled for dev.
    from core.security import verify_password
    from models.auth import OTPStore
    
    # SEC-VULN-04: Verify OTP against server-side store
    # SEC-HIGH-01: tokenType filter prevents reset tokens from being accepted as signup OTPs
    _lookup_hash = hashlib.sha256(str(body.otp_token).encode()).hexdigest()
    otp_stmt = select(OTPStore).where(OTPStore.lookupTokenHash == _lookup_hash, OTPStore.tokenType == "otp")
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

    # SW-2: only email is globally unique — username is a local display name
    email_stmt = select(Gym).where(Gym.email == body.EMAILID)
    email_result = await db.execute(email_stmt)
    if email_result.scalars().first():
        raise HTTPException(status_code=400, detail="Could not complete registration. Please verify your details.")

    # Slug uniqueness check
    slug_stmt = select(Gym).where(Gym.slug == body.slug)
    slug_result = await db.execute(slug_stmt)
    if slug_result.scalars().first():
        raise HTTPException(status_code=409, detail="This gym slug is already taken. Please choose another.")

    new_gym = Gym(
        gymname=body.GYMNAME,
        email=body.EMAILID,
        username=body.username,
        password=get_password_hash(body.password),
        slug=body.slug,
    )
    db.add(new_gym)
    await db.flush()

    from sqlalchemy import text
    await db.execute(text("SELECT set_config('app.current_gym_id', :gym_id, true)"), {"gym_id": str(new_gym.id)})

    default_branch = Branch(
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
@rate_limit("5/minute")
async def request_otp(body: RequestOTPRequest, request: Request, background_tasks: BackgroundTasks, db: AsyncSession = Depends(get_async_db)):
    # MED-SEC-02 / LOW-D-02: Always call _issue_otp so SMTP latency equalises timing
    # for existing vs non-existing emails — prevents enumeration via response-time diff.
    # For non-existent emails the OTP is discarded (tokenType="otp_discarded") and the
    # returned token is unusable. Response message is always generic.
    result = await db.execute(select(Gym).where(Gym.email == body.email, Gym.isDeleted == False))
    email_exists = result.scalars().first() is not None
    otp_token = await _issue_otp(db, body.email, discard=not email_exists, background_tasks=background_tasks)
    return {"message": "If that email exists, an OTP has been sent.", "otp_token": otp_token}


@router.post("/verify_otp")
@rate_limit("10/minute")
async def verify_otp(body: VerifyOTPRequest, request: Request, db: AsyncSession = Depends(get_async_db)):
    # Wait, the body needs an otp_token to be completely stateless!
    # I will assume the frontend sends it as a field or header.
    # Actually, VerifyOTPRequest doesn't have otp_token yet. Let me read it from body if available, or just throw error.
    # I updated the VerifyOTPRequest schema to include `otp_token`.
    from core.security import verify_password
    from datetime import timedelta
    from models.auth import OTPStore
    
    # Read otp_token from body (need to add to schema in frontend first)
    token = getattr(body, "otp_token", None)
    if not token:
        raise HTTPException(status_code=400, detail="Missing OTP token")
        
    _lookup_hash = hashlib.sha256(str(token).encode()).hexdigest()
    otp_stmt = select(OTPStore).where(OTPStore.lookupTokenHash == _lookup_hash, OTPStore.tokenType == "otp")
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
        
    # Valid OTP — delete the used OTP record
    await db.delete(otp_record)

    # SEC-09: Issue a single-use reset token via OTPStore (not JWT) — 2-min window
    # SEC-HIGH-01: tokenType='reset' replaces the brittle __RESET_TOKEN__ sentinel
    reset_lookup_raw = secrets.token_urlsafe(32)
    reset_lookup_hash = hashlib.sha256(reset_lookup_raw.encode()).hexdigest()
    reset_record = OTPStore(
        email=body.email,
        tokenType="reset",
        otpHash=None,
        lookupTokenHash=reset_lookup_hash,
        expiresAt=datetime.now(timezone.utc) + timedelta(minutes=2),
    )
    db.add(reset_record)
    await db.commit()

    # VULN-5: Return random lookup token (not the DB primary key)
    return {"message": "OTP verified successfully.", "reset_token": reset_lookup_raw}


@router.post("/reset_password")
@rate_limit("5/minute")
async def reset_password(body: ResetPasswordRequest, request: Request, db: AsyncSession = Depends(get_async_db)):
    from core.security import get_password_hash
    from models.auth import OTPStore

    # SEC-09: Validate single-use OTPStore reset token (VULN-5: lookup by hash, not PK)
    try:
        reset_lookup_hash = hashlib.sha256(str(body.reset_token).encode()).hexdigest()
    except (ValueError, AttributeError):
        raise HTTPException(status_code=400, detail="Reset token expired or invalid.")

    reset_stmt = select(OTPStore).where(OTPStore.lookupTokenHash == reset_lookup_hash, OTPStore.tokenType == "reset")
    reset_result = await db.execute(reset_stmt)
    reset_record = reset_result.scalars().first()

    if not reset_record or reset_record.email != body.email:
        raise HTTPException(status_code=400, detail="Reset token expired or invalid.")

    if reset_record.expiresAt < datetime.now(timezone.utc):
        await db.delete(reset_record)
        await db.commit()
        raise HTTPException(status_code=400, detail="Reset token expired.")

    # AUDIT-FIX (RATE-03): Exclude soft-deleted gyms from password reset
    stmt = select(Gym).where(Gym.email == body.email, Gym.isDeleted == False)
    result = await db.execute(stmt)
    gym = result.scalars().first()
    if not gym:
        raise HTTPException(status_code=400, detail="User not found.")

    # Consume the reset token + update password atomically so a failed password
    # commit doesn't burn the user's token.
    async with db.begin_nested():
        await db.delete(reset_record)
        await _revoke_all_refresh_tokens(db, gym.id)
        gym.password = get_password_hash(body.password)
    await db.commit()

    return {"message": "Password reset successfully!"}

@router.get("/me")
@router.get("/me/")
async def get_me(
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    payload: dict = Depends(get_jwt_payload),
    db: AsyncSession = Depends(get_async_db),
):
    from models.auth import UserBranchAccess

    # Determine caller role from JWT: staff tokens carry userId, owner tokens do not.
    user_id = payload.get("userId")

    is_owner = user_id is None

    # SEC-LOW-02: Gate full branch topology behind OWNER role.
    # Staff see only their assigned branches — prevents reconnaissance of the
    # gym's full location footprint via a compromised STAFF session.
    if is_owner:
        stmt = select(Branch).where(Branch.gymId == current_gym.id, Branch.isActive == True)
        result = await db.execute(stmt)
        branch_list = [{"id": str(b.id), "name": b.name, "isDefault": b.isDefault}
                       for b in result.scalars().all()]
    else:
        stmt = (
            select(Branch)
            .join(UserBranchAccess, UserBranchAccess.branchId == Branch.id)
            .where(
                UserBranchAccess.userId == user_id,
                Branch.gymId == current_gym.id,
                Branch.isActive == True,
            )
        )
        result = await db.execute(stmt)
        branch_list = [{"id": str(b.id), "name": b.name, "isDefault": b.isDefault}
                       for b in result.scalars().all()]

    default_branch = next((b for b in branch_list if b["isDefault"]), branch_list[0] if branch_list else None)

    access_token = request.cookies.get("access_token")
    csrf_token = generate_csrf_token(access_token) if access_token else None

    email = current_gym.email
    username = current_gym.username
    role = "OWNER"
    fullName = None
    photoUrl = None

    if not is_owner:
        stmt_user = select(User).where(User.id == user_id, User.gymId == current_gym.id)
        user_res = await db.execute(stmt_user)
        user = user_res.scalars().first()
        if user:
            role = user.role or "STAFF"
            username = user.username
            email = user.email or current_gym.email
            fullName = user.fullName
            if user.photoUrl:
                from core.storage import get_signed_url_or_none
                photoUrl = get_signed_url_or_none(user.photoUrl)

    return {
        "id": str(current_gym.id),
        "username": username,
        "gymname": current_gym.gymname,
        "email": email,
        "role": role,
        "fullName": fullName,
        "photoUrl": photoUrl,
        "branches": branch_list,
        "activeBranchId": default_branch["id"] if default_branch else None,
        "isMultiBranch": len(branch_list) > 1 if is_owner else None,
        "csrf_token": csrf_token,
    }
