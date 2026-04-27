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
# Metadata/Auth tables (Gym, User, RefreshToken, OTPStore) are intentionally
# excluded — login flows need cross-tenant lookups before app.current_gym_id is set.
#
# ISSUE-8 / ARCH-RISK: Because Gym/User/RefreshToken/OTPStore have no RLS,
# any code path that queries them before calling set_config() gets full cross-tenant
# data.  The current auth.py login flows set the variable only AFTER finding the gym
# (auth.py:150, 240, 388, 620), which is safe today because those tables are excluded.
# However: if RLS is ever added to Gym or User, the set_config() calls MUST be moved
# before the first SELECT on those tables.  Until then, keep this comment as a
# lint gate — search for "set_config" usages before adding RLS to these tables.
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
    # VULN-2: InvoiceLineItem has no gymId; derived through invoiceId → Invoice.gymId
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
