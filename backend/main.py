"""
main.py  (v2 — clean slate)
============================
Architecture decisions:
  - APScheduler REMOVED — dashboard updates delivered via SSE (GET /api/dashboard/stream).
    Pushes fresh stats every 60s only for gyms actively on the dashboard.
  - Payment reconciliation is on-demand: POST /api/dashboard/reconcile-payments.
  - Redis REMOVED — in-process GymSettings cache is sufficient (core/cache.py).
  - CORS wildcard '*' blocked — set ALLOWED_ORIGINS in .env.
  - redirect_slashes=False kept (all routers register both '' and '/' variants).
  - SEC-09: CORS startup validation — refuse to start if '*' + allow_credentials.
  - ARCH-10: slowapi rate limiting middleware added.
  - SEC-13: Structured logging throughout (no print() calls).

Environment variables required:
    DATABASE_URL              — PostgreSQL connection string
    JWT_SECRET_KEY            — secret for JWT signing
    ENCRYPTION_KEY            — 64 hex chars (32 bytes) for Aadhaar Fernet encryption
    STORAGE_BACKEND           — supabase | r2 | s3
    STORAGE_ENDPOINT_URL      — storage endpoint
    STORAGE_ACCESS_KEY        — storage access key
    STORAGE_SECRET_KEY        — storage secret key
    STORAGE_BUCKET            — bucket name (default: eztrack)
    STORAGE_REGION            — region (default: ap-south-1)
    STORAGE_SIGNED_URL_EXPIRY — signed URL TTL in seconds (default: 3600)
    ALLOWED_ORIGINS           — comma-separated allowed CORS origins
                                e.g. "https://app.yourdomain.com,http://localhost:3000"
"""

import os
import logging
from contextlib import asynccontextmanager

import asyncio
from fastapi import FastAPI, Request, Response, Depends
from core.dependencies import require_owner, get_current_gym
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.middleware.gzip import GZipMiddleware
from starlette.middleware.base import BaseHTTPMiddleware

from routers import (
    auth, members, staff, proteins, invoices, dashboard,
    settings, expenses, contacts, automation, audit,
    terms, branch_details, whatsapp_templates, analytics,
)
from core.database import Base, async_engine, AsyncSessionLocal

logger = logging.getLogger(__name__)



async def _audit_watchdog(audit_task_ref: list):
    """MED-01: Dead-man switch for the audit worker.
    Checks every 60s whether the worker task is still alive. If it has exited
    and the AuditQueue table has unprocessed rows, restarts the worker and logs
    a WARNING so the ops team is alerted.
    """
    from core.database import AsyncSessionLocal
    from core.audit_utils import audit_worker
    while True:
        await asyncio.sleep(60)
        task = audit_task_ref[0]
        if task is None or task.done():
            try:
                from models import AuditQueue
                from sqlalchemy.future import select as sa_select
                async with AsyncSessionLocal() as db:
                    result = await db.execute(sa_select(AuditQueue).limit(1))
                    pending = result.scalars().first()
                if pending:
                    logger.warning(
                        "MED-01: audit_worker exited with unprocessed AuditQueue rows — restarting."
                    )
                    new_task = asyncio.create_task(audit_worker())
                    audit_task_ref[0] = new_task
                else:
                    logger.info("audit_worker exited cleanly (queue empty); watchdog idle.")
            except Exception as exc:
                logger.error("audit_watchdog check failed: %s", exc)


async def _periodic_token_cleanup():
    """HIGH-13: Nightly cleanup of expired RefreshToken and OTPStore rows.

    The audit found that cleanup_expired_tokens was never scheduled in lifespan,
    causing these tables to grow unboundedly and widening the brute-force window
    as token lookup scans slow down proportionally to table size.

    pg_cron in init_cron.sql covers managed-Postgres deployments; this task covers
    self-hosted / Railway / Render deployments where pg_cron may not be available.
    Running both is safe — DELETE WHERE expiresAt < now() is idempotent.
    """
    from core.database import AsyncSessionLocal
    from sqlalchemy import text
    while True:
        try:
            await asyncio.sleep(24 * 3600)  # run once per day
        except asyncio.CancelledError:
            break
        try:
            async with AsyncSessionLocal() as db:
                result_rt = await db.execute(
                    text('DELETE FROM "RefreshToken" WHERE "expiresAt" < NOW()')
                )
                result_otp = await db.execute(
                    text('DELETE FROM "OTPStore" WHERE "expiresAt" < NOW() - INTERVAL \'1 day\'')
                )
                await db.commit()
            logger.info(
                "HIGH-13: Token cleanup: deleted %d expired RefreshToken rows, %d OTPStore rows",
                result_rt.rowcount, result_otp.rowcount,
            )
        except asyncio.CancelledError:
            break
        except Exception as exc:
            logger.error("HIGH-13: Periodic token cleanup failed (non-fatal): %s", exc)


async def _periodic_member_status_refresh():
    """HIGH-04: Nightly refresh of Member.status_computed for all gyms.

    status_computed is written on write-paths (admission/renewal) but never refreshed
    by time. A member whose NextDuedate passes silently remains 'Active' in every
    dashboard count / analytics query / expiry alert until the next CRUD write.

    Strategy: one bulk UPDATE per night using Postgres date arithmetic — no Python
    date math, no per-member round-trips, no RLS context required (background
    superuser connection, not per-tenant).
    """
    from core.database import AsyncSessionLocal
    from sqlalchemy import text
    while True:
        try:
            await asyncio.sleep(24 * 3600)  # run once per day
        except asyncio.CancelledError:
            break
        try:
            async with AsyncSessionLocal() as db:
                result = await db.execute(text("""
                    UPDATE "Member"
                    SET "status_computed" = CASE
                        WHEN "NextDuedate" < CURRENT_DATE THEN 'Expired'
                        ELSE 'Active'
                    END
                    WHERE "NextDuedate" IS NOT NULL
                      AND "isDeleted" = FALSE
                      AND "status_computed" IS DISTINCT FROM CASE
                          WHEN "NextDuedate" < CURRENT_DATE THEN 'Expired'
                          ELSE 'Active'
                      END
                """))
                await db.commit()
            logger.info(
                "HIGH-04: Member.status_computed refreshed — %d rows updated",
                result.rowcount,
            )
        except asyncio.CancelledError:
            break
        except Exception as exc:
            logger.error("HIGH-04: Periodic member status refresh failed (non-fatal): %s", exc)


# ─── Lifespan ─────────────────────────────────────────────────────────────────



@asynccontextmanager
async def lifespan(app: FastAPI):
    """Startup: verify DB tables. No background jobs — SSE handles live data."""
    env_name = os.getenv("VERCEL_ENV", "development").lower()
    
    from core.audit_utils import audit_worker, ensure_audit_partitions
    from core.cache import gym_settings_cache_listener
    from core.subscription import _invalidate_plan_limit_local
    from core.config import settings as app_settings

    # WA-03: Plan-limit cache invalidator is now directly imported by the
    # pg_notify listener in cache.py, removing the need for registration globals.
    
    # SEC-04: Refuse to start any non-development deployment without rate limiting.
    # Previously only checked env_name == "production" — staging was silently unprotected.
    from core.rate_limit import limiter as _limiter
    if _limiter is None and env_name != "development":
        raise RuntimeError(
            "SEC-04: slowapi not installed — refusing to start without rate limiting outside development. "
            "Run: pip install slowapi"
        )

    if not app_settings.is_vercel:
        audit_task = asyncio.create_task(audit_worker())
        # MED-01: mutable ref so the watchdog can swap in a restarted task
        _audit_task_ref = [audit_task]
        cache_listener_task = asyncio.create_task(gym_settings_cache_listener())
        watchdog_task = asyncio.create_task(_audit_watchdog(_audit_task_ref))
        # HIGH-13: nightly cleanup of expired RefreshToken + OTPStore rows
        token_cleanup_task = asyncio.create_task(_periodic_token_cleanup())
        # HIGH-04: nightly refresh of Member.status_computed (time-decaying field)
        member_status_refresh_task = asyncio.create_task(_periodic_member_status_refresh())
    else:
        logger.warning(
            "ARCH-WARN: Running on Vercel — pg_notify LISTEN/NOTIFY is disabled. "
            "Cache invalidations (settings, expenses, dashboard, analytics, plan-limits) "
            "rely on TTL expiry only (60 s) instead of immediate broadcast. "
            "For full cache consistency, deploy to a long-running host "
            "(Railway, Render, Fly.io, etc.) where background workers can run."
        )
        audit_task = None
        _audit_task_ref = [None]
        cache_listener_task = None
        watchdog_task = None
        token_cleanup_task = None
        member_status_refresh_task = None
    
    # BN-BULK-FIX: Orphan-claim stale running jobs from a previous crashed worker.
    # Any BackgroundJob stuck in 'running' with updatedAt > 5 min ago is unreachable
    # (the asyncio.Task that owned it is dead). Mark them 'failed' so the frontend
    # doesn't show a permanently stuck progress bar.
    try:
        from models.jobs import BackgroundJob
        from sqlalchemy import update as sa_update, delete as sa_delete
        from datetime import datetime, timedelta, timezone
        stale_cutoff = datetime.now(timezone.utc) - timedelta(minutes=5)
        reap_cutoff  = datetime.now(timezone.utc) - timedelta(days=30)
        async with AsyncSessionLocal() as _db:
            result = await _db.execute(
                sa_update(BackgroundJob)
                .where(BackgroundJob.status == "running", BackgroundJob.updatedAt < stale_cutoff)
                .values(
                    status="failed",
                    error="Worker restart — job interrupted. Re-submit to retry.",
                    completedAt=datetime.now(timezone.utc),  # noqa: F821 — datetime imported above
                )
                .returning(BackgroundJob.id)
            )
            orphaned = result.scalars().all()
            # MED-34: Delete rows older than 30 days so the table doesn't grow unboundedly.
            reap_result = await _db.execute(
                sa_delete(BackgroundJob).where(BackgroundJob.updatedAt < reap_cutoff)
            )
            await _db.commit()
        if orphaned:
            logger.warning(
                "BN-BULK: Marked %d orphaned running job(s) as failed: %s",
                len(orphaned), [str(j) for j in orphaned]
            )
        if reap_result.rowcount:
            logger.info("MED-34: Reaped %d BackgroundJob rows older than 30 days", reap_result.rowcount)
    except Exception as exc:
        logger.error("BN-BULK: Orphan-claim startup check failed (non-fatal): %s", exc)

    # SW-02: Ensure AuditLog partitions exist for current/next month
    try:
        await ensure_audit_partitions()
    except Exception as e:
        # MED-42: Degrade instead of fail-fast — a transient DB hiccup during deploy
        # should not prevent the API from starting. The nightly pg_cron job in
        # init_cron.sql will create any missing partitions before the month rolls over.
        logger.warning(
            "SW-02: ensure_audit_partitions failed (non-fatal): %s. "
            "Partition creation will be retried by pg_cron. "
            "AuditLog inserts may fail if the current-month partition is missing.",
            e
        )
    
    if env_name != "production":
        async with async_engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        logger.info("Database tables verified / created (DEV mode).")
    else:
        logger.info("Production mode: skipping Base.metadata.create_all. Using Alembic.")

    # SEC-08: Ensure seed data is NEVER enabled in production
    allow_seed = os.getenv("ALLOW_SEED_DATA", "false").lower() == "true"
    if allow_seed:
        db_url = os.getenv("DATABASE_URL", "")
        is_prod_env = env_name == "production" or ("localhost" not in db_url and "127.0.0.1" not in db_url and "sqlite" not in db_url)
        if is_prod_env:
            raise RuntimeError("CRITICAL SEC-08: ALLOW_SEED_DATA is True in a production environment. Failing fast to prevent data corruption.")
        logger.warning("🚨 SEC-08: SEED DATA ENDPOINT ENABLED. DO NOT USE IN PRODUCTION.")

    yield
    # Cleanup background tasks
    if _audit_task_ref[0]:
        _audit_task_ref[0].cancel()
    if watchdog_task:
        watchdog_task.cancel()
    if cache_listener_task:
        cache_listener_task.cancel()
    if token_cleanup_task:
        token_cleanup_task.cancel()
    if member_status_refresh_task:
        member_status_refresh_task.cancel()


# ─── App ─────────────────────────────────────────────────────────────────────

app = FastAPI(
    title="EZTRACK Gym Management API",
    version="2.0.0",
    redirect_slashes=False,
    lifespan=lifespan,
)


# ─── Rate Limiting (ARCH-10) ──────────────────────────────────────────────────

try:
    from slowapi import _rate_limit_exceeded_handler
    from slowapi.errors import RateLimitExceeded
    from slowapi.middleware import SlowAPIMiddleware
    from core.rate_limit import limiter

    if limiter:
        app.state.limiter = limiter
        app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)
        app.add_middleware(SlowAPIMiddleware)
        logger.info("slowapi rate limiting enabled with gymId keying.")
    else:
        logger.warning("slowapi not installed — rate limiting DISABLED. Run: pip install slowapi")
except ImportError:
    limiter = None
    logger.warning("slowapi not installed — rate limiting DISABLED. Run: pip install slowapi")


# PaginationHeaderMiddleware removed (audit issue 5 / LOW).
# All list endpoints accept ?page=N&page_size=N query params directly.
# Frontend callers have been updated to use query params instead of X-Page headers.


# ─── CORS (SEC-09) ───────────────────────────────────────────────────────────

_raw_origins = os.getenv("ALLOWED_ORIGINS", "http://localhost:3000,http://localhost:3001")
origins = [o.strip() for o in _raw_origins.split(",") if o.strip()]

if "*" in origins:
    raise RuntimeError(
        "SEC-09: ALLOWED_ORIGINS='*' is incompatible with allow_credentials=True. "
        "Set explicit origins, e.g. ALLOWED_ORIGINS=https://app.yourgym.com"
    )

# SEC-NEW-10: Warn if any HTTP (non-TLS) origins are in production
_env = os.getenv("VERCEL_ENV", "development").lower()
if _env == "production":
    _http_origins = [o for o in origins if o.startswith("http://")]
    if _http_origins:
        logger.warning(
            "SEC-NEW-10: HTTP origins detected in production ALLOWED_ORIGINS: %s. "
            "All traffic should use HTTPS to protect JWT tokens and Aadhaar data.",
            _http_origins,
        )

app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    # X-CSRF-Token: double-submit CSRF protection
    # X-Request-ID: request tracing middleware
    # LOW-44: X-Database-Name removed — it was a legacy header that leaked gymId.
    # Backend ignores it (DATA-06). Frontend no longer sends it (api.js DATA-06 fix).
    allow_headers=["Content-Type", "X-CSRF-Token", "X-Request-ID"],
)

# ─── GZip Compression (P0-6 / PB-08) ─────────────────────────────────────────
# Compress responses > 1KB. Reduces bandwidth ~60-80% for JSON lists.
# minimum_size=1000 skips compression for tiny responses (health checks, etc.)
app.add_middleware(GZipMiddleware, minimum_size=1000)


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    """
    SEC-V-07: Ensure minimal security headers to protect against clickjacking, MIME-sniffing and caching sensitive API responses.
    """
    async def dispatch(self, request, call_next):
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        # X-Frame-Options is superseded by frame-ancestors in CSP below
        
        # HIGH-AUDIT: Split cache policy for API JSON vs Image proxies
        path = request.url.path
        if path.endswith("/image") or path.endswith("/receipt") or path.endswith("/logo"):
            response.headers["Cache-Control"] = "private, max-age=300"
        else:
            response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
            
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; "
            "script-src 'self'; "
            "connect-src 'self'; "
            "img-src 'self' data: blob: https://*.supabase.co https://*.r2.dev; "
            "frame-ancestors 'none';"
        )
        response.headers["Permissions-Policy"] = (
            "camera=(), microphone=(), geolocation=(), usb=(), payment=()"
        )
        
        # SEC-NEW-10: Add Strict-Transport-Security header to all responses.
        # Merged from HSTSMiddleware to save a coroutine hop.
        response.headers["Strict-Transport-Security"] = "max-age=63072000; includeSubDomains; preload"
        
        return response

app.add_middleware(SecurityHeadersMiddleware)

# ─── CSRF Protection (SEC-VULN-10) ────────────────────────────────────────────
from core.csrf import CSRFMiddleware
app.add_middleware(CSRFMiddleware)


# ─── Request Body Size Limit (P0-7 / SEC-V-04) ───────────────────────────────
# Reject requests with Content-Length > 10MB BEFORE reading the body.
# Prevents OOM attacks via oversized uploads (the storage.py check runs AFTER
# the entire file is read into memory — this guard fires before that).
MAX_REQUEST_BODY_SIZE = 10 * 1024 * 1024  # 10 MB

class ContentSizeLimitMiddleware(BaseHTTPMiddleware):
    """
    P0-7 / SEC-V-04: Reject any request body exceeding MAX_REQUEST_BODY_SIZE (10 MB).
    Handles both Content-Length and chunked Transfer-Encoding by streaming byte-count.
    SSE GET streams are excluded (no request body).
    """
    async def dispatch(self, request: Request, call_next):
        # Cheap pre-flight: reject obvious over-limit before reading any bytes.
        # A lying client can spoof Content-Length — the streaming counter below
        # is the actual enforcement gate (audit issue #5: Content-Length trusted).
        content_length = request.headers.get("content-length")
        if content_length:
            try:
                size = int(content_length)
            except ValueError:
                size = 0
            if size > MAX_REQUEST_BODY_SIZE:
                return JSONResponse(
                    status_code=413,
                    content={"detail": "Request body too large. Maximum allowed size is 10 MB."},
                )

        # MED-AUDIT: Do not buffer the entire request into memory (request._body).
        # Instead, wrap the ASGI receive callable to count bytes as they stream.
        if request.method in ("POST", "PUT", "PATCH"):
            receive = request.receive
            total_bytes = 0

            async def wrapped_receive():
                nonlocal total_bytes
                message = await receive()
                if message["type"] == "http.request":
                    total_bytes += len(message.get("body", b""))
                    if total_bytes > MAX_REQUEST_BODY_SIZE:
                        # Cannot return JSONResponse from here, must raise and catch
                        raise RuntimeError("Request body too large")
                return message

            request._receive = wrapped_receive

        try:
            return await call_next(request)
        except RuntimeError as e:
            if str(e) == "Request body too large":
                return JSONResponse(
                    status_code=413,
                    content={"detail": "Request body too large. Maximum allowed size is 10 MB."},
                )
            raise

app.add_middleware(ContentSizeLimitMiddleware)


# ─── Request IP Middleware (SEC-NEW-08) ───────────────────────────────────────

# SEC-NEW-08: Only trust proxy headers from known proxies (e.g. Vercel, Cloudflare).
# Without this, any client can spoof X-Forwarded-For to corrupt audit logs.
_trusted_proxies_raw = os.getenv("TRUSTED_PROXY_IPS", "")
TRUSTED_PROXY_IPS = {ip.strip() for ip in _trusted_proxies_raw.split(",") if ip.strip()}

_is_vercel = os.getenv("VERCEL") == "1" or os.getenv("VERCEL_ENV") is not None
_is_dev = os.getenv("VERCEL_ENV", "development").lower() == "development"

# SEC-HIGH: In production without Vercel edge (where x-vercel-forwarded-for is
# authoritative), TRUSTED_PROXY_IPS must be set or client IPs cannot be
# determined. Refuse to start rather than silently record wrong audit IPs.
if not TRUSTED_PROXY_IPS and not _is_vercel and not _is_dev:
    raise RuntimeError(
        "SEC-10: TRUSTED_PROXY_IPS is not set and this is not a Vercel deployment. "
        "Audit logs would record proxy IPs instead of real client IPs. "
        "Set TRUSTED_PROXY_IPS=<proxy-ip1>,<proxy-ip2> in your environment."
    )

class RequestIPMiddleware(BaseHTTPMiddleware):
    """
    SEC-NEW-08 / SEC-MED-03: Capture originating IP address for audit logs.
    On Vercel, uses x-vercel-forwarded-for (set by the Vercel edge and not
    spoofable by clients) as the authoritative client IP, falling back to
    x-forwarded-for/x-real-ip only when the direct connection is a trusted proxy.
    """
    async def dispatch(self, request: Request, call_next):
        from core.audit_utils import request_ip_var
        direct_ip = request.client.host if request.client else None

        # SEC-MED-03: On Vercel, x-vercel-forwarded-for is injected by the edge
        # network and cannot be spoofed by clients — use it unconditionally.
        vercel_ip = request.headers.get("x-vercel-forwarded-for")
        if vercel_ip:
            client_host = vercel_ip.split(",")[0].strip()
        elif direct_ip in TRUSTED_PROXY_IPS:
            forwarded_for = request.headers.get("x-forwarded-for")
            real_ip = request.headers.get("x-real-ip")
            if forwarded_for:
                ips = [ip.strip() for ip in forwarded_for.split(",")]
                # MED-31: Traverse right-to-left. The last IP in the list is the one
                # that connected to the trusted proxy. If *that* IP is also a trusted
                # proxy, we continue leftwards. The first untrusted IP we hit is the
                # true client IP. Taking [0] blindly allows clients to spoof by sending
                # their own X-Forwarded-For header to the outermost proxy.
                client_host = ips[-1]
                for ip in reversed(ips):
                    client_host = ip
                    if ip not in TRUSTED_PROXY_IPS:
                        break
            elif real_ip:
                client_host = real_ip
            else:
                client_host = direct_ip
        else:
            client_host = direct_ip

        token = request_ip_var.set(client_host)
        try:
            response = await call_next(request)
            return response
        finally:
            request_ip_var.reset(token)

app.add_middleware(RequestIPMiddleware)


# ─── Request ID Middleware (P3-22) ────────────────────────────────────────────

import uuid

class RequestIDMiddleware(BaseHTTPMiddleware):
    """
    P3-22: Ensure trace correlation by returning X-Request-ID
    """
    async def dispatch(self, request: Request, call_next):
        req_id = request.headers.get("X-Request-ID", str(uuid.uuid4()))
        response = await call_next(request)
        response.headers["X-Request-ID"] = req_id
        return response

app.add_middleware(RequestIDMiddleware)


# ─── Global Request Timeout (SW-05) ───────────────────────────────────────────

class RequestTimeoutMiddleware(BaseHTTPMiddleware):
    """
    SW-05: Enforce a 60s hard timeout on every request.
    Prevents rogue background operations or slow DB queries (that bypass the 30s limit)
    from exhausting the worker pool.
    
    The dashboard SSE stream is EXEMPT as it is meant to stay open for hours.
    """
    async def dispatch(self, request: Request, call_next):
        import asyncio
        if "/dashboard/stream" in request.url.path:
            return await call_next(request)
            
        try:
            return await asyncio.wait_for(call_next(request), timeout=60.0)
        except asyncio.TimeoutError:
            from fastapi.responses import JSONResponse
            logger.error("Request %s timed out after 60s", request.url.path)
            return JSONResponse(
                status_code=504,
                content={"detail": "Request timed out after 60s. Please retry or contact support if the issue persists."},
            )

app.add_middleware(RequestTimeoutMiddleware)


# ─── Global 500 Handler (CORS-safe) ─────────────────────────────────────────
# When an unhandled exception escapes a route, Starlette's default error handler
# generates the response BEFORE CORSMiddleware runs, so the browser never sees
# the Access-Control-Allow-Origin header — making every 500 look like a CORS
# error. This handler re-generates the error response after CORS headers are
# already in place (the handler fires inside the CORS middleware stack).

@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    origin = request.headers.get("origin", "")
    allowed = origins  # the list built from ALLOWED_ORIGINS env var

    headers = {}
    if origin in allowed:
        headers["Access-Control-Allow-Origin"] = origin
        headers["Access-Control-Allow-Credentials"] = "true"
        headers["Vary"] = "Origin"

    logger.exception("Unhandled exception on %s %s", request.method, request.url.path)
    return JSONResponse(
        status_code=500,
        content={"detail": "An unexpected server error occurred. Please try again later."},
        headers=headers,
    )


# ─── Routers ──────────────────────────────────────────────────────────────────

app.include_router(auth.router,               prefix="/api/auth",               tags=["Auth"])
app.include_router(members.router,            prefix="/api/members",             tags=["Members"])
app.include_router(staff.router,              prefix="/api/staff",               tags=["Staff"])
app.include_router(proteins.router,           prefix="/api/proteins",            tags=["Proteins"])
app.include_router(invoices.router,           prefix="/api/invoices",            tags=["Invoices"])
app.include_router(dashboard.router,          prefix="/api/dashboard",           tags=["Dashboard"])
app.include_router(settings.router,           prefix="/api/settings",            tags=["Settings"])
app.include_router(expenses.router,           prefix="/api/expenses",            tags=["Expenses"])
app.include_router(contacts.router,           prefix="/api/contacts",            tags=["Contacts"])
app.include_router(automation.router,         prefix="/api/automation",          tags=["Automation"])
app.include_router(audit.router,              prefix="/api/audit",               tags=["Audit Logs"])
app.include_router(terms.router,              prefix="/api/terms",               tags=["Terms"])
app.include_router(branch_details.router,     prefix="/api/branch-details",      tags=["Branch Details"])
app.include_router(whatsapp_templates.router, prefix="/api/whatsapp-templates",  tags=["WhatsApp Templates"])
app.include_router(dashboard.jobs_router,     prefix="/api/jobs",                tags=["Jobs"])
app.include_router(analytics.router,          prefix="/api/analytics",           tags=["Analytics"])


# ─── Health ───────────────────────────────────────────────────────────────────

@app.get("/")
async def read_root():
    return {"message": "EZTRACK API v2", "status": "ok"}

@app.get("/admin/cache/stats")
async def admin_cache_stats(
    current_gym=Depends(get_current_gym),
    _rbac=Depends(require_owner),
):
    """DC-04: Expose cache diagnostics for the caller's own gym. Gated to OWNER role.

    Returns only the requesting gym's cache entry — not the full multi-tenant list.
    This prevents cross-tenant gymId enumeration (audit issue #2).
    """
    from core.cache import _settings_cache, TTL_SECONDS
    from datetime import datetime
    gym_id = str(current_gym.id)
    now = datetime.now()
    ts = _settings_cache._timestamps.get(gym_id)
    entry = {
        "gymId": gym_id,
        "ageSeconds": int((now - ts).total_seconds()) if ts else -1,
        "isStale": ((now - ts).total_seconds() > TTL_SECONDS) if ts else True,
        "cached": _settings_cache.get(gym_id) is not None,
    }
    return {
        "backend": "in-process",
        "ttlSeconds": TTL_SECONDS,
        "entry": entry,
    }


@app.delete("/admin/cache/flush")
async def admin_cache_flush(
    current_gym=Depends(get_current_gym),
    _rbac=Depends(require_owner),
):
    """DC-05: Flush the GymSettings cache for the caller's own gym. Gated to OWNER role.

    Only invalidates the requesting gym's cache entry — not the full multi-tenant cache.
    This prevents a rogue OWNER from DoS-ing other tenants (audit issue #2).
    """
    from core.cache import invalidate_gym_settings
    await invalidate_gym_settings(str(current_gym.id))
    return {"detail": "GymSettings cache entry flushed for your gym."}


@app.get("/health")
async def health_check():
    from core.config import settings
    result: dict = {"status": "ok"}
    # WA-01: report audit queue depth so ops can detect a stuck audit_worker
    if not settings.is_vercel:
        try:
            from core.database import async_engine
            from sqlalchemy import text
            async with async_engine.connect() as conn:
                row = await conn.execute(
                    text(
                        "SELECT COUNT(*) FROM \"AuditQueue\" "
                        "WHERE \"createdAt\" < NOW() - INTERVAL '5 minutes'"
                    )
                )
                stale_count = row.scalar() or 0
            result["audit_queue_stale"] = stale_count
            if stale_count > 10000:
                result["status"] = "degraded"
                result["warning"] = "AuditQueue backlog exceeds 10 000 rows — audit_worker may be stuck"
        except Exception as exc:
            result["audit_queue_stale"] = -1
            result["audit_queue_error"] = str(exc)
        # HIGH-W-03: expose drain metrics for observability
        from core.audit_utils import audit_worker_stats
        result["audit_worker"] = audit_worker_stats()
        # LOW-SEC-17: expose Aadhaar decryption failure count so key-rotation mismatches
        # surface in monitoring before silent data loss accumulates.
        from core.aadhaar_crypto import get_decrypt_failures
        result["aadhaar_decrypt_failures"] = get_decrypt_failures()
    return result


# ─── Dev Entry Point ──────────────────────────────────────────────────────────
# Dev only. For 10K DAU production deploy, use:
#
#   SW-01: uvicorn main:app \
#       --host 0.0.0.0 --port 8001 \
#       --workers 4 \                     # 1 worker per vCPU
#       --limit-concurrency 200 \         # max simultaneous connections
#       --timeout-keep-alive 5            # release idle HTTP connections fast
#
# Do NOT use --reload in production.

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8001, reload=True)
