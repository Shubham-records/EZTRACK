"""partition auditlog by month

Revision ID: 003
Revises: 002
Create Date: 2026-03-20

"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = '003_partition_auditlog'
down_revision = '002_member_status_indexes'
branch_labels = None
depends_on = None

def _is_auditlog_partitioned(bind) -> bool:
    return bool(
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


def upgrade():
    bind = op.get_bind()
    insp = sa.inspect(bind)
    if not insp.has_table("AuditLog") or not insp.has_table("Gym"):
        return
    if _is_auditlog_partitioned(bind):
        return

    # 1. Rename existing table and its indexes so names don't collide on recreate
    op.rename_table('AuditLog', 'AuditLog_old')
    op.execute('ALTER INDEX IF EXISTS "AuditLog_pkey" RENAME TO "AuditLog_old_pkey"')
    op.execute('ALTER INDEX IF EXISTS ix_audit_gym_created RENAME TO ix_audit_gym_created_old')
    op.execute('ALTER INDEX IF EXISTS idx_audit_gym_created_desc RENAME TO idx_audit_gym_created_desc_old')
    op.execute('ALTER INDEX IF EXISTS ix_audit_gym_entity RENAME TO ix_audit_gym_entity_old')
    op.execute('ALTER INDEX IF EXISTS ix_audit_created_at RENAME TO ix_audit_created_at_old')
    
    # 2. Create the new partitioned table
    # Postgres doesn't allow 'ALTER TABLE ... PARTITION BY' on an existing table.
    # id/gymId use UUID (not VARCHAR) to match the Gym.id primary key type.
    op.execute("""
        CREATE TABLE "AuditLog" (
            id UUID NOT NULL,
            "gymId" UUID NOT NULL REFERENCES "Gym" (id),
            "entityType" VARCHAR NOT NULL,
            "entityId" VARCHAR NOT NULL,
            action VARCHAR NOT NULL,
            changes JSON,
            "userId" VARCHAR,
            "userName" VARCHAR,
            "ipAddress" VARCHAR,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (id, "createdAt")
        ) PARTITION BY RANGE ("createdAt");
    """)

    # 3. Create indexes on the parent table (will be inherited/propagated by PostgreSQL)
    # Recreate indexes on the parent table; PostgreSQL propagates them to partitions.
    op.execute('CREATE INDEX ix_audit_gym_created ON "AuditLog" ("gymId", "createdAt")')
    op.execute('CREATE INDEX ix_audit_gym_entity ON "AuditLog" ("gymId", "entityType", "entityId")')
    op.execute('CREATE INDEX ix_audit_created_at ON "AuditLog" ("createdAt")')

    # 4. Create monthly partitions: 2026-03 through 2027-12
    # Migration 003 originally only created March and April 2026, causing insert failures
    # for any month after April. Added the full 2026/2027 range to cover foreseeable use.
    months = [
        ("2026_03", "2026-03-01", "2026-04-01"),
        ("2026_04", "2026-04-01", "2026-05-01"),
        ("2026_05", "2026-05-01", "2026-06-01"),
        ("2026_06", "2026-06-01", "2026-07-01"),
        ("2026_07", "2026-07-01", "2026-08-01"),
        ("2026_08", "2026-08-01", "2026-09-01"),
        ("2026_09", "2026-09-01", "2026-10-01"),
        ("2026_10", "2026-10-01", "2026-11-01"),
        ("2026_11", "2026-11-01", "2026-12-01"),
        ("2026_12", "2026-12-01", "2027-01-01"),
        ("2027_01", "2027-01-01", "2027-02-01"),
        ("2027_02", "2027-02-01", "2027-03-01"),
        ("2027_03", "2027-03-01", "2027-04-01"),
        ("2027_04", "2027-04-01", "2027-05-01"),
        ("2027_05", "2027-05-01", "2027-06-01"),
        ("2027_06", "2027-06-01", "2027-07-01"),
        ("2027_07", "2027-07-01", "2027-08-01"),
        ("2027_08", "2027-08-01", "2027-09-01"),
        ("2027_09", "2027-09-01", "2027-10-01"),
        ("2027_10", "2027-10-01", "2027-11-01"),
        ("2027_11", "2027-11-01", "2027-12-01"),
        ("2027_12", "2027-12-01", "2028-01-01"),
    ]
    for suffix, start, end in months:
        op.execute(f"""
            CREATE TABLE IF NOT EXISTS "AuditLog_{suffix}" PARTITION OF "AuditLog"
            FOR VALUES FROM ('{start}') TO ('{end}');
        """)
    
    # 5. Migrate data from old table to new
    op.execute('''
        INSERT INTO "AuditLog" (
            id, "gymId", "entityType", "entityId", action, 
            changes, "userId", "userName", "ipAddress", "createdAt"
        )
        SELECT id, "gymId", "entityType", "entityId", action, 
               changes, "userId", "userName", "ipAddress", "createdAt"
        FROM "AuditLog_old"
    ''')
    
    # 6. Drop the old unpartitioned table
    op.drop_table('AuditLog_old')

def downgrade():
    bind = op.get_bind()
    insp = sa.inspect(bind)
    if not insp.has_table("AuditLog") or not insp.has_table("Gym"):
        return
    if not _is_auditlog_partitioned(bind):
        return

    # To downgrade, we recreate the unpartitioned table and move data back.
    op.rename_table('AuditLog', 'AuditLog_temp')
    op.execute('ALTER INDEX IF EXISTS "AuditLog_pkey" RENAME TO "AuditLog_temp_pkey"')
    op.execute('ALTER INDEX IF EXISTS ix_audit_gym_created RENAME TO ix_audit_gym_created_temp')
    op.execute('ALTER INDEX IF EXISTS ix_audit_gym_entity RENAME TO ix_audit_gym_entity_temp')
    op.execute('ALTER INDEX IF EXISTS ix_audit_created_at RENAME TO ix_audit_created_at_temp')
    
    op.execute("""
        CREATE TABLE "AuditLog" (
            id UUID PRIMARY KEY,
            "gymId" UUID NOT NULL REFERENCES "Gym" (id),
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
    
    op.execute('CREATE INDEX "ix_audit_gym_created" ON "AuditLog" ("gymId", "createdAt")')
    op.execute('CREATE INDEX "ix_audit_gym_entity" ON "AuditLog" ("gymId", "entityType", "entityId")')
    op.execute('CREATE INDEX "ix_audit_created_at" ON "AuditLog" ("createdAt")')
    
    op.execute('INSERT INTO "AuditLog" SELECT * FROM "AuditLog_temp"')
    op.drop_table('AuditLog_temp')
