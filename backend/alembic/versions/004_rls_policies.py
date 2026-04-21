"""SW-04: Implement Database-Level Row-Level Security (RLS) for multi-tenant isolation.

Revision ID: 004
Revises: 003
Create Date: 2026-03-20
"""
from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision = '004_rls_policies'
down_revision = '003_partition_auditlog'
branch_labels = None
depends_on = None

# List of tables to enable RLS on. These are the primary "Data" tables.
# Metadata/Auth tables like Gym, User, RefreshToken are excluded to avoid 
# breaking the initial login/signup flows which perform cross-tenant lookups.
# Once authenticated, dependencies set app.current_gym_id to enforce 
# isolation on these data tables.
# Tables where gymId is a direct column — simple equality policy.
DIRECT_GYM_TABLES = [
    "Member",
    "Invoice",
    "ProteinStock",
    "ProteinLot",
    "GymSettings",
    "Expense",
    "ExternalContact",
    "MemberPricing",   # replaced PricingConfig
    "PTPricing",       # replaced PricingConfig
    "ProteinPricing",  # replaced PricingConfig
    "AuditLog",
    "TermsAndConditions",
    "WhatsAppTemplate",
    "SoftDeleteArchives",
    "Branch",
    "GymSubscription",
]

# Tables where gym context is derived via a FK join (no direct gymId column).
# Value is the SQL expression used in the USING clause.
INDIRECT_GYM_TABLES = {
    # PaymentEvent has no gymId; gym is derived through invoiceId → Invoice.gymId
    "PaymentEvent": '(SELECT "gymId" FROM "Invoice" WHERE id = "invoiceId")::text = current_setting(\'app.current_gym_id\', true)',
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


def upgrade():
    for table_name in DIRECT_GYM_TABLES:
        _enable_rls(table_name)
        _create_policy(table_name, f'"gymId"::text = current_setting(\'app.current_gym_id\', true)')

    for table_name, using_expr in INDIRECT_GYM_TABLES.items():
        _enable_rls(table_name)
        _create_policy(table_name, using_expr)


def downgrade():
    for table_name in list(DIRECT_GYM_TABLES) + list(INDIRECT_GYM_TABLES):
        op.execute(f'DROP POLICY IF EXISTS gym_isolation ON "{table_name}";')
        op.execute(f'ALTER TABLE "{table_name}" DISABLE ROW LEVEL SECURITY;')
        op.execute(f'ALTER TABLE "{table_name}" NO FORCE ROW LEVEL SECURITY;')
