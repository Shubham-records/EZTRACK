import uuid

def generate_uuid():
    return str(uuid.uuid4())

from sqlalchemy import create_engine
from sqlalchemy.ext.declarative import declarative_base
from sqlalchemy.orm import sessionmaker
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession
from core.config import settings

SQLALCHEMY_DATABASE_URL = settings.DATABASE_URL
ASYNC_DATABASE_URL = SQLALCHEMY_DATABASE_URL.replace("postgresql://", "postgresql+asyncpg://")

# Only async engine ensures we don't hold synchronous connection pools hostage.

# ARCH-01 / VERCEL: Optimization for serverless.
# P2-4: Reduced connection pool to 10+20 for PgBouncer transaction mode compatibility
# preventing connection exhaustion upstream in Postgres.
pool_size = 5 if settings.is_vercel else 10
max_overflow = 10 if settings.is_vercel else 20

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
        # SW-04: Default to no-access state for connection-pool safety
        await session.execute(text("SELECT set_config('app.current_gym_id', '', false)"))
        yield session
