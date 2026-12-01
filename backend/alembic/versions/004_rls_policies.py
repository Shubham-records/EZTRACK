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
# Auth tables (Gym, RefreshToken, OTPStore) are intentionally excluded — login flows
# need cross-tenant lookups before app.current_gym_id is set.
# User and UserBranchAccess RLS is added in migration 014_user_rls.py.
#
# ARCH-RISK: Because Gym/RefreshToken/OTPStore have no RLS, any code path that queries
# them before calling set_config() gets full cross-tenant data. This is accepted for auth
# flows (login/refresh/OTP) which cannot know gymId before authenticating.
# Remaining exclusion rationale:
#   Gym       — login must look up Gym.email or Gym.id before gymId is known
#   RefreshToken — refresh queries by tokenHash; gymId comes FROM the record
#   OTPStore  — OTP flows keyed by email; no gymId at lookup time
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
    insp = sa.inspect(op.get_bind())
    for table_name in DIRECT_GYM_TABLES:
        if not insp.has_table(table_name):
            continue
        _enable_rls(table_name)
        _create_policy(table_name, f'"gymId"::text = current_setting(\'app.current_gym_id\', true)')

    for table_name, using_expr in INDIRECT_GYM_TABLES.items():
        if not insp.has_table(table_name) or not insp.has_table("Invoice"):
            continue
        _enable_rls(table_name)
        _create_policy(table_name, using_expr)


def downgrade():
    insp = sa.inspect(op.get_bind())
    for table_name in list(DIRECT_GYM_TABLES) + list(INDIRECT_GYM_TABLES):
        if not insp.has_table(table_name):
            continue
        op.execute(f'DROP POLICY IF EXISTS gym_isolation ON "{table_name}";')
        op.execute(f'ALTER TABLE "{table_name}" DISABLE ROW LEVEL SECURITY;')
        op.execute(f'ALTER TABLE "{table_name}" NO FORCE ROW LEVEL SECURITY;')
