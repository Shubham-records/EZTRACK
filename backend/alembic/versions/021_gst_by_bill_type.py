"""Add GST percent columns by bill type and invoice GST percent.

Revision ID: 021_gst_by_bill_type
Revises: 020_whatsapp_billing_templates

Safe to run two times. It uses no session SET and no advisory lock, because
production uses a transaction pooler. SET LOCAL stays in the transaction.
"""

import sqlalchemy as sa
from alembic import op

revision = "021_gst_by_bill_type"
down_revision = "020_whatsapp_billing_templates"
branch_labels = None
depends_on = None

_SETTINGS_TABLE = "GymSettings"
_INVOICE_TABLE = "Invoice"
_SETTINGS_GST_COLS = (
    "admissionGSTPercent",
    "reAdmissionGSTPercent",
    "renewalGSTPercent",
)

_SETTINGS_TBL = sa.table(
    _SETTINGS_TABLE,
    sa.column("memberGSTPercent", sa.Numeric(5, 2)),
    sa.column("admissionGSTPercent", sa.Numeric(5, 2)),
    sa.column("reAdmissionGSTPercent", sa.Numeric(5, 2)),
    sa.column("renewalGSTPercent", sa.Numeric(5, 2)),
)


def _existing_columns(bind, table_name: str) -> set[str]:
    return {col["name"] for col in sa.inspect(bind).get_columns(table_name)}


def upgrade() -> None:
    # Fail fast if a table lock is not free. Do not block the app.
    op.execute("SET LOCAL lock_timeout = '5s'")
    bind = op.get_bind()
    insp = sa.inspect(bind)

    if insp.has_table(_SETTINGS_TABLE):
        settings_cols = _existing_columns(bind, _SETTINGS_TABLE)
        added_cols = []
        for col_name in _SETTINGS_GST_COLS:
            if col_name not in settings_cols:
                op.add_column(
                    _SETTINGS_TABLE,
                    sa.Column(col_name, sa.Numeric(5, 2), nullable=True),
                )
                added_cols.append(col_name)

        if added_cols:
            # Copy memberGSTPercent for existing rows, or use 18 when it is NULL.
            fallback = sa.func.coalesce(_SETTINGS_TBL.c.memberGSTPercent, sa.literal(18))
            for col_name in added_cols:
                col = _SETTINGS_TBL.c[col_name]
                bind.execute(
                    sa.update(_SETTINGS_TBL)
                    .where(col.is_(None))
                    .values({col_name: fallback})
                )

    if insp.has_table(_INVOICE_TABLE):
        invoice_cols = _existing_columns(bind, _INVOICE_TABLE)
        if "gstPercent" not in invoice_cols:
            op.add_column(
                _INVOICE_TABLE,
                sa.Column("gstPercent", sa.Numeric(5, 2), nullable=True),
            )


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)

    if insp.has_table(_INVOICE_TABLE):
        invoice_cols = _existing_columns(bind, _INVOICE_TABLE)
        if "gstPercent" in invoice_cols:
            op.drop_column(_INVOICE_TABLE, "gstPercent")

    if insp.has_table(_SETTINGS_TABLE):
        settings_cols = _existing_columns(bind, _SETTINGS_TABLE)
        for col_name in reversed(_SETTINGS_GST_COLS):
            if col_name in settings_cols:
                op.drop_column(_SETTINGS_TABLE, col_name)
