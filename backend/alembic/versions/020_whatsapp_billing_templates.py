"""Replace the TEST and BILL standard template uses with the four billing uses.

Revision ID: 020_whatsapp_billing_templates
Revises: 019_whatsapp_provider

Safe to run two times. It uses no session SET and no advisory lock, because
production uses a transaction pooler.
"""

from uuid import uuid4

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "020_whatsapp_billing_templates"
down_revision = "019_whatsapp_provider"
branch_labels = None
depends_on = None

_TABLE = "WhatsAppStandardTemplate"
_CONSTRAINT = "ck_wa_std_tpl_use"

_NEW_USES = ("ADMISSION", "RE_ADMISSION", "RENEWAL", "PROTEIN")
_RETIRED_USES = ("TEST", "BILL", "BILL_TEXT")
_PLAN_USES = ("PLAN_BEFORE", "PLAN_EXPIRY", "PLAN_GRACE")

_STD_TPL_TBL = sa.table(
    _TABLE,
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
_API_TPL_TBL = sa.table(
    "WhatsAppApiTemplate",
    sa.column("standardTemplateId", postgresql.UUID(as_uuid=True)),
)

# Frozen copy of the owner billing texts. Do not import app code here.
_BODIES = {
    "ADMISSION": "Hi {customerName}! 🙏 Welcome to {gymName}! Your membership is now active. Please find your invoice attached. Stay fit! 💪",
    "RE_ADMISSION": "Hi {customerName}! 🙏 Welcome back to {gymName}! Great to see you again. Please find your invoice attached. Let's crush it! 💪",
    "RENEWAL": "Hi {customerName}! 🙏 Thank you for renewing with {gymName}! Your membership has been updated. Please find your invoice attached. Keep going strong! 💪",
    "PROTEIN": "Hi {customerName}! 🙏 Thank you for your purchase from {gymName}! Please find your invoice attached. Fuel your fitness! 💪",
}


def _in_list(uses: tuple[str, ...]) -> str:
    return ", ".join(f"'{use}'" for use in uses)


def _set_use_constraint(uses: tuple[str, ...]) -> None:
    op.execute(f'ALTER TABLE "{_TABLE}" DROP CONSTRAINT IF EXISTS {_CONSTRAINT}')
    op.create_check_constraint(_CONSTRAINT, _TABLE, f"use IN ({_in_list(uses)})")


def _delete_unused_drafts(bind, uses: tuple[str, ...]) -> None:
    """Delete rows that are not published and not sent to any provider.

    A message refers to a standard template only through WhatsAppApiTemplate.
    """
    referenced = sa.select(_API_TPL_TBL.c.standardTemplateId).where(
        _API_TPL_TBL.c.standardTemplateId == _STD_TPL_TBL.c.id
    )
    bind.execute(
        sa.delete(_STD_TPL_TBL).where(
            _STD_TPL_TBL.c.use.in_(uses),
            _STD_TPL_TBL.c.isPublished == sa.false(),
            ~referenced.exists(),
        )
    )


def upgrade() -> None:
    bind = op.get_bind()
    _set_use_constraint(_NEW_USES + _PLAN_USES + _RETIRED_USES)

    for use, body in _BODIES.items():
        has_row = bind.execute(
            sa.select(_STD_TPL_TBL.c.id).where(_STD_TPL_TBL.c.use == use).limit(1)
        ).first()
        if has_row:
            continue
        bind.execute(
            postgresql.insert(_STD_TPL_TBL)
            .values(
                id=uuid4(),
                use=use,
                version=1,
                name=f"ez_{use.lower()}_v1",
                language="en",
                category="UTILITY",
                body=body,
                variables=["customerName", "gymName"],
                samples={"customerName": "Rahul Sharma", "gymName": "Iron Core Gym"},
                headerType="IMAGE",
                isPublished=False,
                createdAt=sa.func.now(),
                updatedAt=sa.func.now(),
            )
            .on_conflict_do_nothing()
        )

    _delete_unused_drafts(bind, _RETIRED_USES)


def downgrade() -> None:
    bind = op.get_bind()
    _delete_unused_drafts(bind, _NEW_USES)

    old_uses = _RETIRED_USES + _PLAN_USES
    blocked = bind.execute(
        sa.select(_STD_TPL_TBL.c.id).where(_STD_TPL_TBL.c.use.not_in(old_uses)).limit(1)
    ).first()
    # Keep the wider constraint if a published or used row of a new use stays.
    if not blocked:
        _set_use_constraint(old_uses)
