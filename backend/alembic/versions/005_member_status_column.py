"""SW-08: Add trigger-maintained status_computed column to Member.

Revision ID: 005_member_status_column
Revises: 004_rls_policies
Create Date: 2026-03-20

Why a trigger and NOT GENERATED ALWAYS AS:
    PostgreSQL GENERATED columns require IMMUTABLE expressions.
    CURRENT_DATE is STABLE (changes daily), so 'GENERATED ALWAYS AS
    (CASE WHEN NextDuedate >= CURRENT_DATE ...)' is rejected with:
        ERROR: generation expression is not immutable

    A trigger-maintained column gives us the same benefits (stored,
    indexable) without the IMMUTABLE restriction.  The trigger fires
    on INSERT/UPDATE of NextDuedate and recomputes the status.

    A nightly SQL function (`refresh_member_status_computed`) is also
    provided to batch-update rows whose status transitions from
    Active→Expired at midnight.  Schedule it via pg_cron or an
    external cron job:
        SELECT refresh_member_status_computed();

Performance impact (10K members per gym):
    Before: CASE expression evaluated per-row during every SELECT
    After:  Index scan on (gymId, status_computed) WHERE isDeleted = false
    Expected speedup: 5–20x for status-filtered dashboard/list queries.
"""

from alembic import op
import sqlalchemy as sa


revision = "005_member_status_column"
down_revision = "004_rls_policies"
branch_labels = None
depends_on = None


def upgrade() -> None:
    insp = sa.inspect(op.get_bind())
    if not insp.has_table("Member"):
        return

    member_cols = {c["name"] for c in insp.get_columns("Member")}
    member_indexes = {idx["name"] for idx in insp.get_indexes("Member")}

    # ── 1. Add the column ─────────────────────────────────────────────────────
    if "status_computed" not in member_cols:
        op.execute("""
            ALTER TABLE "Member"
            ADD COLUMN IF NOT EXISTS status_computed VARCHAR(10)
                DEFAULT 'Inactive';
        """)

    # ── 2. Backfill existing rows ─────────────────────────────────────────────
    if "NextDuedate" in member_cols:
        op.execute("""
            UPDATE "Member"
            SET status_computed = CASE
                WHEN "NextDuedate" IS NULL THEN 'Inactive'
                WHEN "NextDuedate" >= CURRENT_DATE THEN 'Active'
                ELSE 'Expired'
            END;
        """)

    # ── 3. Trigger function: recompute on every INSERT/UPDATE ─────────────────
    op.execute("""
        CREATE OR REPLACE FUNCTION trg_member_status_computed()
        RETURNS trigger AS $$
        BEGIN
            NEW.status_computed := CASE
                WHEN NEW."NextDuedate" IS NULL THEN 'Inactive'
                WHEN NEW."NextDuedate" >= CURRENT_DATE THEN 'Active'
                ELSE 'Expired'
            END;
            RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
    """)

    if "NextDuedate" in member_cols:
        op.execute("""
            DROP TRIGGER IF EXISTS trg_member_status_computed ON "Member";
            CREATE TRIGGER trg_member_status_computed
                BEFORE INSERT OR UPDATE OF "NextDuedate"
                ON "Member"
                FOR EACH ROW
                EXECUTE FUNCTION trg_member_status_computed();
        """)

    # ── 4. Nightly maintenance function ───────────────────────────────────────
    # Call via pg_cron or external cron: SELECT refresh_member_status_computed();
    op.execute("""
        CREATE OR REPLACE FUNCTION refresh_member_status_computed()
        RETURNS integer AS $$
        DECLARE
            updated_count integer;
        BEGIN
            UPDATE "Member"
            SET status_computed = 'Expired'
            WHERE status_computed = 'Active'
              AND "NextDuedate" < CURRENT_DATE
              AND "isDeleted" = false;
            GET DIAGNOSTICS updated_count = ROW_COUNT;
            RETURN updated_count;
        END;
        $$ LANGUAGE plpgsql;
    """)

    # ── 5. Index on the new stored column ─────────────────────────────────────
    if (
        "ix_member_gym_status_computed" not in member_indexes
        and {"gymId", "isDeleted"}.issubset(member_cols)
    ):
        op.execute("""
            CREATE INDEX ix_member_gym_status_computed
              ON "Member" ("gymId", status_computed)
              WHERE "isDeleted" = false;
        """)


def downgrade() -> None:
    insp = sa.inspect(op.get_bind())
    if insp.has_table("Member"):
        op.execute('DROP TRIGGER IF EXISTS trg_member_status_computed ON "Member";')
        member_indexes = {idx["name"] for idx in insp.get_indexes("Member")}
        if "ix_member_gym_status_computed" in member_indexes:
            op.execute("DROP INDEX IF EXISTS ix_member_gym_status_computed;")
        member_cols = {c["name"] for c in insp.get_columns("Member")}
        if "status_computed" in member_cols:
            op.execute('ALTER TABLE "Member" DROP COLUMN IF EXISTS status_computed;')
    op.execute("DROP FUNCTION IF EXISTS trg_member_status_computed();")
    op.execute("DROP FUNCTION IF EXISTS refresh_member_status_computed();")
