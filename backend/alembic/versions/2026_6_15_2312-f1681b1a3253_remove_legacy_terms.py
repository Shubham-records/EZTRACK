"""remove_legacy_terms

Revision ID: f1681b1a3253
Revises: 007_composite_hot_indexes
Create Date: 2026-06-15 23:12:59.799881

"""
from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision = 'f1681b1a3253'
down_revision = '007_composite_hot_indexes'
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    conn.execute(sa.text('ALTER TABLE "GymSettings" DROP COLUMN IF EXISTS "invoiceTermsText"'))
    conn.execute(sa.text('ALTER TABLE "GymSettings" DROP COLUMN IF EXISTS "showTermsOnInvoice"'))


def downgrade() -> None:
    op.add_column('GymSettings', sa.Column('showTermsOnInvoice', sa.BOOLEAN(), autoincrement=False, nullable=True, server_default='true'))
    op.add_column('GymSettings', sa.Column('invoiceTermsText', sa.TEXT(), autoincrement=False, nullable=True))
