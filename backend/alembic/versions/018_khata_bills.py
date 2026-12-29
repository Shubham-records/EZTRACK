"""Add KhataEntry.category, Invoice.khataCustomerId, and unpaid bill backfill.

Revision ID: 018_khata_bills
Revises: 017_khata_migration
"""
import re
from typing import Optional
from uuid import uuid4

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

from services.bill_money import bill_due_sql

revision = "018_khata_bills"
down_revision = "017_khata_migration"
branch_labels = None
depends_on = None

_INVOICE_TBL = sa.table(
    "Invoice",
    sa.column("id", postgresql.UUID(as_uuid=True)),
    sa.column("gymId", postgresql.UUID(as_uuid=True)),
    sa.column("memberId", postgresql.UUID(as_uuid=True)),
    sa.column("customerName", sa.String()),
    sa.column("customerPhone", sa.String()),
    sa.column("total", sa.Numeric(12, 2)),
    sa.column("paidAmount", sa.Numeric(12, 2)),
    sa.column("status", sa.String()),
    sa.column("invoiceDate", sa.Date()),
    sa.column("createdAt", sa.DateTime(timezone=True)),
    sa.column("isDeleted", sa.Boolean()),
    sa.column("khataCustomerId", postgresql.UUID(as_uuid=True)),
)

_MEMBER_TBL = sa.table(
    "Member",
    sa.column("id", postgresql.UUID(as_uuid=True)),
    sa.column("gymId", postgresql.UUID(as_uuid=True)),
    sa.column("Name", sa.String()),
    sa.column("Mobile", sa.String()),
    sa.column("Whatsapp", sa.String()),
)

_KHATA_CUSTOMER_TBL = sa.table(
    "KhataCustomer",
    sa.column("id", postgresql.UUID(as_uuid=True)),
    sa.column("gymId", postgresql.UUID(as_uuid=True)),
    sa.column("name", sa.String()),
    sa.column("phone", sa.String()),
    sa.column("memberId", postgresql.UUID(as_uuid=True)),
    sa.column("isDeleted", sa.Boolean()),
    sa.column("createdAt", sa.DateTime(timezone=True)),
    sa.column("updatedAt", sa.DateTime(timezone=True)),
)


def _existing_columns(bind, table_name: str) -> set[str]:
    return {col["name"] for col in sa.inspect(bind).get_columns(table_name)}


def _existing_indexes(bind, table_name: str) -> set[str]:
    return {idx["name"] for idx in sa.inspect(bind).get_indexes(table_name)}


def _existing_checks(bind, table_name: str) -> set[str]:
    return {ck["name"] for ck in sa.inspect(bind).get_check_constraints(table_name)}


def _existing_fks(bind, table_name: str) -> set[str]:
    return {fk["name"] for fk in sa.inspect(bind).get_foreign_keys(table_name) if fk.get("name")}


def _normalize_phone(value: Optional[str]) -> Optional[str]:
    """Normalize a phone string to E.164 or return None when invalid."""
    if value is None or isinstance(value, bool):
        return None
    raw = str(value).strip()
    if not raw or not re.fullmatch(r"[\d\s+\-().]+", raw):
        return None
    cleaned = re.sub(r"[\s\-().]", "", raw)
    if not cleaned or "+" in cleaned[1:]:
        return None
    if cleaned.startswith("+"):
        if not re.fullmatch(r"\+[1-9]\d{6,14}", cleaned):
            return None
        if cleaned.startswith("+91") and (len(cleaned) != 13 or cleaned[3] == "0"):
            return None
        return cleaned
    if len(cleaned) == 11 and cleaned.startswith("0"):
        cleaned = cleaned[1:]
    if len(cleaned) == 10 and cleaned[0] != "0":
        return "+91" + cleaned
    if len(cleaned) == 12 and cleaned.startswith("91") and cleaned[2] != "0":
        return "+" + cleaned
    return None


def _norm_name(value: Optional[str]) -> str:
    """Trim and lowercase a name for matching."""
    if not value:
        return ""
    return str(value).strip().lower()


def _backfill_unpaid_invoices(bind) -> None:
    """Link unpaid, active, unlinked invoices to KhataCustomer rows."""
    invoices = bind.execute(
        sa.select(
            _INVOICE_TBL.c.id,
            _INVOICE_TBL.c.gymId,
            _INVOICE_TBL.c.memberId,
            _INVOICE_TBL.c.customerName,
            _INVOICE_TBL.c.customerPhone,
        )
        .where(
            _INVOICE_TBL.c.isDeleted == sa.false(),
            _INVOICE_TBL.c.khataCustomerId.is_(None),
            bill_due_sql(
                _INVOICE_TBL.c.total, _INVOICE_TBL.c.paidAmount, _INVOICE_TBL.c.status
            ) > 0,
        )
        .order_by(
            _INVOICE_TBL.c.gymId.asc(),
            _INVOICE_TBL.c.invoiceDate.asc(),
            _INVOICE_TBL.c.createdAt.asc(),
            _INVOICE_TBL.c.id.asc(),
        )
    ).all()
    if not invoices:
        return

    gym_ids = list({row.gymId for row in invoices})
    member_ids = list({row.memberId for row in invoices if row.memberId is not None})

    members_by_key: dict[tuple, dict] = {}
    if member_ids:
        member_rows = bind.execute(
            sa.select(
                _MEMBER_TBL.c.id,
                _MEMBER_TBL.c.gymId,
                _MEMBER_TBL.c.Name,
                _MEMBER_TBL.c.Mobile,
                _MEMBER_TBL.c.Whatsapp,
            ).where(
                _MEMBER_TBL.c.gymId.in_(gym_ids),
                _MEMBER_TBL.c.id.in_(member_ids),
            )
        ).all()
        for m in member_rows:
            members_by_key[(m.gymId, m.id)] = {
                "Name": m.Name,
                "Mobile": m.Mobile,
                "Whatsapp": m.Whatsapp,
            }

    existing_customers = bind.execute(
        sa.select(
            _KHATA_CUSTOMER_TBL.c.id,
            _KHATA_CUSTOMER_TBL.c.gymId,
            _KHATA_CUSTOMER_TBL.c.name,
            _KHATA_CUSTOMER_TBL.c.phone,
            _KHATA_CUSTOMER_TBL.c.memberId,
        )
        .where(
            _KHATA_CUSTOMER_TBL.c.gymId.in_(gym_ids),
            _KHATA_CUSTOMER_TBL.c.isDeleted == sa.false(),
        )
        .order_by(_KHATA_CUSTOMER_TBL.c.id.asc())
    ).all()

    by_member: dict[tuple, list[dict]] = {}
    by_phone: dict[tuple, list[dict]] = {}
    by_name: dict[tuple, list[dict]] = {}

    def _index_customer(entry: dict) -> None:
        gid = entry["gymId"]
        if entry["memberId"] is not None:
            by_member.setdefault((gid, entry["memberId"]), []).append(entry)
        if entry["phone"]:
            by_phone.setdefault((gid, entry["phone"]), []).append(entry)
        norm = _norm_name(entry["name"])
        if norm:
            by_name.setdefault((gid, norm), []).append(entry)

    for c in existing_customers:
        _index_customer({
            "id": c.id,
            "gymId": c.gymId,
            "name": c.name,
            "phone": c.phone,
            "memberId": c.memberId,
        })

    for inv in invoices:
        gid = inv.gymId
        member = members_by_key.get((gid, inv.memberId)) if inv.memberId is not None else None

        raw_phone = inv.customerPhone or (
            (member["Mobile"] or member["Whatsapp"]) if member else None
        )
        norm_phone = _normalize_phone(raw_phone)

        raw_name = (inv.customerName or "").strip() or (
            (member["Name"] or "").strip() if member else ""
        )
        norm_name = _norm_name(raw_name)
        display_name = raw_name or "Walk-in customer"

        matched = None

        # 1. Match by memberId in the same gym.
        if inv.memberId is not None:
            m_hits = by_member.get((gid, inv.memberId), [])
            if m_hits:
                matched = m_hits[0]

        # 2. Match by normalized phone if unique and not bound to another member.
        if matched is None and norm_phone:
            p_hits = by_phone.get((gid, norm_phone), [])
            if len(p_hits) == 1:
                cand = p_hits[0]
                if inv.memberId is None or cand["memberId"] is None or cand["memberId"] == inv.memberId:
                    matched = cand
                    if inv.memberId is not None and cand["memberId"] is None:
                        bind.execute(
                            sa.update(_KHATA_CUSTOMER_TBL)
                            .where(
                                _KHATA_CUSTOMER_TBL.c.id == cand["id"],
                                _KHATA_CUSTOMER_TBL.c.gymId == gid,
                                _KHATA_CUSTOMER_TBL.c.memberId.is_(None),
                            )
                            .values(memberId=inv.memberId)
                        )
                        cand["memberId"] = inv.memberId
                        by_member.setdefault((gid, inv.memberId), []).append(cand)

        # 3. Match by trimmed, lowercase name when bill has no phone.
        if matched is None and not norm_phone and norm_name:
            n_hits = by_name.get((gid, norm_name), [])
            if len(n_hits) == 1 and n_hits[0]["phone"] is None:
                cand = n_hits[0]
                if inv.memberId is None or cand["memberId"] is None or cand["memberId"] == inv.memberId:
                    matched = cand
                    if inv.memberId is not None and cand["memberId"] is None:
                        bind.execute(
                            sa.update(_KHATA_CUSTOMER_TBL)
                            .where(
                                _KHATA_CUSTOMER_TBL.c.id == cand["id"],
                                _KHATA_CUSTOMER_TBL.c.gymId == gid,
                                _KHATA_CUSTOMER_TBL.c.memberId.is_(None),
                            )
                            .values(memberId=inv.memberId)
                        )
                        cand["memberId"] = inv.memberId
                        by_member.setdefault((gid, inv.memberId), []).append(cand)

        # 4. Create a new customer when no match exists.
        if matched is None:
            insert_phone = None if (norm_phone and by_phone.get((gid, norm_phone))) else norm_phone
            new_cid = uuid4()
            bind.execute(
                sa.insert(_KHATA_CUSTOMER_TBL).values(
                    id=new_cid,
                    gymId=gid,
                    name=display_name,
                    phone=insert_phone,
                    memberId=inv.memberId,
                    isDeleted=False,
                    createdAt=sa.func.now(),
                    updatedAt=sa.func.now(),
                )
            )
            matched = {
                "id": new_cid,
                "gymId": gid,
                "name": display_name,
                "phone": insert_phone,
                "memberId": inv.memberId,
            }
            _index_customer(matched)

        bind.execute(
            sa.update(_INVOICE_TBL)
            .where(
                _INVOICE_TBL.c.id == inv.id,
                _INVOICE_TBL.c.gymId == gid,
            )
            .values(khataCustomerId=matched["id"])
        )


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)

    if insp.has_table("KhataEntry"):
        cols = _existing_columns(bind, "KhataEntry")
        if "category" not in cols:
            op.add_column(
                "KhataEntry",
                sa.Column(
                    "category",
                    sa.String(),
                    server_default=sa.text("'SUPPLEMENT'"),
                    nullable=False,
                ),
            )
        if "ck_khata_entry_category" not in _existing_checks(bind, "KhataEntry"):
            op.create_check_constraint(
                "ck_khata_entry_category",
                "KhataEntry",
                "category IN ('SUPPLEMENT', 'MEMBER')",
            )

    if insp.has_table("Invoice"):
        cols = _existing_columns(bind, "Invoice")
        if "khataCustomerId" not in cols:
            op.add_column(
                "Invoice",
                sa.Column("khataCustomerId", postgresql.UUID(as_uuid=True), nullable=True),
            )
        if "fk_invoice_khata_customer" not in _existing_fks(bind, "Invoice") and insp.has_table("KhataCustomer"):
            op.create_foreign_key(
                "fk_invoice_khata_customer",
                "Invoice",
                "KhataCustomer",
                ["khataCustomerId"],
                ["id"],
                ondelete="SET NULL",
            )
        if "ix_invoice_gym_khata_customer" not in _existing_indexes(bind, "Invoice"):
            op.create_index(
                "ix_invoice_gym_khata_customer",
                "Invoice",
                ["gymId", "khataCustomerId"],
            )

    if insp.has_table("Invoice") and insp.has_table("KhataCustomer") and insp.has_table("Member"):
        _backfill_unpaid_invoices(bind)


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)

    if insp.has_table("Invoice"):
        if "ix_invoice_gym_khata_customer" in _existing_indexes(bind, "Invoice"):
            op.drop_index("ix_invoice_gym_khata_customer", table_name="Invoice")
        if "fk_invoice_khata_customer" in _existing_fks(bind, "Invoice"):
            op.drop_constraint("fk_invoice_khata_customer", "Invoice", type_="foreignkey")
        if "khataCustomerId" in _existing_columns(bind, "Invoice"):
            op.drop_column("Invoice", "khataCustomerId")

    if insp.has_table("KhataEntry"):
        if "ck_khata_entry_category" in _existing_checks(bind, "KhataEntry"):
            op.drop_constraint("ck_khata_entry_category", "KhataEntry", type_="check")
        if "category" in _existing_columns(bind, "KhataEntry"):
            op.drop_column("KhataEntry", "category")
