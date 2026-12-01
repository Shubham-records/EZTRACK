"""Idempotently ensure InvoiceLineItem.proteinStockId (FK ProteinStock, SET NULL) + index exist.

Revision ID: 012_invoice_line_protein_link
Revises: 011_idempotency_keys
"""
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql
from alembic import op

revision = "012_invoice_line_protein_link"
down_revision = "011_idempotency_keys"
branch_labels = None
depends_on = None

TABLE = "InvoiceLineItem"
COL = "proteinStockId"
FK = "fk_invoice_line_protein_stock"
IDX = "ix_InvoiceLineItem_proteinStockId"


def _state():
    insp = sa.inspect(op.get_bind())
    if not insp.has_table(TABLE):
        return None
    cols = {c["name"] for c in insp.get_columns(TABLE)}
    idx = {i["name"] for i in insp.get_indexes(TABLE)}
    fk_cols = [tuple(f["constrained_columns"]) for f in insp.get_foreign_keys(TABLE)]
    fks = {f["name"] for f in insp.get_foreign_keys(TABLE)}
    return cols, idx, fk_cols, fks


def upgrade() -> None:
    st = _state()
    if st is None:
        return  # table absent: create_all builds it from the model
    cols, idx, fk_cols, _ = st
    if COL not in cols:
        op.add_column(TABLE, sa.Column(COL, postgresql.UUID(as_uuid=True), nullable=True))
    if (COL,) not in fk_cols:
        op.create_foreign_key(FK, TABLE, "ProteinStock", [COL], ["id"], ondelete="SET NULL")
    if IDX not in idx:
        op.create_index(IDX, TABLE, [COL])


def downgrade() -> None:
    st = _state()
    if st is None:
        return
    cols, idx, _, fks = st
    if IDX in idx:
        op.drop_index(IDX, table_name=TABLE)
    if FK in fks:
        op.drop_constraint(FK, TABLE, type_="foreignkey")
    if COL in cols:
        op.drop_column(TABLE, COL)
