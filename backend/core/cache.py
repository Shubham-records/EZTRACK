"""
core/cache.py — In-Process TTL Cache for GymSettings
======================================================
Simple in-process dict cache — no Redis needed.

At 10K DAU this reduces GymSettings DB queries from ~100,000/day to ~144/day
(one refresh per gym per 10-minute window on each worker process).

Multi-worker note: Each gunicorn/uvicorn worker has its own local in-process
cache. Invalidation is broadcast to all workers immediately via PostgreSQL
LISTEN/NOTIFY, ensuring cache consistency across the cluster without Redis.

ARCH-NEW-07 FIX: The cache now stores a plain dict snapshot, NOT the live ORM
object. Storing the ORM object caused a DetachedInstanceError risk: after the
request-scoped DB session closes (in get_db's finally block), SQLAlchemy
detaches the object. Any subsequent access to a cached ORM object in a new
request's session would fail with DetachedInstanceError if relationships are
ever accessed (e.g., settings.gym.gymname).

The cache returns a dict-like namespace object (_DictNamespace) that supports
attribute-style access (settings.admissionExpiryDays) for backward compat.

Usage
-----
    from core.cache import get_async_gym_settings, invalidate_gym_settings
    from core.database import get_async_db

    async def update_handler(current_gym, db: AsyncSession):
        settings = await get_async_gym_settings(current_gym.id, db)   # in any router
        # ... modify settings ...
        await invalidate_gym_settings(current_gym.id)                # after PUT /settings
"""

import os
import asyncio
import logging
from datetime import datetime
from threading import Lock
from types import SimpleNamespace

from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

logger = logging.getLogger(__name__)

# ─── Configuration ────────────────────────────────────────────────────────────

# On Vercel, pg_notify LISTEN is disabled — caches expire by TTL only.
# Use 60 s on Vercel so a PUT /settings is stale for at most 1 minute instead
# of 10 minutes.  On a dedicated host, pg_notify fires immediately so the full
# 600 s TTL is just a safety backstop.
_IS_VERCEL = os.getenv("VERCEL") == "1" or os.getenv("VERCEL_ENV") is not None
TTL_SECONDS = 60 if _IS_VERCEL else 600
MAX_CACHE_SIZE = 500  # Max number of gyms to keep in memory (LRU)

# ─── Internal State ───────────────────────────────────────────────────────────

from collections import OrderedDict

class LRUTTLCache:
    def __init__(self, maxsize=MAX_CACHE_SIZE, ttl=TTL_SECONDS):
        self.cache = OrderedDict()
        self._timestamps: dict = {}  # tracks set-time per key, independent of stored value
        self.maxsize = maxsize
        self.ttl = ttl
        self._lock = Lock()  # SW-05: protect multi-step check→mutate sequences from GIL preemption
        self._prefixes: dict = {}

    def _add_prefix(self, key):
        if not isinstance(key, str) or ':' not in key:
            return
        prefix = key.split(':', 1)[0] + ':'
        if prefix not in self._prefixes:
            self._prefixes[prefix] = set()
        self._prefixes[prefix].add(key)

    def _remove_prefix(self, key):
        if not isinstance(key, str) or ':' not in key:
            return
        prefix = key.split(':', 1)[0] + ':'
        if prefix in self._prefixes:
            self._prefixes[prefix].discard(key)
            if not self._prefixes[prefix]:
                del self._prefixes[prefix]

    def get(self, key):
        with self._lock:
            if key in self.cache:
                ts = self._timestamps.get(key)
                if ts and (datetime.now() - ts).total_seconds() < self.ttl:
                    self.cache.move_to_end(key)
                    return self.cache[key]
                else:
                    self.cache.pop(key, None)
                    self._timestamps.pop(key, None)
                    self._remove_prefix(key)
        return None

    def set(self, key, value):
        with self._lock:
            if key in self.cache:
                self.cache.move_to_end(key)
            else:
                self._add_prefix(key)
            self.cache[key] = value
            self._timestamps[key] = datetime.now()
            if len(self.cache) > self.maxsize:
                evicted, _ = self.cache.popitem(last=False)
                self._timestamps.pop(evicted, None)
                self._remove_prefix(evicted)

    def pop(self, key, default=None):
        with self._lock:
            self._timestamps.pop(key, None)
            self._remove_prefix(key)
            return self.cache.pop(key, default)

    def clear(self):
        with self._lock:
            self.cache.clear()
            self._timestamps.clear()
            self._prefixes.clear()

    def pop_by_prefix(self, prefix: str):
        with self._lock:
            if prefix in self._prefixes:
                keys_to_del = list(self._prefixes[prefix])
                for k in keys_to_del:
                    if str(k).startswith(prefix):
                        self.cache.pop(k, None)
                        self._timestamps.pop(k, None)
                        self._remove_prefix(k)
            else:
                keys_to_del = [k for k in self.cache.keys() if isinstance(k, str) and k.startswith(prefix)]
                for k in keys_to_del:
                    self.cache.pop(k, None)
                    self._timestamps.pop(k, None)
                    self._remove_prefix(k)

    def keys(self):
        with self._lock:
            return list(self.cache.keys())

    def get_all_entries(self):
        with self._lock:
            return list(self.cache.items())

    def __len__(self):
        # Issue #22 FIX: acquire lock for consistency with all other read paths.
        # The GIL prevents crashes on CPython, but holding the lock prevents logical
        # races (e.g., another thread evicting an entry between __len__ and subsequent use).
        with self._lock:
            return len(self.cache)

_settings_cache = LRUTTLCache()
_lock = Lock()                   # threading.Lock for cache_stats / invalidate_all
_async_settings_lock: asyncio.Lock | None = None   # asyncio.Lock for async hot path (BN-3)
# MED-S-08: _inflight provides single-flight deduplication within one uvicorn worker only.
# Across multiple workers/processes a cold gym can trigger N concurrent DB reads (one per
# worker). This is accepted — no Redis; the IntegrityError → re-select path (below) handles
# the resulting harmless race safely. Impact: ~1600 cold-fetches on deploy across 8 workers
# for 200 active gyms; resolved within the first TTL window.
_inflight: dict[str, asyncio.Event] = {}           # singleflight guard (BN-4)

_expense_cache = LRUTTLCache(maxsize=1000, ttl=300)

# MED-32: Removed fragile registration globals (_dashboard_cache_invalidator, etc.)
# Cache listener now uses safe late-imports directly inside the event loop.


def _get_async_settings_lock() -> asyncio.Lock:
    """Lazy init so asyncio.Lock is always created inside a running event loop."""
    global _async_settings_lock
    if _async_settings_lock is None:
        _async_settings_lock = asyncio.Lock()
    return _async_settings_lock





# ─── Public API ───────────────────────────────────────────────────────────────


async def get_async_gym_settings(gym_id: str, db: AsyncSession):
    """
    

    BN-3: Uses asyncio.Lock (not threading.Lock) to avoid blocking the event loop.
    BN-4: Singleflight — at most one DB query per gym_id per cache window. Any
          concurrent coroutine that arrives during an in-flight fetch awaits the
          result instead of issuing a duplicate DB query.
    """
    # Fast path: no lock needed — Python GIL protects individual dict reads
    cached = _settings_cache.get(gym_id)
    if cached:
        return SimpleNamespace(**cached["data"])

    # Singleflight: asyncio is single-threaded so check + insert is atomic
    # (no await between the check and the assignment → no interleaving)
    if gym_id in _inflight:
        await _inflight[gym_id].wait()
        cached = _settings_cache.get(gym_id)
        if cached:
            return SimpleNamespace(**cached["data"])
        return None  # leader's DB fetch failed

    _inflight[gym_id] = asyncio.Event()
    try:
        from models import GymSettings, Gym
        settings_stmt = select(GymSettings).where(GymSettings.gymId == gym_id)
        settings_res = await db.execute(settings_stmt)
        settings = settings_res.scalars().first()

        if not settings:
            # Only auto-create cache entry for gymIds that belong to an actual non-deleted gym (VULN-12).
            gym_check = await db.execute(
                select(Gym.id).where(Gym.id == gym_id, Gym.isDeleted == False)
            )
            if not gym_check.scalar():
                return None

            from schemas.settings import GymSettingsBase
            try:
                data_snapshot = GymSettingsBase().model_dump()
            except Exception:
                data_snapshot = GymSettingsBase().dict()
            data_snapshot['gymId'] = gym_id
        else:
            data_snapshot = {c.name: getattr(settings, c.name) for c in settings.__table__.columns}

        # Use asyncio.Lock for the cache write to prevent concurrent async mutations (BN-3)
        async with _get_async_settings_lock():
            _settings_cache.set(gym_id, {"data": data_snapshot})

        logger.debug("GymSettings cache miss for gym %s — refreshed from Async DB", gym_id)
        return SimpleNamespace(**data_snapshot)
    finally:
        # Signal all waiters regardless of success or failure
        _inflight.pop(gym_id, asyncio.Event()).set()


def _invalidate_local(gym_id: str) -> None:
    """Internal helper to drop a cache entry without broadcasting."""
    with _lock:
        dropped = _settings_cache.pop(gym_id, None)
    if dropped:
        logger.debug("GymSettings cache invalidated locally for gym %s", gym_id)


async def broadcast_gym_changed(
    event_type: str, payload_str: str, db: AsyncSession | None = None, commit: bool = False
) -> None:
    """Unified cache invalidation broadcaster using Postgres LISTEN/NOTIFY.
    All cache syncs use the 'gym_changed' channel.
    The payload format is '<event_type>:<payload_str>'.

    Postgres sends a NOTIFY only on commit. With db, set commit=True when the caller
    already committed its data. If not, the caller must commit db after this call.
    """
    from sqlalchemy import text
    from core.database import async_engine
    
    notify_sql = text("SELECT pg_notify('gym_changed', :payload)")
    payload = f"{event_type}:{payload_str}"
    try:
        if db is not None:
            await db.execute(notify_sql, {"payload": payload})
            if commit:
                await db.commit()
        else:
            async with async_engine.connect() as conn:
                await conn.execute(notify_sql, {"payload": payload})
                await conn.commit()
    except Exception as exc:
        import logging
        logger = logging.getLogger(__name__)
        logger.error("Failed to broadcast %s invalidation for %s: %s", event_type, payload_str, exc)


async def _broadcast_invalidation(gym_id: str, db: AsyncSession | None = None) -> None:
    await broadcast_gym_changed("settings", gym_id, db=db, commit=True)


async def invalidate_gym_settings(gym_id: str, db: AsyncSession | None = None) -> None:
    """
    Remove the cached GymSettings for a gym and notify all other worker processes.
    Call this immediately after a successful PUT /settings.
    Pass db to reuse the request's connection instead of opening a new one (WA-3).
    """
    _invalidate_local(gym_id)
    await _broadcast_invalidation(gym_id, db=db)


def _invalidate_expense_cache_local(gym_id: str) -> None:
    """Clear all cached expense summaries for a specific gym locally."""
    _expense_cache.pop_by_prefix(f"{gym_id}:")
    logger.debug("Expense cache invalidated locally for gym %s", gym_id)


async def invalidate_expense_cache(gym_id: str, db: AsyncSession | None = None) -> None:
    """
    Clear expense + dashboard + analytics caches locally and broadcast once.

    WA-EXPENSE-FIX: Previously callers issued TWO round-trips (expenses_changed +
    dashboard_stats_changed). Now a single 'expenses_changed' notify covers all
    three caches — the listener's notify_expenses_callback was updated to also
    call the dashboard and analytics invalidators.
    """
    _invalidate_expense_cache_local(gym_id)
    # MED-32: Late-import instead of using removed registration globals
    from routers.dashboard import _invalidate_dashboard_cache
    _invalidate_dashboard_cache(str(gym_id))
    from routers.analytics import _invalidate_analytics_cache_local
    _invalidate_analytics_cache_local(str(gym_id))
    await broadcast_gym_changed("expenses", gym_id, db=db)


async def broadcast_user_role_invalidation(user_id: str, db: AsyncSession | None = None) -> None:
    """Notify all workers to drop their role/branch-access caches for this user.
    Call after staff role change, deactivation, or branch access update.
    Payload format: just the user_id — each worker calls its registered invalidator.
    """
    from sqlalchemy import text
    # HIGH-W-01: unified 'gym_changed' channel
    notify_sql = text("SELECT pg_notify('gym_changed', :payload)")
    # MED-32: Late-import instead of using removed registration global
    from core.dependencies import _invalidate_user_role_cache_local
    _invalidate_user_role_cache_local(str(user_id))
    await broadcast_gym_changed("user_role", user_id, db=db, commit=True)


async def gym_settings_cache_listener():
    """
    Background worker that listens for 'gym_settings_changed' signals via Postgres LISTEN/NOTIFY.
    This ensures that when one worker updates settings, all other workers invalidate their
    local in-process cache immediately instead of waiting for 10-minute TTL.
    """
    import asyncpg
    import asyncio
    from core.config import settings

    # Raw asyncpg connection for LISTEN (SQLAlchemy connection pooling isn't ideal for long-lived LISTEN)
    dsn = settings.DATABASE_URL
    
    while True:
        conn = None
        try:
            logger.info("Connecting to Postgres for GymSettings cache listener...")
            conn = await asyncpg.connect(dsn, statement_cache_size=0)
            
            def _execute_invalidation(msg_type, sub_payload):
                try:
                    if msg_type == 'settings':
                        logger.info("Refreshed GymSettings for gym %s (notified by other worker)", sub_payload)
                        _invalidate_local(sub_payload)
                    elif msg_type == 'expenses':
                        logger.debug("Invalidating expense+dashboard+analytics cache for gym %s", sub_payload)
                        _invalidate_expense_cache_local(sub_payload)
                        from routers.dashboard import _invalidate_dashboard_cache
                        _invalidate_dashboard_cache(sub_payload)
                        from routers.analytics import _invalidate_analytics_cache_local
                        _invalidate_analytics_cache_local(sub_payload)
                    elif msg_type == 'dashboard':
                        logger.debug("Invalidating dashboard+analytics cache for gym %s", sub_payload)
                        from routers.dashboard import _invalidate_dashboard_cache
                        _invalidate_dashboard_cache(sub_payload)
                        from routers.analytics import _invalidate_analytics_cache_local
                        _invalidate_analytics_cache_local(sub_payload)
                    elif msg_type == 'analytics':
                        logger.debug("Invalidating analytics cache for gym %s", sub_payload)
                        from routers.analytics import _invalidate_analytics_cache_local
                        _invalidate_analytics_cache_local(sub_payload)
                    elif msg_type == 'plan_limit':
                        logger.debug("Invalidating plan_limit cache for %s", sub_payload)
                        from core.subscription import _invalidate_plan_limit_local
                        _invalidate_plan_limit_local(sub_payload)
                    elif msg_type == 'user_role':
                        logger.debug("Invalidating user_role/branch_access cache for user %s", sub_payload)
                        from core.dependencies import _invalidate_user_role_cache_local
                        _invalidate_user_role_cache_local(sub_payload)
                    elif msg_type == 'gym':
                        logger.debug("Invalidating gym cache for gym %s", sub_payload)
                        from core.dependencies import invalidate_gym_cache
                        invalidate_gym_cache(sub_payload)
                    elif msg_type == 'staff':
                        logger.debug("Invalidating staff cache for gym %s", sub_payload)
                        from routers.staff import _invalidate_staff_list_cache_local
                        _invalidate_staff_list_cache_local(sub_payload)
                    elif msg_type == 'member_mutation':
                        logger.debug("Invalidating dashboard+analytics+plan_limit+members cache for gym %s", sub_payload)
                        # local member cache
                        from routers.members import _invalidate_member_caches_for_gym
                        _invalidate_member_caches_for_gym(sub_payload)
                        # plan limit cache
                        from core.subscription import _invalidate_plan_limit_local
                        _invalidate_plan_limit_local(f"{sub_payload}:members")
                        # dashboard cache
                        from routers.dashboard import _invalidate_dashboard_cache
                        _invalidate_dashboard_cache(sub_payload)
                        # analytics cache
                        from routers.analytics import _invalidate_analytics_cache_local
                        _invalidate_analytics_cache_local(sub_payload)
                    else:
                        logger.warning("SEC-07: gym_changed unknown msg_type=%r payload=%r", msg_type, payload)
                except Exception as exc:
                    logger.error("SEC-07: _execute_invalidation raised: %s", exc)

            _pending_invalidations = {}

            def schedule_invalidation(msg_type, sub_payload):
                key = (msg_type, sub_payload)
                if key in _pending_invalidations:
                    _pending_invalidations[key].cancel()
                
                def do_invalidate():
                    if key in _pending_invalidations:
                        del _pending_invalidations[key]
                    _execute_invalidation(msg_type, sub_payload)
                
                _pending_invalidations[key] = asyncio.get_running_loop().call_later(0.5, do_invalidate)

            def gym_changed_callback(connection, pid, channel, payload):
                # HIGH-W-01: unified dispatcher — payload format is '<type>:<sub_payload>'
                try:
                    msg_type, _, sub_payload = payload.partition(':')
                    schedule_invalidation(msg_type, sub_payload)
                except Exception as exc:
                    logger.error("SEC-07: gym_changed callback raised: %s", exc)

            await conn.add_listener('gym_changed', gym_changed_callback)
            logger.info("LISTEN 'gym_changed' active (unified channel for settings/expenses/dashboard/analytics/plan_limit/user_role).")

            # Keep the connection alive indefinitely
            while True:
                await asyncio.sleep(300)
                # Heartbeat to keep connection from being reaped by firewalls/proxies
                await conn.execute("SELECT 1")

        except asyncio.CancelledError:
            if conn:
                await conn.close()
            break
        except Exception as exc:
            logger.error("GymSettings cache listener connection lost: %s. Retrying in 10s...", exc)
            if conn:
                try:
                    await conn.close()
                except:
                    pass
            await asyncio.sleep(10)


def invalidate_all() -> None:
    """Clear the entire cache. Useful after bulk admin operations."""
    with _lock:
        _settings_cache.clear()
    logger.info("GymSettings cache fully cleared")


def cache_stats() -> dict:
    """Return cache diagnostics — call from an internal /admin/cache-stats endpoint."""
    with _lock:
        now = datetime.now()
        entries = [
            {
                "gymId": gym_id,
                "ageSeconds": int((now - _settings_cache._timestamps[gym_id]).total_seconds())
                    if gym_id in _settings_cache._timestamps else -1,
                "isStale": (now - _settings_cache._timestamps[gym_id]).total_seconds() > TTL_SECONDS
                    if gym_id in _settings_cache._timestamps else True,
            }
            for gym_id, _ in _settings_cache.get_all_entries()
        ]
    return {
        "backend": "in-process",
        "totalEntries": len(entries),
        "ttlSeconds": TTL_SECONDS,
        "entries": entries,
    }


async def broadcast_member_mutation(gym_id: str, db=None) -> None:
    """
    BUG-14 FIX: Coalesce all member-related cache invalidations into a single pg_notify.
    This triggers the cache.py listener to locally clear:
    1) Member lists & counts
    2) Dashboard stats
    3) Analytics stats
    4) Plan limit cache
    """
    from routers.members import _invalidate_member_caches_for_gym
    _invalidate_member_caches_for_gym(gym_id)
    # Also invalidate dashboard locally so the current worker doesn't need to wait for notify
    from routers.dashboard import _invalidate_dashboard_cache
    _invalidate_dashboard_cache(gym_id)
    await broadcast_gym_changed("member_mutation", gym_id, db=db, commit=True)
