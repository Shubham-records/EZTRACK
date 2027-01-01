"""Create WhatsApp provider tables and seed default rates and templates.

Revision ID: 019_whatsapp_provider
Revises: 018_khata_bills
"""

from decimal import Decimal
from uuid import uuid4

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "019_whatsapp_provider"
down_revision = "018_khata_bills"
branch_labels = None
depends_on = None

_NOW = sa.text("now()")

_RATE_TBL = sa.table(
    "WhatsAppRate",
    sa.column("id", postgresql.UUID(as_uuid=True)),
    sa.column("provider", sa.String()),
    sa.column("category", sa.String()),
    sa.column("unit", sa.String()),
    sa.column("cost", sa.Numeric(10, 4)),
)

_STD_TPL_TBL = sa.table(
    "WhatsAppStandardTemplate",
    sa.column("id", postgresql.UUID(as_uuid=True)),
    sa.column("use", sa.String()),
    sa.column("version", sa.Integer()),
    sa.column("name", sa.String()),
    sa.column("language", sa.String()),
    sa.column("category", sa.String()),
    sa.column("body", sa.Text()),
    sa.column("variables", postgresql.JSONB()),
    sa.column("samples", postgresql.JSONB()),
    sa.column("headerType", sa.String()),
    sa.column("isPublished", sa.Boolean()),
    sa.column("createdAt", sa.DateTime(timezone=True)),
    sa.column("updatedAt", sa.DateTime(timezone=True)),
)

_DEFAULT_RATES = [
    ("FAST2SMS", "UTILITY", "INR", Decimal("0.2500")),
    ("FAST2SMS", "AUTHENTICATION", "INR", Decimal("0.2500")),
    ("FAST2SMS", "MARKETING", "INR", Decimal("0.9500")),
]

_DEFAULT_TEMPLATES = [
    {
        "use": "TEST",
        "version": 1,
        "name": "ez_test_v1",
        "language": "en",
        "category": "UTILITY",
        "body": "Hello {customerName}, this is a test message from {gymName}. No action is necessary.",
        "variables": ["customerName", "gymName"],
        "samples": {"customerName": "Rahul Sharma", "gymName": "Iron Core Gym"},
        "headerType": "NONE",
    },
    {
        "use": "BILL",
        "version": 1,
        "name": "ez_bill_v1",
        "language": "en",
        "category": "UTILITY",
        "body": (
            "Hi {customerName}, your bill {receiptNumber} from {gymName} is attached. "
            "Total: Rs {total}. Paid: Rs {paidAmount}. Balance: Rs {balance}. Thank you."
        ),
        "variables": ["customerName", "receiptNumber", "gymName", "total", "paidAmount", "balance"],
        "samples": {
            "customerName": "Rahul Sharma",
            "receiptNumber": "EZT-1042",
            "gymName": "Iron Core Gym",
            "total": "3000",
            "paidAmount": "2000",
            "balance": "1000",
        },
        "headerType": "IMAGE",
    },
    {
        "use": "BILL_TEXT",
        "version": 1,
        "name": "ez_bill_text_v1",
        "language": "en",
        "category": "UTILITY",
        "body": (
            "Hi {customerName}, your bill {receiptNumber} from {gymName} is ready. "
            "Total: Rs {total}. Paid: Rs {paidAmount}. Balance: Rs {balance}. Thank you."
        ),
        "variables": ["customerName", "receiptNumber", "gymName", "total", "paidAmount", "balance"],
        "samples": {
            "customerName": "Rahul Sharma",
            "receiptNumber": "EZT-1042",
            "gymName": "Iron Core Gym",
            "total": "3000",
            "paidAmount": "2000",
            "balance": "1000",
        },
        "headerType": "NONE",
    },
    {
        "use": "PLAN_BEFORE",
        "version": 1,
        "name": "ez_plan_before_v1",
        "language": "en",
        "category": "UTILITY",
        "body": (
            "Hi {customerName}, your membership at {gymName} ends on {expiryDate} "
            "({daysLeft} days left). For help, call {gymPhone}. Thank you."
        ),
        "variables": ["customerName", "gymName", "expiryDate", "daysLeft", "gymPhone"],
        "samples": {
            "customerName": "Rahul Sharma",
            "gymName": "Iron Core Gym",
            "expiryDate": "15/02/2027",
            "daysLeft": "7",
            "gymPhone": "9876543210",
        },
        "headerType": "NONE",
    },
    {
        "use": "PLAN_EXPIRY",
        "version": 1,
        "name": "ez_plan_expiry_v1",
        "language": "en",
        "category": "UTILITY",
        "body": (
            "Hi {customerName}, your membership at {gymName} ends today, {expiryDate}. "
            "For help, call {gymPhone}. Thank you."
        ),
        "variables": ["customerName", "gymName", "expiryDate", "gymPhone"],
        "samples": {
            "customerName": "Rahul Sharma",
            "gymName": "Iron Core Gym",
            "expiryDate": "15/02/2027",
            "gymPhone": "9876543210",
        },
        "headerType": "NONE",
    },
    {
        "use": "PLAN_GRACE",
        "version": 1,
        "name": "ez_plan_grace_v1",
        "language": "en",
        "category": "UTILITY",
        "body": (
            "Hi {customerName}, your membership at {gymName} ended on {expiryDate}. "
            "It is not renewed yet. For help, call {gymPhone}. Thank you."
        ),
        "variables": ["customerName", "gymName", "expiryDate", "gymPhone"],
        "samples": {
            "customerName": "Rahul Sharma",
            "gymName": "Iron Core Gym",
            "expiryDate": "15/02/2027",
            "gymPhone": "9876543210",
        },
        "headerType": "NONE",
    },
]


def _existing_indexes(bind, table_name: str) -> set[str]:
    return {idx["name"] for idx in sa.inspect(bind).get_indexes(table_name)}


def _ensure_index(bind, name: str, table_name: str, columns: list[str], **kwargs) -> None:
    if name not in _existing_indexes(bind, table_name):
        op.create_index(name, table_name, columns, **kwargs)


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)

    if not insp.has_table("WhatsAppConnection"):
        op.create_table(
            "WhatsAppConnection",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("gymId", postgresql.UUID(as_uuid=True), nullable=True),
            sa.Column("provider", sa.String(), server_default="FAST2SMS", nullable=False),
            sa.Column("apiKeyEncrypted", sa.Text(), nullable=False),
            sa.Column("apiKeyLast4", sa.String(length=4), nullable=False),
            sa.Column("phoneNumberId", sa.String(), nullable=False),
            sa.Column("wabaId", sa.String(), nullable=True),
            sa.Column("displayNumber", sa.String(), nullable=True),
            sa.Column("displayName", sa.String(), nullable=True),
            sa.Column("qualityRating", sa.String(), nullable=True),
            sa.Column("messagingLimit", sa.String(), nullable=True),
            sa.Column("status", sa.String(), server_default="CONNECTED", nullable=False),
            sa.Column("lastError", sa.Text(), nullable=True),
            sa.Column("lastCheckedAt", sa.DateTime(timezone=True), nullable=True),
            sa.Column("balance", sa.Numeric(12, 4), nullable=True),
            sa.Column("webhookId", sa.String(), nullable=True),
            sa.Column("webhookSecret", sa.String(), nullable=True),
            sa.Column("dailyLimit", sa.Integer(), server_default=sa.text("200"), nullable=False),
            sa.Column("paidBy", sa.String(), server_default="OWNER", nullable=False),
            sa.Column("createdAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=True),
            sa.Column("updatedAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=True),
            sa.ForeignKeyConstraint(["gymId"], ["Gym.id"]),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint("gymId"),
            sa.UniqueConstraint("phoneNumberId"),
            sa.CheckConstraint("status IN ('CONNECTED', 'ERROR')", name="ck_wa_conn_status"),
            sa.CheckConstraint("\"paidBy\" IN ('OWNER', 'PLATFORM')", name="ck_wa_conn_paid_by"),
        )

    if not insp.has_table("WhatsAppStandardTemplate"):
        op.create_table(
            "WhatsAppStandardTemplate",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("use", sa.String(), nullable=False),
            sa.Column("version", sa.Integer(), nullable=False),
            sa.Column("name", sa.String(), nullable=False),
            sa.Column("language", sa.String(), server_default="en", nullable=False),
            sa.Column("category", sa.String(), server_default="UTILITY", nullable=False),
            sa.Column("body", sa.Text(), nullable=False),
            sa.Column("variables", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
            sa.Column("samples", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
            sa.Column("headerType", sa.String(), server_default="NONE", nullable=False),
            sa.Column("isPublished", sa.Boolean(), server_default=sa.text("false"), nullable=False),
            sa.Column("createdAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=True),
            sa.Column("updatedAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=True),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint("name"),
            sa.CheckConstraint(
                "use IN ('TEST', 'BILL', 'BILL_TEXT', 'PLAN_BEFORE', 'PLAN_EXPIRY', 'PLAN_GRACE')",
                name="ck_wa_std_tpl_use",
            ),
            sa.CheckConstraint(
                "category IN ('UTILITY', 'MARKETING')",
                name="ck_wa_std_tpl_category",
            ),
            sa.CheckConstraint(
                "\"headerType\" IN ('NONE', 'IMAGE')",
                name="ck_wa_std_tpl_header_type",
            ),
        )
    _ensure_index(
        bind,
        "uq_wa_std_tpl_use_version",
        "WhatsAppStandardTemplate",
        ["use", "version"],
        unique=True,
    )

    if not insp.has_table("WhatsAppApiTemplate"):
        op.create_table(
            "WhatsAppApiTemplate",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("connectionId", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("standardTemplateId", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("providerTemplateId", sa.String(), nullable=True),
            sa.Column("status", sa.String(), server_default="PENDING", nullable=False),
            sa.Column("category", sa.String(), nullable=True),
            sa.Column("rejectReason", sa.Text(), nullable=True),
            sa.Column("submittedAt", sa.DateTime(timezone=True), nullable=True),
            sa.Column("lastCheckedAt", sa.DateTime(timezone=True), nullable=True),
            sa.ForeignKeyConstraint(["connectionId"], ["WhatsAppConnection.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["standardTemplateId"], ["WhatsAppStandardTemplate.id"], ondelete="RESTRICT"),
            sa.PrimaryKeyConstraint("id"),
            sa.CheckConstraint(
                "status IN ('PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED', 'MISSING')",
                name="ck_wa_api_tpl_status",
            ),
        )
    _ensure_index(
        bind,
        "uq_wa_api_tpl_conn_std",
        "WhatsAppApiTemplate",
        ["connectionId", "standardTemplateId"],
        unique=True,
    )

    if not insp.has_table("WhatsAppMessage"):
        op.create_table(
            "WhatsAppMessage",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("connectionId", postgresql.UUID(as_uuid=True), nullable=True),
            sa.Column("gymId", postgresql.UUID(as_uuid=True), nullable=True),
            sa.Column("memberId", postgresql.UUID(as_uuid=True), nullable=True),
            sa.Column("invoiceId", postgresql.UUID(as_uuid=True), nullable=True),
            sa.Column("apiTemplateId", postgresql.UUID(as_uuid=True), nullable=True),
            sa.Column("kind", sa.String(), server_default="TEST", nullable=False),
            sa.Column("phone", sa.String(), nullable=False),
            sa.Column("params", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
            sa.Column("status", sa.String(), server_default="QUEUED", nullable=False),
            sa.Column("dedupeKey", sa.String(), nullable=False),
            sa.Column("requestId", sa.String(), nullable=True),
            sa.Column("wamid", sa.String(), nullable=True),
            sa.Column("errorCode", sa.String(), nullable=True),
            sa.Column("errorMessage", sa.Text(), nullable=True),
            sa.Column("attempts", sa.Integer(), server_default=sa.text("0"), nullable=False),
            sa.Column("nextAttemptAt", sa.DateTime(timezone=True), nullable=True),
            sa.Column("costEstimate", sa.Numeric(10, 4), nullable=True),
            sa.Column("costActual", sa.Numeric(10, 4), nullable=True),
            sa.Column("createdBy", sa.String(), nullable=True),
            sa.Column("createdAt", sa.DateTime(timezone=True), server_default=_NOW, nullable=True),
            sa.Column("sentAt", sa.DateTime(timezone=True), nullable=True),
            sa.Column("deliveredAt", sa.DateTime(timezone=True), nullable=True),
            sa.Column("readAt", sa.DateTime(timezone=True), nullable=True),
            sa.Column("failedAt", sa.DateTime(timezone=True), nullable=True),
            sa.ForeignKeyConstraint(["apiTemplateId"], ["WhatsAppApiTemplate.id"], ondelete="SET NULL"),
            sa.ForeignKeyConstraint(["connectionId"], ["WhatsAppConnection.id"], ondelete="SET NULL"),
            sa.ForeignKeyConstraint(["gymId"], ["Gym.id"], ondelete="SET NULL"),
            sa.ForeignKeyConstraint(["invoiceId"], ["Invoice.id"], ondelete="SET NULL"),
            sa.ForeignKeyConstraint(["memberId"], ["Member.id"], ondelete="SET NULL"),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint("dedupeKey"),
            sa.CheckConstraint(
                "status IN ('QUEUED', 'SENDING', 'ACCEPTED', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'UNKNOWN', 'CANCELLED')",
                name="ck_wa_msg_status",
            ),
        )
    _ensure_index(bind, "ix_WhatsAppMessage_requestId", "WhatsAppMessage", ["requestId"])
    _ensure_index(bind, "ix_WhatsAppMessage_wamid", "WhatsAppMessage", ["wamid"])
    _ensure_index(
        bind,
        "ix_wa_msg_status_next_attempt",
        "WhatsAppMessage",
        ["status", "nextAttemptAt"],
    )
    _ensure_index(
        bind,
        "ix_wa_msg_gym_created",
        "WhatsAppMessage",
        ["gymId", "createdAt"],
    )

    if not insp.has_table("WhatsAppRate"):
        op.create_table(
            "WhatsAppRate",
            sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
            sa.Column("provider", sa.String(), nullable=False),
            sa.Column("category", sa.String(), nullable=False),
            sa.Column("unit", sa.String(), server_default="INR", nullable=False),
            sa.Column("cost", sa.Numeric(10, 4), nullable=False),
            sa.PrimaryKeyConstraint("id"),
        )
    _ensure_index(
        bind,
        "uq_wa_rate_provider_category",
        "WhatsAppRate",
        ["provider", "category"],
        unique=True,
    )

    for provider, category, unit, cost in _DEFAULT_RATES:
        stmt = (
            postgresql.insert(_RATE_TBL)
            .values(
                id=uuid4(),
                provider=provider,
                category=category,
                unit=unit,
                cost=cost,
            )
            .on_conflict_do_nothing(index_elements=["provider", "category"])
        )
        bind.execute(stmt)

    for tpl in _DEFAULT_TEMPLATES:
        stmt = (
            postgresql.insert(_STD_TPL_TBL)
            .values(
                id=uuid4(),
                use=tpl["use"],
                version=tpl["version"],
                name=tpl["name"],
                language=tpl["language"],
                category=tpl["category"],
                body=tpl["body"],
                variables=tpl["variables"],
                samples=tpl["samples"],
                headerType=tpl["headerType"],
                isPublished=False,
                createdAt=_NOW,
                updatedAt=_NOW,
            )
            .on_conflict_do_nothing(index_elements=["use", "version"])
        )
        bind.execute(stmt)


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)

    for table_name in (
        "WhatsAppMessage",
        "WhatsAppApiTemplate",
        "WhatsAppStandardTemplate",
        "WhatsAppRate",
        "WhatsAppConnection",
    ):
        if insp.has_table(table_name):
            op.drop_table(table_name)
