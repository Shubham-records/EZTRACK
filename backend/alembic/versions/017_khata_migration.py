"""Create Khata and migration tables.

Revision ID: 017_khata_migration
Revises: 016_branch_signature
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "017_khata_migration"
down_revision = "016_branch_signature"
branch_labels = None
depends_on = None

_NOW = sa.text("now()")
_MONEY = sa.Numeric(12, 2)


def _existing_indexes(bind, table_name: str) -> set[str]:
    return {idx["name"] for idx in sa.inspect(bind).get_indexes(table_name)}


def _existing_columns(bind, table_name: str) -> set[str]:
    return {col["name"] for col in sa.inspect(bind).get_columns(table_name)}


def _ensure_index(bind, name: str, table_name: str, columns: list[str], **kwargs) -> None:
    if name not in _existing_indexes(bind, table_name):
        op.create_index(name, table_name, columns, **kwargs)


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)

    if not insp.has_table("MigrationJob"):
        op.create_table(
            "MigrationJob",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("gymId", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("category", sa.String(), server_default="supplement", nullable=False),
            sa.Column("status", sa.String(), server_default="DRAFT", nullable=False),
            sa.Column("steps", sa.JSON(), nullable=True),
            sa.Column("result", sa.JSON(), nullable=True),
            sa.Column("createdBy", sa.String(), nullable=True),
            sa.Column("createdAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=True),
            sa.Column("updatedAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=True),
            sa.Column("importedAt", sa.DateTime(timezone=True), nullable=True),
            sa.Column("undoneAt", sa.DateTime(timezone=True), nullable=True),
            sa.ForeignKeyConstraint(["gymId"], ["Gym.id"]),
            sa.PrimaryKeyConstraint("id"),
            sa.CheckConstraint("status IN ('DRAFT', 'IMPORTED', 'UNDONE')", name="ck_migration_job_status"),
        )
    _ensure_index(bind, "ix_migration_job_gym_id", "MigrationJob", ["gymId"])
    _ensure_index(
        bind,
        "uq_migration_job_gym_cat_draft",
        "MigrationJob",
        ["gymId", "category"],
        unique=True,
        postgresql_where=sa.text("status = 'DRAFT'"),
    )

    if not insp.has_table("KhataCustomer"):
        op.create_table(
            "KhataCustomer",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("gymId", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("name", sa.String(), nullable=False),
            sa.Column("phone", sa.String(), nullable=True),
            sa.Column("notes", sa.Text(), nullable=True),
            sa.Column("memberId", postgresql.UUID(as_uuid=True), nullable=True),
            sa.Column("migrationJobId", postgresql.UUID(as_uuid=True), nullable=True),
            sa.Column("sourceKey", sa.String(), nullable=True),
            sa.Column("isDeleted", sa.Boolean(), server_default=sa.text("false"), nullable=True),
            sa.Column("deletedAt", sa.DateTime(timezone=True), nullable=True),
            sa.Column("createdAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=True),
            sa.Column("updatedAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=True),
            sa.ForeignKeyConstraint(["gymId"], ["Gym.id"]),
            sa.ForeignKeyConstraint(["memberId"], ["Member.id"], ondelete="SET NULL"),
            sa.ForeignKeyConstraint(["migrationJobId"], ["MigrationJob.id"], ondelete="SET NULL"),
            sa.PrimaryKeyConstraint("id"),
        )
    _ensure_index(bind, "ix_khata_customer_gym_id", "KhataCustomer", ["gymId"])
    _ensure_index(bind, "ix_KhataCustomer_isDeleted", "KhataCustomer", ["isDeleted"])
    _ensure_index(
        bind,
        "uq_khata_customer_gym_phone",
        "KhataCustomer",
        ["gymId", "phone"],
        unique=True,
        postgresql_where=sa.text('phone IS NOT NULL AND "isDeleted" = false'),
    )
    _ensure_index(
        bind,
        "uq_khata_customer_gym_source_key",
        "KhataCustomer",
        ["gymId", "sourceKey"],
        unique=True,
        postgresql_where=sa.text('"sourceKey" IS NOT NULL AND "isDeleted" = false'),
    )

    if not insp.has_table("KhataEntry"):
        op.create_table(
            "KhataEntry",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("gymId", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("customerId", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("entryType", sa.String(), nullable=False),
            sa.Column("amount", _MONEY, nullable=False),
            sa.Column("entryDate", sa.Date(), server_default=sa.text("CURRENT_DATE"), nullable=False),
            sa.Column("seq", sa.Integer(), server_default=sa.text("0"), nullable=False),
            sa.Column("note", sa.Text(), nullable=True),
            sa.Column("paymentMode", sa.String(), nullable=True),
            sa.Column("source", sa.String(), server_default="MANUAL", nullable=False),
            sa.Column("migrationJobId", postgresql.UUID(as_uuid=True), nullable=True),
            sa.Column("sourceKey", sa.String(), nullable=True),
            sa.Column("createdBy", sa.String(), nullable=True),
            sa.Column("isDeleted", sa.Boolean(), server_default=sa.text("false"), nullable=True),
            sa.Column("deletedAt", sa.DateTime(timezone=True), nullable=True),
            sa.Column("createdAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=True),
            sa.Column("updatedAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=True),
            sa.ForeignKeyConstraint(["gymId"], ["Gym.id"]),
            sa.ForeignKeyConstraint(["customerId"], ["KhataCustomer.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["migrationJobId"], ["MigrationJob.id"], ondelete="SET NULL"),
            sa.PrimaryKeyConstraint("id"),
            sa.CheckConstraint("amount > 0", name="ck_khata_entry_amount_positive"),
            sa.CheckConstraint("\"entryType\" IN ('GAVE', 'GOT')", name="ck_khata_entry_type"),
            sa.CheckConstraint("source IN ('MANUAL', 'OLD_RECORD')", name="ck_khata_entry_source"),
        )
    if "seq" not in _existing_columns(bind, "KhataEntry"):
        op.add_column(
            "KhataEntry",
            sa.Column("seq", sa.Integer(), server_default=sa.text("0"), nullable=False),
        )
    _ensure_index(bind, "ix_khata_entry_gym_id", "KhataEntry", ["gymId"])
    _ensure_index(bind, "ix_KhataEntry_isDeleted", "KhataEntry", ["isDeleted"])
    _ensure_index(
        bind,
        "ix_khata_entry_gym_customer_date",
        "KhataEntry",
        ["gymId", "customerId", "entryDate"],
    )
    _ensure_index(
        bind,
        "uq_khata_entry_gym_source_key",
        "KhataEntry",
        ["gymId", "sourceKey"],
        unique=True,
        postgresql_where=sa.text('"sourceKey" IS NOT NULL AND "isDeleted" = false'),
    )

    if not insp.has_table("KhataSale"):
        op.create_table(
            "KhataSale",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("gymId", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("customerId", postgresql.UUID(as_uuid=True), nullable=True),
            sa.Column("customerName", sa.String(), nullable=True),
            sa.Column("billNumber", sa.String(), nullable=True),
            sa.Column("saleDate", sa.Date(), nullable=True),
            sa.Column("total", _MONEY, server_default="0", nullable=False),
            sa.Column("received", _MONEY, server_default="0", nullable=False),
            sa.Column("paymentMode", sa.String(), nullable=True),
            sa.Column("status", sa.String(), nullable=True),
            sa.Column("itemMatchStatus", sa.String(), nullable=True),
            sa.Column("migrationJobId", postgresql.UUID(as_uuid=True), nullable=True),
            sa.Column("sourceKey", sa.String(), nullable=True),
            sa.Column("isDeleted", sa.Boolean(), server_default=sa.text("false"), nullable=True),
            sa.Column("deletedAt", sa.DateTime(timezone=True), nullable=True),
            sa.Column("createdAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=True),
            sa.ForeignKeyConstraint(["gymId"], ["Gym.id"]),
            sa.ForeignKeyConstraint(["customerId"], ["KhataCustomer.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["migrationJobId"], ["MigrationJob.id"], ondelete="SET NULL"),
            sa.PrimaryKeyConstraint("id"),
        )
    if "itemMatchStatus" not in _existing_columns(bind, "KhataSale"):
        op.add_column(
            "KhataSale",
            sa.Column("itemMatchStatus", sa.String(), nullable=True),
        )
    if "isDeleted" not in _existing_columns(bind, "KhataSale"):
        op.add_column(
            "KhataSale",
            sa.Column("isDeleted", sa.Boolean(), server_default=sa.text("false"), nullable=True),
        )
    if "deletedAt" not in _existing_columns(bind, "KhataSale"):
        op.add_column(
            "KhataSale",
            sa.Column("deletedAt", sa.DateTime(timezone=True), nullable=True),
        )
    _ensure_index(bind, "ix_khata_sale_gym_id", "KhataSale", ["gymId"])
    _ensure_index(bind, "ix_KhataSale_isDeleted", "KhataSale", ["isDeleted"])
    _ensure_index(bind, "ix_khata_sale_gym_customer", "KhataSale", ["gymId", "customerId"])
    _ensure_index(
        bind,
        "uq_khata_sale_gym_source_key",
        "KhataSale",
        ["gymId", "sourceKey"],
        unique=True,
        postgresql_where=sa.text('"sourceKey" IS NOT NULL AND "isDeleted" = false'),
    )

    if not insp.has_table("KhataSaleItem"):
        op.create_table(
            "KhataSaleItem",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("saleId", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("name", sa.String(), nullable=False),
            sa.Column("quantity", _MONEY, server_default="1", nullable=False),
            sa.Column("price", _MONEY, server_default="0", nullable=False),
            sa.Column("amount", _MONEY, server_default="0", nullable=False),
            sa.Column("matchedBy", sa.String(), nullable=True),
            sa.ForeignKeyConstraint(["saleId"], ["KhataSale.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
        )
    _ensure_index(bind, "ix_khata_sale_item_sale_id", "KhataSaleItem", ["saleId"])


def downgrade() -> None:
    insp = sa.inspect(op.get_bind())
    for table in ("KhataSaleItem", "KhataSale", "KhataEntry", "KhataCustomer", "MigrationJob"):
        if insp.has_table(table):
            op.drop_table(table)
