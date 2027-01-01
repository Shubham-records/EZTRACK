import os
import logging
import asyncio
from contextlib import asynccontextmanager
from fastapi import FastAPI

from services.gym_purge import run_trial_lifecycle

logger = logging.getLogger(__name__)

async def _audit_watchdog(audit_task_ref: list):
    """MED-01: Dead-man switch for the audit worker."""
    from core.database import AsyncSessionLocal
    from core.audit_utils import audit_worker
    while True:
        await asyncio.sleep(60)
        task = audit_task_ref[0]
        if task is None or task.done():
            try:
                from sqlalchemy import text
                async with AsyncSessionLocal() as db:
                    result = await db.execute(text("""
                        SELECT 1 FROM "AuditQueue" 
                        WHERE "processingAt" IS NULL 
                           OR "processingAt" < NOW() - INTERVAL '5 minutes' 
                        LIMIT 1
                    """))
                    pending = result.scalar()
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
    """HIGH-13: Nightly cleanup of expired RefreshToken and OTPStore rows."""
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


async def _periodic_idempotency_cleanup(
    initial_delay_seconds: int = 60,
    interval_seconds: int = 24 * 3600,
):
    """Clean up expired IdempotencyKey rows shortly after startup, then daily."""
    from core.database import AsyncSessionLocal
    from core.idempotency import cleanup_expired_idempotency_keys

    delay = initial_delay_seconds
    while True:
        try:
            await asyncio.sleep(delay)
        except asyncio.CancelledError:
            break
        delay = interval_seconds
        try:
            async with AsyncSessionLocal() as db:
                deleted_idem = await cleanup_expired_idempotency_keys(db, retention_days=7)
                await db.commit()
            logger.info("Idempotency cleanup: deleted %d expired IdempotencyKey rows", deleted_idem)
        except asyncio.CancelledError:
            break
        except Exception as exc:
            logger.error("Periodic idempotency cleanup failed (non-fatal): %s", exc)


async def _periodic_member_status_refresh():
    """HIGH-04: Nightly refresh of Member.status_computed for all gyms."""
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
                    SET "status_computed" = 'Expired'
                    WHERE "isDeleted" = FALSE
                      AND "status_computed" != 'Expired'
                      AND "NextDuedate" < CURRENT_DATE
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


async def _periodic_trial_lifecycle(
    initial_delay_seconds: int = 5 * 60,
    interval_seconds: int = 6 * 3600,
):
    """Mark expired trials for grace-window purge, then permanently purge past-due trials."""
    import core.database as core_database

    delay = initial_delay_seconds
    while True:
        try:
            await asyncio.sleep(delay)
        except asyncio.CancelledError:
            break
        delay = interval_seconds
        try:
            async with core_database.AsyncSessionLocal() as db:
                stats = await run_trial_lifecycle(db)
            logger.info(
                "Trial lifecycle sweep completed: graceMarked=%d purged=%d",
                stats["graceMarked"],
                stats["purged"],
            )
        except asyncio.CancelledError:
            break
        except Exception as exc:
            logger.error("Periodic trial lifecycle failed (non-fatal): %s", exc)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Startup: verify DB tables. No background jobs — SSE handles live data."""
    env_name = os.getenv("VERCEL_ENV", "development").lower()
    
    from core.audit_utils import audit_worker
    from core.cache import gym_settings_cache_listener
    from core.subscription import _invalidate_plan_limit_local
    from core.config import settings as app_settings
    from core.database import Base, async_engine, AsyncSessionLocal

    # WA-03: Plan-limit cache invalidator is now directly imported by the
    # pg_notify listener in cache.py, removing the need for registration globals.
    
    # SEC-04: Refuse to start any non-development deployment without rate limiting.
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
        # Separate transaction/schedule for expired IdempotencyKey rows (60s after startup, then daily)
        idempotency_cleanup_task = asyncio.create_task(_periodic_idempotency_cleanup())
        # HIGH-04: nightly refresh of Member.status_computed (time-decaying field)
        member_status_refresh_task = asyncio.create_task(_periodic_member_status_refresh())
        # Trial lifecycle: mark expired trials for purge and remove past-grace trial gyms
        trial_lifecycle_task = asyncio.create_task(_periodic_trial_lifecycle())
        # WhatsApp message worker and periodic template/status sync
        from services.whatsapp.worker import whatsapp_worker_loop
        whatsapp_worker_task = asyncio.create_task(whatsapp_worker_loop())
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
        idempotency_cleanup_task = None
        member_status_refresh_task = None
        trial_lifecycle_task = None
        whatsapp_worker_task = None
    
    # BN-BULK-FIX: Orphan-claim stale running jobs from a previous crashed worker.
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
                    completedAt=datetime.now(timezone.utc),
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
    if idempotency_cleanup_task:
        idempotency_cleanup_task.cancel()
    if member_status_refresh_task:
        member_status_refresh_task.cancel()
    if trial_lifecycle_task:
        trial_lifecycle_task.cancel()
    if whatsapp_worker_task:
        whatsapp_worker_task.cancel()
