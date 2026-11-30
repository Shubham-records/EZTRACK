"""IdempotencyKey table for offline mobile write replay.

Revision ID: 011_idempotency_keys
Revises: 010_global_login_identity
Create Date: 2026-11-30
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = "011_idempotency_keys"
down_revision = "010_global_login_identity"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "IdempotencyKey",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("key", sa.String(length=100), nullable=False),
        sa.Column("gymId", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("userId", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("method", sa.String(length=16), nullable=False),
        sa.Column("path", sa.String(length=512), nullable=False),
        sa.Column("requestHash", sa.String(length=64), nullable=False),
        sa.Column("status", sa.String(length=32), server_default="in_progress", nullable=False),
        sa.Column("statusCode", sa.Integer(), nullable=True),
        sa.Column("responseBody", sa.Text(), nullable=True),
        sa.Column(
            "createdAt",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(["gymId"], ["Gym.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["userId"], ["User.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("gymId", "key", name="uq_idempotency_key_gym_key"),
    )
    op.create_index("ix_idempotency_key_created_at", "IdempotencyKey", ["createdAt"], unique=False)


def downgrade() -> None:
    op.drop_index("ix_idempotency_key_created_at", table_name="IdempotencyKey")
    op.drop_table("IdempotencyKey")
