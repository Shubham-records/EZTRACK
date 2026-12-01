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
    insp = sa.inspect(conn)
    if not insp.has_table("GymSettings"):
        return
    cols = {c["name"] for c in insp.get_columns("GymSettings")}
    if "invoiceTermsText" in cols:
        conn.execute(sa.text('ALTER TABLE "GymSettings" DROP COLUMN IF EXISTS "invoiceTermsText"'))
    if "showTermsOnInvoice" in cols:
        conn.execute(sa.text('ALTER TABLE "GymSettings" DROP COLUMN IF EXISTS "showTermsOnInvoice"'))


def downgrade() -> None:
    insp = sa.inspect(op.get_bind())
    if not insp.has_table("GymSettings"):
        return
    cols = {c["name"] for c in insp.get_columns("GymSettings")}
    if "showTermsOnInvoice" not in cols:
        op.add_column('GymSettings', sa.Column('showTermsOnInvoice', sa.BOOLEAN(), autoincrement=False, nullable=True, server_default='true'))
    if "invoiceTermsText" not in cols:
        op.add_column('GymSettings', sa.Column('invoiceTermsText', sa.TEXT(), autoincrement=False, nullable=True))
