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
import hmac
import logging
import secrets
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, status, Response
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import update, delete

from core import identity
from core.audit_utils import request_ip_var
from core.auth_tokens import (
    REFRESH_TOKEN_EXPIRE_HOURS,
    SUPERADMIN_REFRESH_TOKEN_EXPIRE_HOURS,
    create_refresh_token as _create_refresh_token,
    replace_lost_successor,
    hash_token as _hash_token,
    revoke_all_refresh_tokens as _revoke_all_refresh_tokens,
    revoke_token_family,
    set_auth_cookies as _set_auth_cookies,
)
from core.database import get_async_db
from core.dependencies import get_current_gym, get_jwt_payload
from core.gym_access import get_gym_access_state
from core.platform_settings import get_setting
from core.security import verify_password, verify_password_async, create_access_token, get_password_hash, DUMMY_HASH
from core.superadmin_auth import (
    SUPERADMIN_SESSION_ACCESS_EXPIRE_MINUTES,
    authenticate_superadmin,
    create_superadmin_token,
    is_superadmin_identifier,
)
from core.csrf import generate_csrf_token
from core.config import settings
from models import Gym, GymSubscription, Branch, PlanTier, WhatsAppTemplate, RefreshToken, SuperAdmin, User
from schemas.auth import LoginRequest, LoginResponse, RefreshRequest, RequestOTPRequest, VerifySignupRequest, VerifyOTPRequest, ResetPasswordRequest
from routers.whatsapp_templates import DEFAULT_TEMPLATES

logger = logging.getLogger(__name__)
router = APIRouter()


# ─── Helpers ─────────────────────────────────────────────────────────────────

def _hash_otp_lookup(raw: str, scope: str = "") -> str:
    """Hash an OTP lookup token; use HMAC when a scope is set."""
    if not scope:
        return hashlib.sha256(raw.encode()).hexdigest()
    return hmac.new(scope.encode(), raw.encode(), hashlib.sha256).hexdigest()


def _require_web_client(client: str | None) -> None:
    """Allow superadmin login only from the website."""
    if client != "web":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Superadmin login works only on the website.",
        )


from core.rate_limit import rate_limit


async def _hash_otp_async(otp: str) -> str:
    """Hash a 6-digit OTP off the event loop with bcrypt."""
    import asyncio
    return await asyncio.to_thread(get_password_hash, otp)


async def _run_dummy_otp_work() -> str:
    """Run the same bcrypt/hash work as _issue_otp without DB or email side-effects."""
    dummy_otp = str(secrets.randbelow(1000000)).zfill(6)
    await _hash_otp_async(dummy_otp)
    raw_token = secrets.token_urlsafe(32)
    hashlib.sha256(raw_token.encode()).hexdigest()
    return raw_token


def _check_and_mark_otp_throttle(
    scope: str,
    identifier: str | None,
    *,
    window_seconds: int = 60,
) -> bool:
    """Return True if `identifier` is within the per-identifier 60s throttle window."""
    if not identifier:
        return False
    import time
    from core import rate_limit as rl_mod

    key = (scope, identifier)
    now = time.time()
    recent = [t for t in rl_mod._login_attempts.get(key, []) if now - t < window_seconds]
    if recent:
        rl_mod._login_attempts[key] = recent
        return True
    rl_mod._login_attempts[key] = [now]
    return False


async def _issue_otp(
    db: AsyncSession,
    email: str,
    background_tasks: BackgroundTasks = None,
    *,
    raise_on_throttle: bool = True,
    token_scope: str = "",
    require_delivery: bool = False,
) -> str | None:
    """
    Create, store, and send an OTP for `email`.

    Return the lookup token. Return None when throttled within 60 seconds and
    `raise_on_throttle` is False. When `require_delivery` is True, await email
    delivery, delete the OTP row on failure, and raise HTTP 503.
    """
    from core.notification_utils import send_otp_email, OTP_EXPIRY_MINUTES
    from models.auth import OTPStore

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
            if raise_on_throttle:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail="A verification code was recently sent. Please wait 60 seconds before requesting a new one.",
                )
            return None

        otp = str(secrets.randbelow(1000000)).zfill(6)
        otp_hash = await _hash_otp_async(otp)

        # HIGH-02: delete prior OTP/discarded rows for this email before inserting a new one
        await db.execute(delete(OTPStore).where(OTPStore.email == email, OTPStore.tokenType.in_(["otp", "otp_discarded"])))
        otp_lookup_raw = secrets.token_urlsafe(32)
        otp_lookup_hash = _hash_otp_lookup(otp_lookup_raw, token_scope)
        db.add(OTPStore(
            email=email,
            otpHash=otp_hash,
            lookupTokenHash=otp_lookup_hash,
            tokenType="otp",
            expiresAt=datetime.now(timezone.utc) + timedelta(minutes=OTP_EXPIRY_MINUTES),
        ))
    await db.commit()

    if require_delivery:
        import asyncio

        try:
            delivered = await asyncio.wait_for(send_otp_email(email, otp), timeout=20)
        except Exception as exc:
            logger.warning("OTP email delivery failed (%s)", type(exc).__name__)
            delivered = False

        if not delivered:
            # Delete the OTP row so the user can retry without the 60 second throttle.
            await db.execute(
                delete(OTPStore).where(OTPStore.lookupTokenHash == otp_lookup_hash)
            )
            await db.commit()
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="The email could not be sent. Your email was not changed. Please try again later.",
            )
        return otp_lookup_raw

    # Dispatch email ONLY AFTER DB transaction has committed successfully
    if background_tasks:
        background_tasks.add_task(send_otp_email, email, otp)
    else:
        import asyncio
        asyncio.create_task(send_otp_email(email, otp))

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
    """Unified login for gym owners, staff, and superadmins."""
    from core.rate_limit import check_login_rate_limit

    norm_identifier = identity.normalize(body.identifier) or ""
    # One limit for all names. A lower limit would show which name is the superadmin.
    check_login_rate_limit(request, norm_identifier)
    resolved = await identity.resolve(db, norm_identifier)

    if resolved is not None:
        gym, user = resolved
        account = user if user is not None else gym
        password_ok = await verify_password_async(body.password, account.password)
        if not password_ok:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid username/email or password.",
            )

        if user is not None:
            role = user.role or "STAFF"
            user_id_str = str(user.id)
            token_data = {
                "sub": str(gym.id),
                "gymId": str(gym.id),
                "userId": user_id_str,
                "role": role,
            }
            raw_refresh = await _create_refresh_token(db, gym.id, user_id=user.id)
        else:
            role = "OWNER"
            user_id_str = None
            token_data = {
                "sub": str(gym.id),
                "gymId": str(gym.id),
                "role": "OWNER",
            }
            raw_refresh = await _create_refresh_token(db, gym.id)

        access_token = create_access_token(data=token_data)
        await db.commit()

        logger.info("Account logged in (gym=%s, role=%s)", gym.id, role)
        csrf_token = _set_auth_cookies(response, access_token, raw_refresh)

        return {
            "message": "Login successful!",
            "access_token": access_token,
            "refresh_token": raw_refresh,
            "csrf_token": csrf_token,
            "gym_id": str(gym.id),
            "role": role,
            "user_id": user_id_str,
        }

    # No gym or staff matched; check superadmin next.
    is_sa_name, preloaded_sa, any_sa_exists = await is_superadmin_identifier(db, norm_identifier)

    ip_addr = request_ip_var.get() or (request.client.host if request.client else "unknown")
    sa = await authenticate_superadmin(
        db,
        norm_identifier,
        body.password,
        preloaded_sa=preloaded_sa,
        any_sa_exists=any_sa_exists,
        on_verified=lambda _sa: _require_web_client(body.client),
        commit=False,
    )
    if sa is None:
        if is_sa_name:
            logger.warning("SUPERADMIN_LOGIN_FAILED ip=%s", ip_addr)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid username/email or password.",
        )

    access_token = create_superadmin_token(
        sa.id,
        expires_minutes=SUPERADMIN_SESSION_ACCESS_EXPIRE_MINUTES,
        password_hash=sa.password,
    )
    raw_refresh = await _create_refresh_token(db, superadmin_id=sa.id)
    await db.commit()

    logger.info("SUPERADMIN_LOGIN_SUCCESS username=%s ip=%s", sa.username, ip_addr)
    csrf_token = _set_auth_cookies(
        response,
        access_token,
        raw_refresh,
        refresh_max_age=SUPERADMIN_REFRESH_TOKEN_EXPIRE_HOURS * 3600,
    )

    return {
        "message": "Login successful!",
        "access_token": access_token,
        "refresh_token": raw_refresh,
        "csrf_token": csrf_token,
        "gym_id": None,
        "role": "SUPERADMIN",
        "user_id": None,
    }


@router.get("/gym-by-slug/{slug}")
async def gym_by_slug(slug: str):
    raise HTTPException(status_code=status.HTTP_410_GONE, detail="Use /api/auth/login")


@router.get("/check-slug/{slug}")
async def check_slug(slug: str):
    raise HTTPException(status_code=status.HTTP_410_GONE, detail="Use /api/auth/login")


@router.post("/staff-login")
@router.post("/staff-login/", include_in_schema=False)
async def staff_login():
    raise HTTPException(status_code=status.HTTP_410_GONE, detail="Use /api/auth/login")


async def _read_token_again(db: AsyncSession, token_hash: str) -> RefreshToken:
    """Read the token again under the lock. A parallel request can have used or deleted it."""
    rt = (
        await db.execute(
            select(RefreshToken)
            .where(RefreshToken.tokenHash == token_hash)
            .execution_options(populate_existing=True)
        )
    ).scalars().first()
    if rt is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Refresh token is invalid or expired.",
        )
    return rt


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

    # Token expired? A used token goes on to the reuse check below.
    if rt.expiresAt < now and not rt.isRevoked:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Refresh token has expired.",
        )

    if rt.superAdminId is not None:
        if rt.gymId is not None or rt.userId is not None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Refresh token is invalid or expired.",
            )
        sa = (
            await db.execute(
                select(SuperAdmin)
                .where(SuperAdmin.id == rt.superAdminId)
                .with_for_update()
            )
        ).scalars().first()
        if not sa:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Superadmin account not found.",
            )

        rt = await _read_token_again(db, token_hash)
        if rt.isRevoked and (
            rt.expiresAt < now or not await replace_lost_successor(db, rt)
        ):
            await revoke_token_family(db, rt)
            await db.commit()
            logger.warning(
                "SEC-12: Refresh token reuse detected (family=%s, superadmin=%s). "
                "All tokens in family revoked — possible theft.",
                rt.tokenFamily, sa.id,
            )
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Token reuse detected. All sessions revoked — please log in again.",
            )

        rt.isRevoked = True
        new_access = create_superadmin_token(
            sa.id,
            expires_minutes=SUPERADMIN_SESSION_ACCESS_EXPIRE_MINUTES,
            password_hash=sa.password,
        )
        new_refresh_raw = await _create_refresh_token(
            db,
            superadmin_id=sa.id,
            token_family=rt.tokenFamily,
        )
        await db.commit()

        csrf_token = _set_auth_cookies(
            response,
            new_access,
            new_refresh_raw,
            refresh_max_age=SUPERADMIN_REFRESH_TOKEN_EXPIRE_HOURS * 3600,
        )
        return {
            "access_token": new_access,
            "refresh_token": new_refresh_raw,
            "token_type": "bearer",
            "csrf_token": csrf_token,
        }

    if rt.gymId is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Refresh token is invalid or expired.",
        )

    # SEC-LOW-REFRESH: FOR UPDATE prevents the race where the gym is soft-deleted
    # between our check and our commit — PostgreSQL will re-evaluate isDeleted=False
    # against the latest committed state after acquiring the row lock.
    gym_stmt = select(Gym).where(Gym.id == rt.gymId, Gym.isDeleted == False).with_for_update()
    gym_result = await db.execute(gym_stmt)
    gym = gym_result.scalars().first()

    rt = await _read_token_again(db, token_hash)
    # SEC-12: A used token means theft, unless its answer was probably lost.
    if rt.isRevoked and (
        gym is None or rt.expiresAt < now or not await replace_lost_successor(db, rt)
    ):
        await revoke_token_family(db, rt)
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

    if not gym:
        raise HTTPException(status_code=401, detail="Gym not found or has been deactivated.")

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
                "role": user.role or "STAFF",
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

    csrf_token = _set_auth_cookies(response, new_access, new_refresh_raw)

    return {
        "access_token": new_access,
        "refresh_token": new_refresh_raw,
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
        await revoke_token_family(db, rt)
        await db.commit()
    return {"message": "Logged out successfully"}


async def _otp_matches_identifier(db: AsyncSession, stored_email: str, raw_identifier: str) -> bool:
    """Return True if raw_identifier matches stored_email directly or via its resolved account email."""
    norm = identity.normalize(raw_identifier)
    if not norm:
        return False
    if stored_email == norm:
        return True
    resolved = await identity.resolve(db, norm)
    if not resolved:
        return False
    gym, user = resolved
    account_email = identity.normalize(user.email if user else gym.email)
    return account_email is not None and stored_email == account_email


@router.post("/request_signup_otp")
@rate_limit("5/minute")
async def request_signup_otp(body: RequestOTPRequest, request: Request, background_tasks: BackgroundTasks, db: AsyncSession = Depends(get_async_db)):
    # MED-SEC-02: Equalise bcrypt timing and per-identifier throttling without
    # mutating OTPStore or sending emails when the email already exists.
    norm_email = identity.normalize(body.identifier)
    if not norm_email:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Email is required.")

    if _check_and_mark_otp_throttle("signup_otp_req", norm_email):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="A verification code was recently sent. Please wait 60 seconds before requesting a new one.",
        )

    email_exists = await identity.exists(db, norm_email)
    if email_exists:
        logger.info("Signup OTP requested for existing email (enumeration probe): %s", norm_email)
        otp_token = await _run_dummy_otp_work()
        return {"message": "OTP sent to email.", "otp_token": otp_token}

    otp_token = await _issue_otp(db, norm_email, background_tasks=background_tasks)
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

    if not verify_password(body.otp.strip(), otp_record.otpHash):
        otp_record.attempts += 1
        await db.commit()
        raise HTTPException(status_code=400, detail="Invalid OTP code.")
        
    # Valid OTP, clean up
    await db.delete(otp_record)
    await db.commit()

    new_gym = Gym(
        gymname=body.GYMNAME,
        email=body.EMAILID,
        username=body.username,
        password=get_password_hash(body.password),
    )
    try:
        db.add(new_gym)
        await db.flush()
    except IntegrityError as exc:
        await db.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Email already taken") from exc

    await identity.claim(db, body.username, "username", new_gym.id)
    await identity.claim(db, body.EMAILID, "email", new_gym.id)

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

    lowest_tier = (
        await db.execute(
            select(PlanTier)
            .where(PlanTier.isActive == True)
            .order_by(PlanTier.sortOrder.asc(), PlanTier.createdAt.asc())
            .limit(1)
        )
    ).scalars().first()
    trial_days_val = await get_setting(db, "trial_days")
    trial_days = int(trial_days_val) if trial_days_val is not None else 7
    trial_ends_at = datetime.now(timezone.utc) + timedelta(days=trial_days)

    if lowest_tier is not None:
        trial_sub = GymSubscription(
            gymId=new_gym.id,
            plan=lowest_tier.code,
            planTierId=lowest_tier.id,
            status="trial",
            maxBranches=lowest_tier.maxBranches,
            maxMembers=lowest_tier.maxMembers,
            maxStaff=lowest_tier.maxStaff,
            trialEndsAt=trial_ends_at,
        )
    else:
        trial_sub = GymSubscription(
            gymId=new_gym.id,
            plan="basic",
            planTierId=None,
            status="trial",
            trialEndsAt=trial_ends_at,
        )
    db.add(trial_sub)

    await db.commit()
    logger.info("New gym '%s' registered with OTP", body.username)
    return "User registered successfully!"


@router.post("/request_otp")
@rate_limit("5/minute")
async def request_otp(body: RequestOTPRequest, request: Request, background_tasks: BackgroundTasks, db: AsyncSession = Depends(get_async_db)):
    # MED-SEC-02 / LOW-D-02: Always return the same generic 200 response,
    # equalize bcrypt timing, and apply the 60s throttle equally per normalized
    # identifier without deleting/overwriting pending OTP rows for unknown identifiers.
    norm_identifier = identity.normalize(body.identifier)
    if _check_and_mark_otp_throttle("otp_req", norm_identifier):
        otp_token = await _run_dummy_otp_work()
        return {"message": "If that email exists, an OTP has been sent.", "otp_token": otp_token}

    resolved = await identity.resolve(db, norm_identifier)
    if resolved is None:
        otp_token = await _run_dummy_otp_work()
        return {"message": "If that email exists, an OTP has been sent.", "otp_token": otp_token}

    gym, user = resolved
    account_email = identity.normalize(user.email if user is not None else gym.email)
    if not account_email:
        # Staff user without a configured email: return the same generic 200 without sending.
        otp_token = await _run_dummy_otp_work()
        return {"message": "If that email exists, an OTP has been sent.", "otp_token": otp_token}

    otp_token = await _issue_otp(
        db,
        account_email,
        background_tasks=background_tasks,
        raise_on_throttle=False,
    )
    if otp_token is None:
        otp_token = await _run_dummy_otp_work()
    return {"message": "If that email exists, an OTP has been sent.", "otp_token": otp_token}


@router.post("/verify_otp")
@rate_limit("10/minute")
async def verify_otp(body: VerifyOTPRequest, request: Request, db: AsyncSession = Depends(get_async_db)):
    from core.security import verify_password
    from models.auth import OTPStore

    token = getattr(body, "otp_token", None)
    if not token:
        raise HTTPException(status_code=400, detail="Missing OTP token")

    _lookup_hash = hashlib.sha256(str(token).encode()).hexdigest()
    otp_stmt = select(OTPStore).where(OTPStore.lookupTokenHash == _lookup_hash, OTPStore.tokenType == "otp")
    otp_result = await db.execute(otp_stmt)
    otp_record = otp_result.scalars().first()

    if not otp_record or not await _otp_matches_identifier(db, otp_record.email, body.email):
        raise HTTPException(status_code=400, detail="OTP Token expired or invalid.")

    now_utc = datetime.now(timezone.utc)
    if otp_record.expiresAt < now_utc:
        raise HTTPException(status_code=400, detail="OTP Token expired.")

    if otp_record.attempts >= 3:
        raise HTTPException(status_code=400, detail="Too many failed attempts. Request a new OTP.")

    if not verify_password(body.otp.strip(), otp_record.otpHash):
        otp_record.attempts += 1
        await db.commit()
        raise HTTPException(status_code=400, detail="Invalid OTP code.")

    # Valid OTP — delete the used OTP record
    target_email = otp_record.email
    await db.delete(otp_record)

    # SEC-09: Issue a single-use reset token via OTPStore (not JWT) — 2-min window
    # SEC-HIGH-01: tokenType='reset' replaces the brittle __RESET_TOKEN__ sentinel
    reset_lookup_raw = secrets.token_urlsafe(32)
    reset_lookup_hash = hashlib.sha256(reset_lookup_raw.encode()).hexdigest()
    reset_record = OTPStore(
        email=target_email,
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

    if not reset_record:
        raise HTTPException(status_code=400, detail="Reset token expired or invalid.")

    if reset_record.expiresAt < datetime.now(timezone.utc):
        await db.delete(reset_record)
        await db.commit()
        raise HTTPException(status_code=400, detail="Reset token expired.")

    norm_identifier = identity.normalize(body.identifier)
    resolved = await identity.resolve(db, norm_identifier)
    if not resolved:
        if reset_record.email != norm_identifier:
            raise HTTPException(status_code=400, detail="Reset token expired or invalid.")
        raise HTTPException(status_code=400, detail="User not found.")

    gym, user = resolved
    account_email = identity.normalize(user.email if user is not None else gym.email)
    if reset_record.email != norm_identifier and reset_record.email != account_email:
        raise HTTPException(status_code=400, detail="Reset token expired or invalid.")

    # Consume the reset token + update password atomically so a failed password
    # commit doesn't burn the user's token.
    async with db.begin_nested():
        await db.delete(reset_record)
        if user is not None:
            await _revoke_all_refresh_tokens(db, gym.id, user_id=user.id)
            user.password = get_password_hash(body.password)
        else:
            await _revoke_all_refresh_tokens(db, gym.id, user_id=None)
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

    user = None
    if not is_owner:
        try:
            parsed_user_id = uuid.UUID(str(user_id))
        except (ValueError, TypeError):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Could not validate credentials",
                headers={"WWW-Authenticate": "Bearer"},
            )
        stmt_user = select(User).where(
            User.id == parsed_user_id,
            User.gymId == current_gym.id,
            User.isActive == True,
        )
        user_res = await db.execute(stmt_user)
        user = user_res.scalars().first()
        if not user:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Could not validate credentials",
                headers={"WWW-Authenticate": "Bearer"},
            )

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
                UserBranchAccess.userId == user.id,
                UserBranchAccess.gymId == current_gym.id,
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

    if is_owner:
        email = current_gym.email
        username = current_gym.username
        role = "OWNER"
        fullName = None
        photoUrl = None
    else:
        role = user.role or "STAFF"
        username = user.username
        email = user.email or current_gym.email
        fullName = user.fullName
        photoUrl = None
        if user.photoUrl:
            from core.storage import get_signed_url_or_none
            photoUrl = get_signed_url_or_none(user.photoUrl)

    return {
        "id": str(current_gym.id),
        "username": username,
        "gymname": current_gym.gymname,
        "email": email,
        # The email of this account only. "email" can be the gym email for a staff user.
        "loginEmail": current_gym.email if is_owner else user.email,
        "role": role,
        "fullName": fullName,
        "photoUrl": photoUrl,
        "branches": branch_list,
        "activeBranchId": default_branch["id"] if default_branch else None,
        "isMultiBranch": len(branch_list) > 1 if is_owner else None,
        "csrf_token": csrf_token,
    }


@router.get("/access-state")
@router.get("/access-state/", include_in_schema=False)
async def get_access_state(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
):
    """Return read-only/trial/plan/maintenance access state for the authenticated gym."""
    return await get_gym_access_state(db, current_gym.id)
