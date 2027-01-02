"""Add the WhatsApp send mode and low balance limit to GymSettings.

Revision ID: 022_whatsapp_auto_bills
Revises: 021_gst_by_bill_type

Safe to run two times. It uses no session SET and no advisory lock, because
production uses a transaction pooler.
"""

from decimal import Decimal

import sqlalchemy as sa
from alembic import op

revision = "022_whatsapp_auto_bills"
down_revision = "021_gst_by_bill_type"
branch_labels = None
depends_on = None

_TABLE = "GymSettings"
# Column name, type, value for existing gyms.
_COLUMNS = (
    ("whatsappSendMode", sa.String(), "MANUAL"),
    ("whatsappLowBalance", sa.Numeric(12, 2), Decimal("50")),
)


def _existing_columns(bind) -> set[str]:
    return {col["name"] for col in sa.inspect(bind).get_columns(_TABLE)}


def upgrade() -> None:
    bind = op.get_bind()
    if not sa.inspect(bind).has_table(_TABLE):
        return
    op.execute("SET LOCAL lock_timeout = '5s'")
    existing = _existing_columns(bind)
    for name, col_type, value in _COLUMNS:
        if name in existing:
            continue
        op.add_column(_TABLE, sa.Column(name, col_type, nullable=True))
        table = sa.table(_TABLE, sa.column(name, col_type))
        bind.execute(sa.update(table).where(table.c[name].is_(None)).values({name: value}))


def downgrade() -> None:
    bind = op.get_bind()
    if not sa.inspect(bind).has_table(_TABLE):
        return
    op.execute("SET LOCAL lock_timeout = '5s'")
    existing = _existing_columns(bind)
    for name, _col_type, _value in reversed(_COLUMNS):
        if name in existing:
            op.drop_column(_TABLE, name)
