import uuid

from sqlalchemy import create_engine
from sqlalchemy.ext.declarative import declarative_base
from sqlalchemy.orm import sessionmaker
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession
from core.config import settings

SQLALCHEMY_DATABASE_URL = settings.DATABASE_URL
ASYNC_DATABASE_URL = SQLALCHEMY_DATABASE_URL.replace("postgresql://", "postgresql+asyncpg://")

# Only async engine ensures we don't hold synchronous connection pools hostage.

# ARCH-01 / VERCEL: These values are PER WORKER (not per fleet).
# With --workers 4 the pod opens up to (pool_size + max_overflow) × 4 client
# connections to PgBouncer.  Supabase's transaction-mode pooler multiplexes
# those over ~25 server connections.  Keep pool_size low enough that the total
# across all workers stays within the Supabase client-connection limit
# (typically 200 for paid plans).  Formula: pool_size ≤ client_limit / workers.
# To move to session-mode pooling (better perf, prepared statements), also set
# statement_cache_size > 0 and coordinate the Supabase pooler mode change.
pool_size = 5 if settings.is_vercel else 5
max_overflow = 10 if settings.is_vercel else 15

async_engine = create_async_engine(
    ASYNC_DATABASE_URL,
    pool_size=pool_size,
    max_overflow=max_overflow,
    pool_recycle=300,       # PB-02: 300 instead of 3600
    pool_pre_ping=True,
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
    async with AsyncSessionLocal() as session:
        from sqlalchemy import text
        # SW-04: Default to no-access state for connection-pool safety.
        # Use is_local=true so the reset is transaction-scoped — required for
        # PgBouncer transaction mode where the next transaction may run on a
        # different server connection that doesn't share session-level GUCs.
        await session.execute(text("SELECT set_config('app.current_gym_id', '', true)"))
        yield session
