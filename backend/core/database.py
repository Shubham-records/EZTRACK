import logging
import os

from sqlalchemy.ext.declarative import declarative_base
from sqlalchemy.orm import sessionmaker
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession
from core.config import settings

logger = logging.getLogger(__name__)

SQLALCHEMY_DATABASE_URL = settings.DATABASE_URL
ASYNC_DATABASE_URL = SQLALCHEMY_DATABASE_URL.replace("postgresql://", "postgresql+asyncpg://")

# ARCH-01: pool_size/max_overflow are PER WORKER. Set DB_POOL_SIZE and DB_MAX_OVERFLOW
# env vars to tune. Formula: (pool_size + max_overflow) × workers × pods ≤ Supabase client limit.
pool_size = settings.DB_POOL_SIZE
max_overflow = settings.DB_MAX_OVERFLOW

_workers = int(os.getenv("UVICORN_WORKERS", "1"))
total_conns = (pool_size + max_overflow) * _workers
logger.info(
    "DB pool capacity: pool=%d overflow=%d workers=%d → max_client_conns_per_pod=%d",
    pool_size, max_overflow, _workers, total_conns,
)

pool_threshold = getattr(settings, 'DB_POOL_THRESHOLD', 60)
if total_conns > pool_threshold:
    logger.warning("DB pool capacity (%d) exceeds configured threshold (%d) - this may exhaust Supabase connections during peak loads", total_conns, pool_threshold)

async_engine = create_async_engine(
    ASYNC_DATABASE_URL,
    pool_size=pool_size,
    max_overflow=max_overflow,
    pool_recycle=300,       # PB-02: 300 instead of 3600
    pool_pre_ping=True,
    hide_parameters=True,   # Keep phones and secrets out of SQL error logs.
    connect_args={
        "server_settings": {
            "statement_timeout": "30000"  # 30s DB side
        },
        "command_timeout": 30,             # 30s Driver side
        "statement_cache_size": 0,         # REQUIRED FOR PGBOUNCER (Supabase pooler)
        "prepared_statement_cache_size": 0
    }
)
AsyncSessionLocal = sessionmaker(
    autocommit=False, 
    autoflush=False, 
    bind=async_engine, 
    class_=AsyncSession,
    expire_on_commit=False
)

Base = declarative_base()



async def get_async_db():
    # MED-S-05: Removed the per-request set_config('app.current_gym_id', '', true) reset.
    # All RLS policies use current_setting(..., true) (missing_ok), so an unset value
    # returns NULL — default-deny — without an extra round-trip. get_current_gym is the
    # authoritative setter for every protected route. Auth routes (login/OTP) query tables
    # excluded from RLS (Gym/User) so they are unaffected.
    async with AsyncSessionLocal() as session:
        yield session
