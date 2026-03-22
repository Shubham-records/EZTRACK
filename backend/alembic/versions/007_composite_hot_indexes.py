"""SCH-01: Composite indexes for hot queries.

Revision ID: 007_composite_hot_indexes
Revises: 006_optimized_dashboard_indexes
Create Date: 2026-03-22

"""

from alembic import op
import sqlalchemy as sa


revision = "007_composite_hot_indexes"
down_revision = "006_optimized_dashboard_indexes"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # ── 1. Invoice: Status-aware aggregation index ───────────────────────────
    # We drop the v2 (date-only) index and replace it with a composite that handles
    # the pending balance calc (status check) efficiently.
    op.execute("DROP INDEX IF EXISTS idx_invoice_gym_date_v2;")
    op.execute("""
        CREATE INDEX IF NOT EXISTS idx_invoice_gym_date_status_v2
        ON "Invoice" ("gymId", "invoiceDate", "status")
        WHERE "isDeleted" = false;
    """)

    # ── 2. Expense: Category-aware summary index ──────────────────────────────
    # Replaces the date-only index to speed up per-category summaries.
    op.execute("DROP INDEX IF EXISTS idx_expense_gym_date_v2;")
    op.execute("""
        CREATE INDEX IF NOT EXISTS idx_expense_gym_date_cat_v2
        ON "Expense" ("gymId", "date", "category")
        WHERE "isDeleted" = false;
    """)

    # ── 3. AuditLog: Chronological traversal index ────────────────────────────
    # High-volume audit table needs descending order for the 'Latest Activity' queries.
    op.execute("DROP INDEX IF EXISTS ix_audit_gym_created;") # drop the old ASC index
    op.execute("""
        CREATE INDEX IF NOT EXISTS idx_audit_gym_created_desc
        ON "AuditLog" ("gymId", "createdAt" DESC);
    """)

    # ── 4. RefreshToken: Cleanup & revocations ───────────────────────────────
    # Optimizes token revocation checks and the cleanup of stale sessions.
    op.execute("""
        CREATE INDEX IF NOT EXISTS idx_refresh_gym_revoked
        ON "RefreshToken" ("gymId", "isRevoked")
        WHERE "isRevoked" = false;
    """)
    op.execute("""
        CREATE INDEX IF NOT EXISTS idx_refresh_active_sessions
        ON "User" ("gymId", "isActive")
        WHERE "isActive" = true;
    """)


def downgrade() -> None:
    op.execute("DROP INDEX IF EXISTS idx_invoice_gym_date_status_v2;")
    op.execute("DROP INDEX IF EXISTS idx_expense_gym_date_cat_v2;")
    op.execute("DROP INDEX IF EXISTS idx_audit_gym_created_desc;")
    op.execute("DROP INDEX IF EXISTS idx_refresh_gym_revoked;")
    op.execute("DROP INDEX IF EXISTS idx_refresh_active_sessions;")
    
    # Restore primitive v2 indexes
    op.execute("CREATE INDEX IF NOT EXISTS idx_invoice_gym_date_v2 ON \"Invoice\" (\"gymId\", \"invoiceDate\") WHERE \"isDeleted\" = false;")
    op.execute("CREATE INDEX IF NOT EXISTS idx_expense_gym_date_v2 ON \"Expense\" (\"gymId\", \"date\") WHERE \"isDeleted\" = false;")
    op.execute("CREATE INDEX IF NOT EXISTS ix_audit_gym_created ON \"AuditLog\" (\"gymId\", \"createdAt\");")
