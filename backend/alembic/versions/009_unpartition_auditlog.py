"""A1: Un-partition AuditLog back to a plain table with single id primary key.

Revision ID: 009_unpartition_auditlog
Revises: 008_drop_rls_policies
Create Date: 2026-11-30
"""
from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision = "009_unpartition_auditlog"
down_revision = "008_drop_rls_policies"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    if not insp.has_table("AuditLog") or not insp.has_table("Gym"):
        return

    is_partitioned = bool(
        bind.execute(
            sa.text("""
                SELECT EXISTS (
                    SELECT 1
                    FROM pg_partitioned_table pt
                    JOIN pg_class c ON c.oid = pt.partrelid
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'public' AND c.relname = 'AuditLog'
                )
            """)
        ).scalar()
    )

    if is_partitioned:
        # 0. Block concurrent audit writes for the copy/drop window (released at commit).
        op.execute('LOCK TABLE "AuditLog" IN SHARE ROW EXCLUSIVE MODE;')

        # 1. Create plain (non-partitioned) replacement table with exact AuditLog columns
        op.execute("""
            CREATE TABLE "AuditLog_new" (
                id UUID NOT NULL,
                "gymId" UUID NOT NULL REFERENCES "Gym" (id) ON DELETE CASCADE,
                "entityType" VARCHAR NOT NULL,
                "entityId" VARCHAR NOT NULL,
                action VARCHAR NOT NULL,
                changes JSON,
                "userId" VARCHAR,
                "userName" VARCHAR,
                "ipAddress" VARCHAR,
                "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        """)

        # 2. Copy all rows from the partitioned AuditLog table
        op.execute("""
            INSERT INTO "AuditLog_new" (
                id, "gymId", "entityType", "entityId", action,
                changes, "userId", "userName", "ipAddress", "createdAt"
            )
            SELECT
                id, "gymId", "entityType", "entityId", action,
                changes, "userId", "userName", "ipAddress", "createdAt"
            FROM "AuditLog";
        """)

        # 3. Drop the partitioned parent (cascades to attached partitions) and any
        #    detached/leftover AuditLog_YYYY_MM child tables
        op.execute('DROP TABLE IF EXISTS "AuditLog" CASCADE;')
        op.execute("""
            DO $$
            DECLARE
                child_tbl TEXT;
            BEGIN
                FOR child_tbl IN
                    SELECT c.relname
                    FROM pg_class c
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'public'
                      AND c.relkind IN ('r', 'p')
                      AND c.relname ~ '^AuditLog_[0-9]{4}_[0-9]{2}$'
                LOOP
                    EXECUTE format('DROP TABLE IF EXISTS %I CASCADE', child_tbl);
                END LOOP;
            END $$;
        """)

        # 4. Rename new table to AuditLog and set a plain primary key on id
        op.execute('ALTER TABLE "AuditLog_new" RENAME TO "AuditLog";')
        op.execute('ALTER TABLE "AuditLog" ADD PRIMARY KEY (id);')

    # 5. Recreate indexes matching models/audit.py and 007_composite_hot_indexes
    existing_indexes = {idx["name"] for idx in sa.inspect(bind).get_indexes("AuditLog")}
    if "idx_audit_gym_created_desc" not in existing_indexes:
        op.execute("""
            CREATE INDEX IF NOT EXISTS idx_audit_gym_created_desc
            ON "AuditLog" ("gymId", "createdAt" DESC);
        """)
    if "ix_audit_gym_entity" not in existing_indexes:
        op.execute("""
            CREATE INDEX IF NOT EXISTS ix_audit_gym_entity
            ON "AuditLog" ("gymId", "entityType", "entityId");
        """)
    if "ix_audit_created_at" not in existing_indexes:
        op.execute("""
            CREATE INDEX IF NOT EXISTS ix_audit_created_at
            ON "AuditLog" ("createdAt");
        """)

    # 6. Unschedule partition pg_cron jobs if pg_cron extension is installed
    op.execute("""
        DO $$
        DECLARE
            v_jobid BIGINT;
        BEGIN
            IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
               AND to_regclass('cron.job') IS NOT NULL THEN
                FOR v_jobid IN
                    SELECT jobid FROM cron.job
                    WHERE jobname IN ('ensure-audit-partitions', 'cleanup-audit-partitions')
                LOOP
                    PERFORM cron.unschedule(v_jobid);
                END LOOP;
            END IF;
        END $$;
    """)


def downgrade() -> None:
    raise NotImplementedError(
        "Downgrade from 009_unpartition_auditlog is not supported; "
        "restore from backup or re-partition AuditLog manually if needed."
    )
