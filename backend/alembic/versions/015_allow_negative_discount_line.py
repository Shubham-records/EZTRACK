"""Allow negative amount on Discount invoice line items.

Revision ID: 015_allow_negative_discount_line
Revises: 014_coupons_plan_payments
"""
import sqlalchemy as sa
from alembic import op

revision = "015_allow_negative_discount_line"
down_revision = "014_coupons_plan_payments"
branch_labels = None
depends_on = None

TABLE = "InvoiceLineItem"
CK_NAME = "ck_inv_line_amt_positive"


def _has_constraint(name: str) -> bool:
    insp = sa.inspect(op.get_bind())
    if not insp.has_table(TABLE):
        return False
    return name in {c["name"] for c in insp.get_check_constraints(TABLE)}


def upgrade() -> None:
    insp = sa.inspect(op.get_bind())
    if not insp.has_table(TABLE):
        return
    if _has_constraint(CK_NAME):
        op.drop_constraint(CK_NAME, TABLE, type_="check")
    op.create_check_constraint(
        CK_NAME,
        TABLE,
        "amount >= 0 OR description = 'Discount'",
    )


def downgrade() -> None:
    insp = sa.inspect(op.get_bind())
    if not insp.has_table(TABLE):
        return
    op.execute(f'DELETE FROM "{TABLE}" WHERE amount < 0')
    if _has_constraint(CK_NAME):
        op.drop_constraint(CK_NAME, TABLE, type_="check")
    op.create_check_constraint(CK_NAME, TABLE, "amount >= 0")
