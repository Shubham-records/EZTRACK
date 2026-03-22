"""PB-01: Optimized dashboard indexes.

Revision ID: 006_optimized_dashboard_indexes
Revises: 005_member_status_column
Create Date: 2026-03-21

"""

from alembic import op
import sqlalchemy as sa


revision = "006_optimized_dashboard_indexes"
down_revision = "005_member_status_column"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # ── 1. Member: Index for Active / Expiring ────────────────────────────────
    # Audit suggestion: CREATE INDEX idx_member_gym_active ON "Member" ("gymId", "NextDuedate") WHERE "isDeleted" = false;
    op.execute("""
        CREATE INDEX IF NOT EXISTS idx_member_gym_active_v2
        ON "Member" ("gymId", "NextDuedate")
        WHERE "isDeleted" = false;
    """)

    # ── 2. Invoice: Index for Collection stats ───────────────────────────────
    # Audit suggestion: CREATE INDEX idx_invoice_gym_date ON "Invoice" ("gymId", "invoiceDate") WHERE "isDeleted" = false;
    op.execute("""
        CREATE INDEX IF NOT EXISTS idx_invoice_gym_date_v2
        ON "Invoice" ("gymId", "invoiceDate")
        WHERE "isDeleted" = false;
    """)

    # ── 3. Expense: Index for Expense stats ─────────────────────────────────
    # Audit suggestion: CREATE INDEX idx_expense_gym_date ON "Expense" ("gymId", "date") WHERE "isDeleted" = false;
    op.execute("""
        CREATE INDEX IF NOT EXISTS idx_expense_gym_date_v2
        ON "Expense" ("gymId", "date")
        WHERE "isDeleted" = false;
    """)


def downgrade() -> None:
    op.execute("DROP INDEX IF EXISTS idx_member_gym_active_v2;")
    op.execute("DROP INDEX IF EXISTS idx_invoice_gym_date_v2;")
    op.execute("DROP INDEX IF EXISTS idx_expense_gym_date_v2;")
