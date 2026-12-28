"""Add authorizedSignatory and signatureImage to Branch.

Revision ID: 016_branch_signature
Revises: 015_allow_negative_discount_line
"""
import sqlalchemy as sa
from alembic import op

revision = "016_branch_signature"
down_revision = "015_allow_negative_discount_line"
branch_labels = None
depends_on = None

TABLE = "Branch"


def _get_columns(insp) -> set[str]:
    return {c["name"] for c in insp.get_columns(TABLE)}


def upgrade() -> None:
    insp = sa.inspect(op.get_bind())
    if not insp.has_table(TABLE):
        return
    cols = _get_columns(insp)
    if "authorizedSignatory" not in cols:
        op.add_column(TABLE, sa.Column("authorizedSignatory", sa.String(length=80), nullable=True))
    if "signatureImage" not in cols:
        op.add_column(TABLE, sa.Column("signatureImage", sa.Text(), nullable=True))


def downgrade() -> None:
    insp = sa.inspect(op.get_bind())
    if not insp.has_table(TABLE):
        return
    cols = _get_columns(insp)
    if "signatureImage" in cols:
        op.drop_column(TABLE, "signatureImage")
    if "authorizedSignatory" in cols:
        op.drop_column(TABLE, "authorizedSignatory")
