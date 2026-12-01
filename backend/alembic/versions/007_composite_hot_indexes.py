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
    insp = sa.inspect(op.get_bind())

    # ── 1. Invoice: Status-aware aggregation index ───────────────────────────
    # We drop the v2 (date-only) index and replace it with a composite that handles
    # the pending balance calc (status check) efficiently.
    if insp.has_table("Invoice"):
        invoice_cols = {c["name"] for c in insp.get_columns("Invoice")}
        invoice_indexes = {idx["name"] for idx in insp.get_indexes("Invoice")}
        if "idx_invoice_gym_date_v2" in invoice_indexes:
            op.execute("DROP INDEX IF EXISTS idx_invoice_gym_date_v2;")
        if (
            "idx_invoice_gym_date_status_v2" not in invoice_indexes
            and {"gymId", "invoiceDate", "status", "isDeleted"}.issubset(invoice_cols)
        ):
            op.execute("""
                CREATE INDEX IF NOT EXISTS idx_invoice_gym_date_status_v2
                ON "Invoice" ("gymId", "invoiceDate", "status")
                WHERE "isDeleted" = false;
            """)

    # ── 2. Expense: Category-aware summary index ──────────────────────────────
    # Replaces the date-only index to speed up per-category summaries.
    if insp.has_table("Expense"):
        expense_cols = {c["name"] for c in insp.get_columns("Expense")}
        expense_indexes = {idx["name"] for idx in insp.get_indexes("Expense")}
        if "idx_expense_gym_date_v2" in expense_indexes:
            op.execute("DROP INDEX IF EXISTS idx_expense_gym_date_v2;")
        if (
            "idx_expense_gym_date_cat_v2" not in expense_indexes
            and {"gymId", "date", "category", "isDeleted"}.issubset(expense_cols)
        ):
            op.execute("""
                CREATE INDEX IF NOT EXISTS idx_expense_gym_date_cat_v2
                ON "Expense" ("gymId", "date", "category")
                WHERE "isDeleted" = false;
            """)

    # ── 3. AuditLog: Chronological traversal index ────────────────────────────
    # High-volume audit table needs descending order for the 'Latest Activity' queries.
    if insp.has_table("AuditLog"):
        audit_cols = {c["name"] for c in insp.get_columns("AuditLog")}
        audit_indexes = {idx["name"] for idx in insp.get_indexes("AuditLog")}
        if "ix_audit_gym_created" in audit_indexes:
            op.execute("DROP INDEX IF EXISTS ix_audit_gym_created;")  # drop the old ASC index
        if (
            "idx_audit_gym_created_desc" not in audit_indexes
            and {"gymId", "createdAt"}.issubset(audit_cols)
        ):
            op.execute("""
                CREATE INDEX IF NOT EXISTS idx_audit_gym_created_desc
                ON "AuditLog" ("gymId", "createdAt" DESC);
            """)

    # ── 4. RefreshToken: Cleanup & revocations ───────────────────────────────
    # Optimizes token revocation checks and the cleanup of stale sessions.
    if insp.has_table("RefreshToken"):
        rt_cols = {c["name"] for c in insp.get_columns("RefreshToken")}
        rt_indexes = {idx["name"] for idx in insp.get_indexes("RefreshToken")}
        if (
            "idx_refresh_gym_revoked" not in rt_indexes
            and {"gymId", "isRevoked"}.issubset(rt_cols)
        ):
            op.execute("""
                CREATE INDEX IF NOT EXISTS idx_refresh_gym_revoked
                ON "RefreshToken" ("gymId", "isRevoked")
                WHERE "isRevoked" = false;
            """)

    if insp.has_table("User"):
        user_cols = {c["name"] for c in insp.get_columns("User")}
        user_indexes = {idx["name"] for idx in insp.get_indexes("User")}
        if (
            "idx_refresh_active_sessions" not in user_indexes
            and {"gymId", "isActive"}.issubset(user_cols)
        ):
            op.execute("""
                CREATE INDEX IF NOT EXISTS idx_refresh_active_sessions
                ON "User" ("gymId", "isActive")
                WHERE "isActive" = true;
            """)


def downgrade() -> None:
    insp = sa.inspect(op.get_bind())
    if insp.has_table("Invoice"):
        op.execute("DROP INDEX IF EXISTS idx_invoice_gym_date_status_v2;")
        op.execute("CREATE INDEX IF NOT EXISTS idx_invoice_gym_date_v2 ON \"Invoice\" (\"gymId\", \"invoiceDate\") WHERE \"isDeleted\" = false;")
    if insp.has_table("Expense"):
        op.execute("DROP INDEX IF EXISTS idx_expense_gym_date_cat_v2;")
        op.execute("CREATE INDEX IF NOT EXISTS idx_expense_gym_date_v2 ON \"Expense\" (\"gymId\", \"date\") WHERE \"isDeleted\" = false;")
    if insp.has_table("AuditLog"):
        op.execute("DROP INDEX IF EXISTS idx_audit_gym_created_desc;")
        op.execute("CREATE INDEX IF NOT EXISTS ix_audit_gym_created ON \"AuditLog\" (\"gymId\", \"createdAt\");")
    if insp.has_table("RefreshToken"):
        op.execute("DROP INDEX IF EXISTS idx_refresh_gym_revoked;")
    if insp.has_table("User"):
        op.execute("DROP INDEX IF EXISTS idx_refresh_active_sessions;")
