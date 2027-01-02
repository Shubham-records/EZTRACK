"""
main.py  (v2 — clean slate)
============================
Architecture decisions:
  - APScheduler REMOVED — dashboard stats are fetched on demand.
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
from fastapi import FastAPI, Request, Depends
from fastapi.encoders import jsonable_encoder
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.middleware.gzip import GZipMiddleware

from routers import (
    auth, account, members, staff, proteins, invoices, dashboard,
    settings, expenses, contacts, automation, audit, khata, migration,
    terms, branch_details, whatsapp_templates, analytics, superadmin, public, subscription,
    whatsapp, superadmin_whatsapp, whatsapp_webhook,
)
from core.dependencies import require_owner, get_current_gym
from core.lifespan import lifespan
from core.middleware import (
    SecurityHeadersMiddleware,
    ContentSizeLimitMiddleware,
    RequestIPMiddleware,
    RequestIDMiddleware,
    RequestTimeoutMiddleware,
    GymReadOnlyMiddleware,
)
from core.csrf import CSRFMiddleware
from core.version import APP_VERSION

logger = logging.getLogger(__name__)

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

# ─── CORS (SEC-09) ───────────────────────────────────────────────────────────

_raw_origins = os.getenv("ALLOWED_ORIGINS", "http://localhost:3000,http://localhost:3001")
origins = [o.strip() for o in _raw_origins.split(",") if o.strip()]

if "*" in origins:
    raise RuntimeError(
        "SEC-09: ALLOWED_ORIGINS='*' is incompatible with allow_credentials=True. "
        "Set explicit origins, e.g. ALLOWED_ORIGINS=https://app.yourgym.com"
    )

_env = os.getenv("VERCEL_ENV", "development").lower()
if _env == "production":
    _http_origins = [o for o in origins if o.startswith("http://")]
    if _http_origins:
        logger.warning(
            "SEC-NEW-10: HTTP origins detected in production ALLOWED_ORIGINS: %s. "
            "All traffic should use HTTPS to protect JWT tokens and Aadhaar data.",
            _http_origins,
        )


app.add_middleware(GZipMiddleware, minimum_size=1000)
app.add_middleware(GymReadOnlyMiddleware)
app.add_middleware(SecurityHeadersMiddleware)
app.add_middleware(CSRFMiddleware)
app.add_middleware(ContentSizeLimitMiddleware)
app.add_middleware(RequestIPMiddleware)
app.add_middleware(RequestIDMiddleware)
app.add_middleware(RequestTimeoutMiddleware)

# CORS must be added LAST so it is the outermost middleware: responses
# short-circuited by inner middleware (CSRF 403, read-only 423) still get CORS headers.
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "X-CSRF-Token", "X-Request-ID", "Authorization", "Idempotency-Key", "X-EZ-Offline-Bill", "X-EZ-Offline-Age"],
    expose_headers=["Idempotent-Replay"],
)

# ─── Validation errors ──────────────────────────────────────────────────────
# The default 422 answer repeats the request body. Do not repeat an API key.
@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError):
    if not request.url.path.startswith("/api/whatsapp"):
        return await request_validation_exception_handler(request, exc)
    errors = [
        {"type": e.get("type"), "loc": e.get("loc"), "msg": e.get("msg")}
        for e in exc.errors()
    ]
    return JSONResponse(status_code=422, content=jsonable_encoder({"detail": errors}))


# ─── Global 500 Handler (CORS-safe) ─────────────────────────────────────────

@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    origin = request.headers.get("origin", "")
    allowed = origins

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
app.include_router(account.router,            prefix="/api/auth/account",       tags=["Account"])
app.include_router(members.router,            prefix="/api/members",             tags=["Members"])
app.include_router(staff.router,              prefix="/api/staff",               tags=["Staff"])
app.include_router(proteins.router,           prefix="/api/proteins",            tags=["Proteins"])
app.include_router(invoices.router,           prefix="/api/invoices",            tags=["Invoices"])
app.include_router(dashboard.router,          prefix="/api/dashboard",           tags=["Dashboard"])
app.include_router(settings.router,           prefix="/api/settings",            tags=["Settings"])
app.include_router(expenses.router,           prefix="/api/expenses",            tags=["Expenses"])
app.include_router(khata.router,              prefix="/api/khata",               tags=["Khata"])
app.include_router(migration.router,          prefix="/api/migration",           tags=["Migration"])
app.include_router(contacts.router,           prefix="/api/contacts",            tags=["Contacts"])
app.include_router(automation.router,         prefix="/api/automation",          tags=["Automation"])
app.include_router(audit.router,              prefix="/api/audit",               tags=["Audit Logs"])
app.include_router(terms.router,              prefix="/api/terms",               tags=["Terms"])
app.include_router(branch_details.router,     prefix="/api/branch-details",      tags=["Branch Details"])
app.include_router(whatsapp_templates.router, prefix="/api/whatsapp-templates",  tags=["WhatsApp Templates"])
app.include_router(dashboard.jobs_router,     prefix="/api/jobs",                tags=["Jobs"])
app.include_router(analytics.router,          prefix="/api/analytics",           tags=["Analytics"])
app.include_router(subscription.router,       prefix="/api/subscription",        tags=["Subscription"])
app.include_router(superadmin.router,         prefix="/api/superadmin",          tags=["Superadmin"])
app.include_router(superadmin_whatsapp.router, prefix="/api/superadmin/whatsapp", tags=["Superadmin WhatsApp"])
app.include_router(whatsapp.router,           prefix="/api/whatsapp",            tags=["WhatsApp"])
app.include_router(whatsapp_webhook.router,   prefix="/api/public/whatsapp",     tags=["WhatsApp Webhook"])
app.include_router(public.router,             prefix="/api/public",              tags=["Public"])

# ─── Health ───────────────────────────────────────────────────────────────────

@app.get("/")
async def read_root():
    return {"message": "EZTRACK API v2", "status": "ok"}

@app.get("/admin/cache/stats")
async def admin_cache_stats(
    current_gym=Depends(get_current_gym),
    _rbac=Depends(require_owner),
):
    """DC-04: Expose cache diagnostics for the caller's own gym. Gated to OWNER role."""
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
    """DC-05: Flush the GymSettings cache for the caller's own gym. Gated to OWNER role."""
    from core.cache import invalidate_gym_settings
    await invalidate_gym_settings(str(current_gym.id))
    return {"detail": "GymSettings cache entry flushed for your gym."}


@app.get("/health")
async def health_check():
    from core.config import settings
    from fastapi.responses import JSONResponse
    result: dict = {"status": "ok", "version": APP_VERSION}
    http_status = 200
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
                http_status = 503
        except Exception as exc:
            result["audit_queue_stale"] = -1
            # This page is public. The details go only to the log.
            logger.error("Health check: the audit queue query failed: %s", exc)
            result["audit_queue_error"] = "The database query failed."
        from core.audit_utils import audit_worker_stats
        result["audit_worker"] = audit_worker_stats()
        # SEC-5.3: Circuit breaker — if Aadhaar decryption failures exceed threshold,
        # return HTTP 503 to trigger infrastructure alerts (PagerDuty, Uptime Robot, etc.)
        from core.aadhaar_crypto import get_decrypt_failures, AADHAAR_DECRYPT_FAILURE_THRESHOLD
        decrypt_failures = get_decrypt_failures()
        result["aadhaar_decrypt_failures"] = decrypt_failures
        if decrypt_failures > AADHAAR_DECRYPT_FAILURE_THRESHOLD:
            result["status"] = "degraded"
            result["aadhaar_decrypt_alert"] = (
                f"Aadhaar decrypt failures ({decrypt_failures}) exceed threshold "
                f"({AADHAAR_DECRYPT_FAILURE_THRESHOLD}). Key rotation mismatch likely."
            )
            http_status = 503
    return JSONResponse(content=result, status_code=http_status)


# ─── Dev Entry Point ──────────────────────────────────────────────────────────

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8001, reload=True)
