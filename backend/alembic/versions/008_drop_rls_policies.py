"""A2: Drop Database-Level Row-Level Security (RLS) policies in favor of query-layer tenant isolation.

Revision ID: 008_drop_rls_policies
Revises: f1681b1a3253
Create Date: 2026-11-30
"""
from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision = "008_drop_rls_policies"
down_revision = "f1681b1a3253"
branch_labels = None
depends_on = None

DIRECT_GYM_TABLES = [
    "Member",
    "Invoice",
    "ProteinStock",
    "ProteinLot",
    "GymSettings",
    "Expense",
    "ExternalContact",
    "MemberPricing",
    "PTPricing",
    "ProteinPricing",
    "AuditLog",
    "TermsAndConditions",
    "WhatsAppTemplate",
    "SoftDeleteArchives",
    "Branch",
    "GymSubscription",
]

INDIRECT_GYM_TABLES = {
    "PaymentEvent": '(SELECT "gymId" FROM "Invoice" WHERE id = "invoiceId")::text = current_setting(\'app.current_gym_id\', true)',
    "InvoiceLineItem": '(SELECT "gymId" FROM "Invoice" WHERE id = "invoiceId")::text = current_setting(\'app.current_gym_id\', true)',
}


def _enable_rls(table_name: str) -> None:
    op.execute(f'ALTER TABLE "{table_name}" ENABLE ROW LEVEL SECURITY;')
    op.execute(f'ALTER TABLE "{table_name}" FORCE ROW LEVEL SECURITY;')


def _create_policy(table_name: str, using_expr: str) -> None:
    op.execute(f"""
        DO $$
        BEGIN
            IF NOT EXISTS (
                SELECT 1 FROM pg_policies
                WHERE tablename = '{table_name}' AND policyname = 'gym_isolation'
            ) THEN
                CREATE POLICY gym_isolation ON "{table_name}"
                USING ({using_expr});
            END IF;
        END $$;
    """)


def upgrade() -> None:
    insp = sa.inspect(op.get_bind())
    for table_name in list(DIRECT_GYM_TABLES) + list(INDIRECT_GYM_TABLES):
        if not insp.has_table(table_name):
            continue
        op.execute(f'DROP POLICY IF EXISTS gym_isolation ON "{table_name}";')
        op.execute(f'ALTER TABLE "{table_name}" NO FORCE ROW LEVEL SECURITY;')
        op.execute(f'ALTER TABLE "{table_name}" DISABLE ROW LEVEL SECURITY;')


def downgrade() -> None:
    insp = sa.inspect(op.get_bind())
    for table_name in DIRECT_GYM_TABLES:
        if not insp.has_table(table_name):
            continue
        _enable_rls(table_name)
        _create_policy(table_name, '"gymId"::text = current_setting(\'app.current_gym_id\', true)')

    for table_name, using_expr in INDIRECT_GYM_TABLES.items():
        if not insp.has_table(table_name) or not insp.has_table("Invoice"):
            continue
        _enable_rls(table_name)
        _create_policy(table_name, using_expr)
