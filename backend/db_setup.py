import logging
from sqlalchemy import text
from core.database import async_engine

logger = logging.getLogger(__name__)

async def install_indexes():
    """
    SaaS-Scale Performance Optimizations (PB-01, PB-02, PB-VERCEL)
    Installs extensions and optimized indexes that exceed standard ORM capabilities.
    """
    try:
        async with async_engine.connect() as conn:
            # 1. Enable pg_trgm for ultra-fast ILIKE searches on Members
            await conn.execute(text("CREATE EXTENSION IF NOT EXISTS pg_trgm;"))
            
            # 2. AuditLog BRIN Index: high performance for millions of rows with tiny storage footprint
            # BRIN is ideal for append-only timestamped data.
            await conn.execute(text("""
                CREATE INDEX IF NOT EXISTS "ix_audit_log_timestamp_brin" 
                ON "AuditLog" USING BRIN ("createdAt");
            """))
            
            # 3. Ensure GIN indexes for fuzzy search are present
            # PostgreSQL requires separate statements for CREATE INDEX
            await conn.execute(text("""
                CREATE INDEX IF NOT EXISTS "ix_member_name_trgm" ON "Member" USING gin ("Name" gin_trgm_ops);
            """))
            
            await conn.execute(text("""
                CREATE INDEX IF NOT EXISTS "ix_member_mobile_trgm" ON "Member" USING gin ("Mobile" gin_trgm_ops);
            """))
            
            await conn.commit()
            logger.info("✅ SaaS Performance indexes and extensions verified.")
    except Exception as exc:
        logger.warning("⚠️ Non-fatal: Could not install performance indexes: %s", exc)
