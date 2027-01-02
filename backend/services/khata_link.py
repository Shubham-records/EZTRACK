"""Link unpaid invoices to Khata customers and classify bill categories."""

from datetime import datetime
import hashlib
import logging
from typing import Optional
from uuid import UUID

from sqlalchemy import String, cast, case, exists, func, literal, literal_column, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from models import Invoice, InvoiceLineItem, KhataCustomer, Member
from schemas.khata import normalize_khata_name, normalize_khata_phone
from services.bill_money import bill_due

logger = logging.getLogger(__name__)


def normalize_khata_name_sql(name_col):
    """Return the SQL expression matching normalize_khata_name."""
    return func.lower(
        func.btrim(
            func.regexp_replace(
                name_col,
                literal_column(r"E'\\s+'"),
                literal_column("' '"),
                literal_column("'g'"),
            )
        )
    )


def _safe_norm_phone(raw_phone: Optional[str]) -> Optional[str]:
    """Normalize a phone string or return None if empty or invalid."""
    if not raw_phone:
        return None
    try:
        return normalize_khata_phone(raw_phone)
    except ValueError:
        return None


safe_norm_phone = _safe_norm_phone


def format_bill_label(invoice_id) -> str:
    """Return a short display label for an invoice."""
    return f"INV-{str(invoice_id)[:8].upper()}"


def bill_label_sql(invoice_id_col):
    """Return a SQL expression matching format_bill_label."""
    return literal("INV-") + func.upper(func.substr(cast(invoice_id_col, String), 1, 8))


def detect_invoice_type(
    edit_reason: Optional[str],
    first_item_description: Optional[str],
    has_protein_stock: bool = False,
) -> str:
    """Return the bill type from editReason, line items, or first item text."""
    reason = (edit_reason or "").strip().lower()
    if reason.startswith(("protein", "supplement")) or has_protein_stock:
        return "Protein"
    if reason.startswith(("re-admission", "readmission")):
        return "Re-Admission"
    if reason.startswith(("new admission", "admission")):
        return "Admission"
    if reason.startswith("renewal"):
        return "Renewal"

    desc = (first_item_description or "").lower()
    if "re-admission" in desc or "readmission" in desc:
        return "Re-Admission"
    if "admission" in desc:
        return "Admission"
    if "renewal" in desc:
        return "Renewal"

    return "Other"


def ordered_lines(invoice: Invoice) -> list:
    """Return the bill lines in the same order as the SQL: createdAt, then id."""
    lines = getattr(invoice, "lineItems", None) or []

    def _key(line):
        # Read __dict__, so that an unloaded createdAt does not start a lazy load.
        created = line.__dict__.get("createdAt")
        return (created is None, created or datetime.min, str(line.__dict__.get("id") or ""))

    return sorted(lines, key=_key)


def classify_invoice_category(invoice: Invoice) -> str:
    """Return 'SUPPLEMENT' or 'MEMBER' for an Invoice."""
    lines = ordered_lines(invoice)
    has_protein = any(getattr(li, "proteinStockId", None) is not None for li in lines)
    first_desc = lines[0].description if lines else None
    inv_type = detect_invoice_type(
        getattr(invoice, "editReason", None),
        first_desc,
        has_protein_stock=has_protein,
    )
    if inv_type == "Protein" or has_protein:
        return "SUPPLEMENT"
    if inv_type in ("Admission", "Re-Admission", "Renewal"):
        return "MEMBER"
    return "MEMBER" if getattr(invoice, "memberId", None) is not None else "SUPPLEMENT"


def invoice_type_sql():
    """Return a SQL CASE expression for the bill type of Invoice."""
    reason_low = func.lower(func.btrim(func.coalesce(Invoice.editReason, "")))
    has_protein_stock = exists(
        select(literal(1)).where(
            InvoiceLineItem.invoiceId == Invoice.id,
            InvoiceLineItem.proteinStockId.isnot(None),
        )
    )
    first_desc_low = (
        select(func.lower(func.coalesce(InvoiceLineItem.description, "")))
        .where(InvoiceLineItem.invoiceId == Invoice.id)
        .order_by(InvoiceLineItem.createdAt.asc(), InvoiceLineItem.id.asc())
        .limit(1)
        .scalar_subquery()
    )

    return case(
        (
            reason_low.like("protein%")
            | reason_low.like("supplement%")
            | has_protein_stock,
            literal("Protein"),
        ),
        (
            reason_low.like("re-admission%") | reason_low.like("readmission%"),
            literal("Re-Admission"),
        ),
        (
            reason_low.like("new admission%") | reason_low.like("admission%"),
            literal("Admission"),
        ),
        (reason_low.like("renewal%"), literal("Renewal")),
        (
            first_desc_low.like("%re-admission%") | first_desc_low.like("%readmission%"),
            literal("Re-Admission"),
        ),
        (first_desc_low.like("%admission%"), literal("Admission")),
        (first_desc_low.like("%renewal%"), literal("Renewal")),
        else_=literal("Other"),
    )


def category_from_type_sql(inv_type, member_id_col):
    """Return the category SQL for a bill type column that is already computed."""
    return case(
        (inv_type == "Protein", literal("SUPPLEMENT")),
        (inv_type.in_(("Admission", "Re-Admission", "Renewal")), literal("MEMBER")),
        (member_id_col.isnot(None), literal("MEMBER")),
        else_=literal("SUPPLEMENT"),
    )


async def acquire_gym_khata_lock(db: AsyncSession, gym_id: UUID) -> None:
    """Take the gym lock that the Migration import and the bill link share.

    The lock stays until the end of the transaction. The same transaction can
    take it again, so an import does not wait for itself.
    """
    lock_key = int.from_bytes(
        hashlib.sha256(f"migration:{gym_id}".encode("utf-8")).digest()[:8],
        "big",
        signed=True,
    )
    await db.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": lock_key})


async def _link_invoice_impl(
    db: AsyncSession,
    invoice: Invoice,
    requested_khata_customer_id: Optional[UUID] = None,
) -> Optional[UUID]:
    """Match or create a KhataCustomer for an unpaid invoice and set khataCustomerId."""
    await acquire_gym_khata_lock(db, invoice.gymId)

    member: Optional[Member] = None
    if invoice.memberId is not None:
        member = (
            await db.execute(
                select(Member).where(
                    Member.id == invoice.memberId,
                    Member.gymId == invoice.gymId,
                )
            )
        ).scalars().first()

    raw_phone = invoice.customerPhone or (
        (member.Mobile or member.Whatsapp) if member is not None else None
    )
    norm_phone = _safe_norm_phone(raw_phone)

    raw_name = (invoice.customerName or "").strip() or (
        (member.Name or "").strip() if member is not None else ""
    )
    norm_name = normalize_khata_name(raw_name)
    display_name = raw_name or "Walk-in customer"

    matched: Optional[KhataCustomer] = None

    # 0. Use the requested Khata customer if name matches and phones do not clash.
    if requested_khata_customer_id is not None:
        cand = (
            await db.execute(
                select(KhataCustomer)
                .where(
                    KhataCustomer.id == requested_khata_customer_id,
                    KhataCustomer.gymId == invoice.gymId,
                    KhataCustomer.isDeleted == False,
                )
                .with_for_update(key_share=True)
            )
        ).scalars().first()
        if cand is not None:
            cand_norm_name = normalize_khata_name(cand.name)
            cand_phone = _safe_norm_phone(cand.phone)
            name_ok = bool(norm_name) and cand_norm_name == norm_name
            phone_ok = not (norm_phone and cand_phone and norm_phone != cand_phone)
            if name_ok and phone_ok:
                matched = cand
                if cand.phone is None and norm_phone:
                    conflict_id = (
                        await db.execute(
                            select(KhataCustomer.id).where(
                                KhataCustomer.gymId == invoice.gymId,
                                KhataCustomer.isDeleted == False,
                                KhataCustomer.phone == norm_phone,
                                normalize_khata_name_sql(KhataCustomer.name) == norm_name,
                                KhataCustomer.id != cand.id,
                            )
                        )
                    ).scalar_one_or_none()
                    if conflict_id is None:
                        cand.phone = norm_phone
                if invoice.memberId is not None and cand.memberId is None:
                    cand.memberId = invoice.memberId

    # 1. Match by memberId in the same gym.
    if matched is None and invoice.memberId is not None:
        matched = (
            await db.execute(
                select(KhataCustomer)
                .where(
                    KhataCustomer.gymId == invoice.gymId,
                    KhataCustomer.isDeleted == False,
                    KhataCustomer.memberId == invoice.memberId,
                )
                .order_by(KhataCustomer.createdAt.asc(), KhataCustomer.id.asc())
                # Lock the row, so that a delete cannot hide this due.
                .with_for_update(key_share=True)
            )
        ).scalars().first()

    # 2. Match by normalized phone and normalized name if unique and not linked to another member.
    if matched is None and norm_phone and norm_name:
        p_matches = (
            await db.execute(
                select(KhataCustomer).where(
                    KhataCustomer.gymId == invoice.gymId,
                    KhataCustomer.isDeleted == False,
                    KhataCustomer.phone == norm_phone,
                    normalize_khata_name_sql(KhataCustomer.name) == norm_name,
                )
                .with_for_update(key_share=True)
            )
        ).scalars().all()
        if len(p_matches) == 1:
            cand = p_matches[0]
            if (
                invoice.memberId is None
                or cand.memberId is None
                or cand.memberId == invoice.memberId
            ):
                matched = cand
                if invoice.memberId is not None and cand.memberId is None:
                    cand.memberId = invoice.memberId

    # 3. Match by normalized name when the bill has no phone.
    if matched is None and not norm_phone and norm_name:
        n_matches = (
            await db.execute(
                select(KhataCustomer).where(
                    KhataCustomer.gymId == invoice.gymId,
                    KhataCustomer.isDeleted == False,
                    normalize_khata_name_sql(KhataCustomer.name) == norm_name,
                )
                .with_for_update(key_share=True)
            )
        ).scalars().all()
        if len(n_matches) == 1 and n_matches[0].phone is None:
            cand = n_matches[0]
            if (
                invoice.memberId is None
                or cand.memberId is None
                or cand.memberId == invoice.memberId
            ):
                matched = cand
                if invoice.memberId is not None and cand.memberId is None:
                    cand.memberId = invoice.memberId

    # 4. Create a new KhataCustomer when none matches.
    if matched is None:
        insert_phone = norm_phone
        if insert_phone:
            name_phone_in_use = (
                await db.execute(
                    select(KhataCustomer.id).where(
                        KhataCustomer.gymId == invoice.gymId,
                        KhataCustomer.isDeleted == False,
                        KhataCustomer.phone == insert_phone,
                        normalize_khata_name_sql(KhataCustomer.name)
                        == normalize_khata_name(display_name),
                    )
                )
            ).scalar_one_or_none()
            if name_phone_in_use is not None:
                insert_phone = None

        matched = KhataCustomer(
            gymId=invoice.gymId,
            name=display_name,
            phone=insert_phone,
            memberId=invoice.memberId,
            isDeleted=False,
        )
        db.add(matched)
        await db.flush()

    invoice.khataCustomerId = matched.id
    await db.flush()
    return matched.id


async def link_invoice_to_khata(
    db: AsyncSession,
    invoice: Optional[Invoice],
    requested_khata_customer_id: Optional[UUID] = None,
) -> Optional[UUID]:
    """Link an unpaid invoice to a KhataCustomer inside a savepoint.

    Logs errors and lets the bill save if linking fails.
    """
    if invoice is None or getattr(invoice, "isDeleted", False):
        return None
    if getattr(invoice, "khataCustomerId", None) is not None:
        return invoice.khataCustomerId

    if bill_due(invoice) <= 0:
        return None

    # Flush first, and keep the id. A rollback expires the changed objects.
    await db.flush()
    invoice_id = invoice.id

    try:
        async with db.begin_nested():
            if requested_khata_customer_id is not None:
                return await _link_invoice_impl(db, invoice, requested_khata_customer_id)
            return await _link_invoice_impl(db, invoice)
    except Exception:
        logger.exception("Failed to link invoice %s to Khata; keeping bill", invoice_id)
        # Load the bill again, so that the caller can read it.
        await db.refresh(invoice)
        return None
