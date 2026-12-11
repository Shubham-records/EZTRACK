"""Platform superadmin, plan tiers, platform settings, and subscription lifecycle fields.

Revision ID: 013_superadmin_platform
Revises: 012_invoice_line_protein_link
"""

import json
import uuid

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "013_superadmin_platform"
down_revision = "012_invoice_line_protein_link"
branch_labels = None
depends_on = None

_GYM_SUB_TABLE = "GymSubscription"
_GYM_SUB_FK = "fk_gymsubscription_plan_tier"
_GYM_SUB_IDX = "ix_GymSubscription_planTierId"

_DEFAULT_SETTINGS = [
    ("trial_days", 7),
    ("trial_grace_days", 7),
    ("expiry_reminder_days", [7, 3, 1]),
    (
        "maintenance",
        {
            "noticeActive": False,
            "noticeMessage": "",
            "noticeStartsAt": None,
            "noticeEndsAt": None,
            "restrictActive": False,
            "restrictMessage": "",
            "restrictStartsAt": None,
            "restrictEndsAt": None,
        },
    ),
    (
        "whatsapp_credit_rates",
        {
            "marketing": 3,
            "utility": 1,
            "authentication": 1,
            "service": 1,
            "creditPricePaise": 50,
        },
    ),
]

_DEFAULT_PLANS = [
    {
        "code": "basic",
        "name": "Basic",
        "priceMonthlyPaise": 99900,
        "whatsappCreditsMonthly": 100,
        "maxMembers": 300,
        "maxStaff": 3,
        "maxBranches": 1,
        "sortOrder": 1,
        "isHighlighted": False,
    },
    {
        "code": "pro",
        "name": "Pro",
        "priceMonthlyPaise": 199900,
        "whatsappCreditsMonthly": 300,
        "maxMembers": 1000,
        "maxStaff": 10,
        "maxBranches": 3,
        "sortOrder": 2,
        "isHighlighted": True,
    },
    {
        "code": "enterprise",
        "name": "Enterprise",
        "priceMonthlyPaise": 399900,
        "whatsappCreditsMonthly": 1000,
        "maxMembers": None,
        "maxStaff": None,
        "maxBranches": 10,
        "sortOrder": 3,
        "isHighlighted": False,
    },
]


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)

    if not insp.has_table("SuperAdmin"):
        op.create_table(
            "SuperAdmin",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("username", sa.String(), nullable=False),
            sa.Column("password", sa.String(), nullable=False),
            sa.Column("createdAt", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
            sa.Column("updatedAt", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
            sa.Column("lastLoginAt", sa.DateTime(timezone=True), nullable=True),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint("username", name="uq_superadmin_username"),
        )

    if not insp.has_table("PlanTier"):
        op.create_table(
            "PlanTier",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("code", sa.String(), nullable=False),
            sa.Column("name", sa.String(), nullable=False),
            sa.Column("description", sa.Text(), nullable=True),
            sa.Column("priceMonthlyPaise", sa.BigInteger(), server_default="0", nullable=False),
            sa.Column("priceYearlyPaise", sa.BigInteger(), nullable=True),
            sa.Column("whatsappCreditsMonthly", sa.Integer(), server_default="0", nullable=False),
            sa.Column("maxMembers", sa.Integer(), nullable=True),
            sa.Column("maxStaff", sa.Integer(), nullable=True),
            sa.Column("maxBranches", sa.Integer(), nullable=True),
            sa.Column("features", postgresql.ARRAY(sa.String()), nullable=True),
            sa.Column("isPublic", sa.Boolean(), server_default=sa.text("true"), nullable=False),
            sa.Column("isActive", sa.Boolean(), server_default=sa.text("true"), nullable=False),
            sa.Column("sortOrder", sa.Integer(), server_default="0", nullable=False),
            sa.Column("isHighlighted", sa.Boolean(), server_default=sa.text("false"), nullable=False),
            sa.Column("createdAt", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
            sa.Column("updatedAt", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint("code", name="uq_plantier_code"),
        )

    if not insp.has_table("PlatformSetting"):
        op.create_table(
            "PlatformSetting",
            sa.Column("key", sa.String(), nullable=False),
            sa.Column("value", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
            sa.Column("updatedAt", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
            sa.PrimaryKeyConstraint("key"),
        )

    if insp.has_table(_GYM_SUB_TABLE):
        cols = {c["name"] for c in insp.get_columns(_GYM_SUB_TABLE)}
        idx = {i["name"] for i in insp.get_indexes(_GYM_SUB_TABLE)}
        fk_cols = [tuple(f["constrained_columns"]) for f in insp.get_foreign_keys(_GYM_SUB_TABLE)]

        if "planTierId" not in cols:
            op.add_column(_GYM_SUB_TABLE, sa.Column("planTierId", postgresql.UUID(as_uuid=True), nullable=True))
        if ("planTierId",) not in fk_cols:
            op.create_foreign_key(
                _GYM_SUB_FK,
                _GYM_SUB_TABLE,
                "PlanTier",
                ["planTierId"],
                ["id"],
                ondelete="SET NULL",
            )
        if _GYM_SUB_IDX not in idx:
            op.create_index(_GYM_SUB_IDX, _GYM_SUB_TABLE, ["planTierId"])
        if "purgeAfter" not in cols:
            op.add_column(_GYM_SUB_TABLE, sa.Column("purgeAfter", sa.DateTime(timezone=True), nullable=True))
        if "readOnlyReason" not in cols:
            op.add_column(_GYM_SUB_TABLE, sa.Column("readOnlyReason", sa.String(), nullable=True))

    setting_sql = sa.text(
        'INSERT INTO "PlatformSetting" ("key", "value", "updatedAt") '
        'VALUES (:key, CAST(:value AS jsonb), NOW()) '
        'ON CONFLICT ("key") DO NOTHING'
    )
    for key, val in _DEFAULT_SETTINGS:
        bind.execute(setting_sql, {"key": key, "value": json.dumps(val)})

    plan_sql = sa.text(
        'INSERT INTO "PlanTier" '
        '("id", "code", "name", "priceMonthlyPaise", "whatsappCreditsMonthly", '
        '"maxMembers", "maxStaff", "maxBranches", "isPublic", "isActive", '
        '"sortOrder", "isHighlighted", "createdAt", "updatedAt") '
        'VALUES (CAST(:id AS uuid), :code, :name, :priceMonthlyPaise, :whatsappCreditsMonthly, '
        ':maxMembers, :maxStaff, :maxBranches, true, true, :sortOrder, :isHighlighted, NOW(), NOW()) '
        'ON CONFLICT ("code") DO NOTHING'
    )
    for plan in _DEFAULT_PLANS:
        bind.execute(plan_sql, {"id": str(uuid.uuid4()), **plan})


def downgrade() -> None:
    insp = sa.inspect(op.get_bind())

    if insp.has_table(_GYM_SUB_TABLE):
        cols = {c["name"] for c in insp.get_columns(_GYM_SUB_TABLE)}
        idx = {i["name"] for i in insp.get_indexes(_GYM_SUB_TABLE)}
        fks = {f["name"] for f in insp.get_foreign_keys(_GYM_SUB_TABLE)}

        if _GYM_SUB_IDX in idx:
            op.drop_index(_GYM_SUB_IDX, table_name=_GYM_SUB_TABLE)
        if _GYM_SUB_FK in fks:
            op.drop_constraint(_GYM_SUB_FK, _GYM_SUB_TABLE, type_="foreignkey")
        if "readOnlyReason" in cols:
            op.drop_column(_GYM_SUB_TABLE, "readOnlyReason")
        if "purgeAfter" in cols:
            op.drop_column(_GYM_SUB_TABLE, "purgeAfter")
        if "planTierId" in cols:
            op.drop_column(_GYM_SUB_TABLE, "planTierId")

    if insp.has_table("PlatformSetting"):
        op.drop_table("PlatformSetting")
    if insp.has_table("PlanTier"):
        op.drop_table("PlanTier")
    if insp.has_table("SuperAdmin"):
        op.drop_table("SuperAdmin")
