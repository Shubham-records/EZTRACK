"""Coupons, coupon redemptions and plan payments.

Revision ID: 014_coupons_plan_payments
Revises: 013_superadmin_platform
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "014_coupons_plan_payments"
down_revision = "013_superadmin_platform"
branch_labels = None
depends_on = None

_NOW = sa.text("now()")


def upgrade() -> None:
    insp = sa.inspect(op.get_bind())

    if not insp.has_table("Coupon"):
        op.create_table(
            "Coupon",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("code", sa.String(), nullable=False),
            sa.Column("description", sa.Text(), nullable=True),
            sa.Column("discountType", sa.String(), nullable=False),
            sa.Column("discountValue", sa.BigInteger(), nullable=False),
            sa.Column("planTierIds", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
            sa.Column("maxRedemptions", sa.Integer(), nullable=True),
            sa.Column("perGymLimit", sa.Integer(), server_default="1", nullable=True),
            sa.Column("redeemedCount", sa.Integer(), server_default="0", nullable=False),
            sa.Column("validFrom", sa.DateTime(timezone=True), server_default=_NOW, nullable=False),
            sa.Column("validUntil", sa.DateTime(timezone=True), nullable=True),
            sa.Column("durationMonths", sa.Integer(), server_default="1", nullable=False),
            sa.Column("active", sa.Boolean(), server_default=sa.text("true"), nullable=False),
            sa.Column("createdAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=False),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint("code", name="uq_coupon_code"),
        )

    if not insp.has_table("CouponRedemption"):
        op.create_table(
            "CouponRedemption",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("couponId", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("gymId", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("planTierId", postgresql.UUID(as_uuid=True), nullable=True),
            sa.Column("amountBefore", sa.BigInteger(), nullable=False),
            sa.Column("discount", sa.BigInteger(), nullable=False),
            sa.Column("amountAfter", sa.BigInteger(), nullable=False),
            sa.Column("createdAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=False),
            sa.ForeignKeyConstraint(["couponId"], ["Coupon.id"], ondelete="RESTRICT"),
            sa.ForeignKeyConstraint(["gymId"], ["Gym.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["planTierId"], ["PlanTier.id"], ondelete="SET NULL"),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index("ix_CouponRedemption_couponId", "CouponRedemption", ["couponId"])
        op.create_index("ix_CouponRedemption_gymId", "CouponRedemption", ["gymId"])

    if not insp.has_table("PlanPayment"):
        op.create_table(
            "PlanPayment",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("gymId", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("planTierId", postgresql.UUID(as_uuid=True), nullable=True),
            sa.Column("months", sa.Integer(), server_default="1", nullable=False),
            sa.Column("amount", sa.BigInteger(), nullable=False),
            sa.Column("discount", sa.BigInteger(), server_default="0", nullable=False),
            sa.Column("finalAmount", sa.BigInteger(), nullable=False),
            sa.Column("couponId", postgresql.UUID(as_uuid=True), nullable=True),
            sa.Column("provider", sa.String(), nullable=False),
            sa.Column("status", sa.String(), server_default="created", nullable=False),
            sa.Column("providerRef", sa.String(), nullable=True),
            sa.Column("createdAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=False),
            sa.Column("paidAt", sa.DateTime(timezone=True), nullable=True),
            sa.ForeignKeyConstraint(["gymId"], ["Gym.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["planTierId"], ["PlanTier.id"], ondelete="SET NULL"),
            sa.ForeignKeyConstraint(["couponId"], ["Coupon.id"], ondelete="SET NULL"),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index("ix_PlanPayment_gymId", "PlanPayment", ["gymId"])


def downgrade() -> None:
    insp = sa.inspect(op.get_bind())
    for table in ("PlanPayment", "CouponRedemption", "Coupon"):
        if insp.has_table(table):
            op.drop_table(table)
