from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
import logging
import re
from typing import Literal, Optional
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, status
from sqlalchemy import (
    Date,
    DateTime,
    Integer,
    Numeric,
    String,
    Text,
    and_,
    case,
    cast,
    func,
    literal,
    literal_column,
    or_,
    outerjoin,
    union_all,
    update,
)
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.orm import selectinload

from core.audit_utils import log_audit
from core.database import get_async_db
from core.dependencies import get_caller_role, get_current_gym, require_owner_or_manager
from core.idempotency import IdempotentRoute
from models import Gym, Invoice, KhataCustomer, KhataEntry, KhataSale, Member, PaymentEvent
from schemas.khata import (
    AppliedBillInfo,
    KhataCustomerCreate,
    KhataCustomerListResponse,
    KhataCustomerResponse,
    KhataCustomerSearchItem,
    KhataCustomerSearchResponse,
    KhataCustomerUpdate,
    KhataEntryCreate,
    KhataEntryListResponse,
    KhataEntryResponse,
    KhataEntryUpdate,
    KhataSaleItemResponse,
    KhataSaleListResponse,
    KhataSaleResponse,
    normalize_khata_name,
    normalize_khata_phone,
    today_ist,
)
from services.bill_money import bill_due, bill_due_sql, bill_paid_sql
from services.invoice_service import process_invoice_payment
from services.khata_link import (
    bill_label_sql,
    category_from_type_sql,
    classify_invoice_category,
    detect_invoice_type,
    format_bill_label,
    invoice_type_sql,
    normalize_khata_name_sql,
    ordered_lines,
    safe_norm_phone,
)

logger = logging.getLogger(__name__)
router = APIRouter(route_class=IdempotentRoute)

_ZERO = Decimal("0.00")
_TWO_PLACES = Decimal("0.01")
_MONEY_TYPE = Numeric(12, 2)
_VALID_BILL_PAY_MODES = frozenset({"CASH", "UPI", "CARD", "BANK"})
_SEARCH_SOURCE_PRIORITY = {"KHATA": 0, "MEMBER": 1, "BILL": 2}
_SEARCH_SOURCE_LIMIT = 25
_SEARCH_MAX_RESULTS = 10


def _quantize(value) -> Decimal:
    """Return a 2-decimal Decimal without float math."""
    if value is None:
        return _ZERO
    dec = value if isinstance(value, Decimal) else Decimal(str(value))
    return dec.quantize(_TWO_PLACES, rounding=ROUND_HALF_UP)


def _parse_uuid(raw_id: str, label: str = "Record") -> UUID:
    """Parse a UUID string or raise 404 when invalid."""
    try:
        return UUID(str(raw_id))
    except (ValueError, TypeError):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"{label} not found")


def _normalize_customer_phone(raw_phone: Optional[str]) -> Optional[str]:
    """Validate and normalize a Khata customer phone."""
    try:
        return normalize_khata_phone(raw_phone)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        )


def _escape_like(text: str) -> str:
    """Escape LIKE wildcard characters."""
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _phone_digits_sql(phone_col):
    """Strip non-digits from a phone column in SQL."""
    return func.regexp_replace(
        phone_col,
        literal_column("'[^0-9]'"),
        literal_column("''"),
        literal_column("'g'"),
    )


def _phone_search_cond(phone_col, digits: str):
    """Match phone digits containing the query digits."""
    pd = _phone_digits_sql(phone_col)
    clauses = [pd.like(f"%{digits}%", escape="\\")]
    if len(digits) > 10 and digits.startswith("91") and digits[2] != "0":
        clauses.append(pd.like(f"%{digits[2:]}%", escape="\\"))
    return and_(phone_col.isnot(None), or_(*clauses))


async def _get_active_customer(
    db: AsyncSession, gym_id: UUID, customer_id: UUID, for_update: bool = False
) -> KhataCustomer:
    """Load an active KhataCustomer for this gym or raise 404."""
    stmt = select(KhataCustomer).where(
        KhataCustomer.id == customer_id,
        KhataCustomer.gymId == gym_id,
        KhataCustomer.isDeleted == False,
    )
    if for_update:
        stmt = stmt.with_for_update()
    res = await db.execute(stmt)
    customer = res.scalars().first()
    if not customer:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Customer not found")
    return customer


def _build_entry_agg_subquery(gym_id: UUID):
    """Aggregate active KhataEntry balances, counts, and last dates per customer."""
    signed_amt = case(
        (KhataEntry.entryType == "GAVE", KhataEntry.amount),
        else_=-KhataEntry.amount,
    )
    return (
        select(
            KhataEntry.customerId.label("customer_id"),
            func.coalesce(
                func.sum(case((KhataEntry.category == "SUPPLEMENT", signed_amt), else_=_ZERO)),
                _ZERO,
            ).label("supp_bal"),
            func.coalesce(
                func.sum(case((KhataEntry.category == "MEMBER", signed_amt), else_=_ZERO)),
                _ZERO,
            ).label("memb_bal"),
            func.count(KhataEntry.id)
            .filter(KhataEntry.category == "SUPPLEMENT")
            .label("supp_cnt"),
            func.count(KhataEntry.id)
            .filter(KhataEntry.category == "MEMBER")
            .label("memb_cnt"),
            func.max(KhataEntry.entryDate)
            .filter(KhataEntry.category == "SUPPLEMENT")
            .label("supp_last_date"),
            func.max(KhataEntry.entryDate)
            .filter(KhataEntry.category == "MEMBER")
            .label("memb_last_date"),
            func.max(KhataEntry.createdAt)
            .filter(KhataEntry.category == "SUPPLEMENT")
            .label("supp_last_ts"),
            func.max(KhataEntry.createdAt)
            .filter(KhataEntry.category == "MEMBER")
            .label("memb_last_ts"),
            func.max(KhataEntry.entryDate).label("all_last_date"),
            func.max(KhataEntry.createdAt).label("all_last_ts"),
        )
        .where(
            KhataEntry.gymId == gym_id,
            KhataEntry.isDeleted == False,
        )
        .group_by(KhataEntry.customerId)
        .subquery()
    )


def _bill_rows_cte(gym_id: UUID, customer_id: Optional[UUID] = None):
    """One row for each active linked bill, with its type and category.

    The CTE is MATERIALIZED, so SQL computes the type one time for each bill.
    """
    filters = [
        Invoice.gymId == gym_id,
        Invoice.khataCustomerId.isnot(None),
        Invoice.isDeleted == False,
    ]
    if customer_id is not None:
        filters.append(Invoice.khataCustomerId == customer_id)

    typed = (
        select(
            Invoice.id.label("id"),
            Invoice.khataCustomerId.label("customer_id"),
            Invoice.memberId.label("member_id"),
            Invoice.total.label("total"),
            bill_paid_sql(Invoice.total, Invoice.paidAmount, Invoice.status).label("paid"),
            bill_due_sql(Invoice.total, Invoice.paidAmount, Invoice.status).label("due"),
            func.coalesce(
                Invoice.invoiceDate,
                cast(func.timezone("Asia/Kolkata", Invoice.createdAt), Date),
            ).label("bill_date"),
            Invoice.createdAt.label("created_at"),
            func.coalesce(Invoice.updatedAt, Invoice.createdAt).label("updated_at"),
            Invoice.editReason.label("edit_reason"),
            Invoice.paymentMode.label("payment_mode"),
            Invoice.lastEditedBy.label("created_by"),
            invoice_type_sql().label("bill_type"),
        )
        .where(*filters)
        # OFFSET 0 stops Postgres from copying the type SQL into the outer query.
        .offset(0)
        .subquery()
    )
    return (
        select(
            typed,
            category_from_type_sql(typed.c.bill_type, typed.c.member_id).label("category"),
        )
        .cte("khata_bill_rows")
        .prefix_with("MATERIALIZED")
    )


def _build_bill_agg_subquery(gym_id: UUID, customer_id: Optional[UUID] = None):
    """Aggregate active linked Invoice balances, counts, and last activity per customer."""
    bills = _bill_rows_cte(gym_id, customer_id)
    pe_date_ist = cast(func.timezone("Asia/Kolkata", PaymentEvent.createdAt), Date)

    pe_agg = (
        select(
            PaymentEvent.invoiceId.label("invoice_id"),
            func.max(pe_date_ist).label("last_pay_date"),
            func.max(PaymentEvent.createdAt).label("last_pay_ts"),
        )
        .join(bills, bills.c.id == PaymentEvent.invoiceId)
        .group_by(PaymentEvent.invoiceId)
        .subquery()
    )

    inv_activity_date = case(
        (
            and_(bills.c.paid > _ZERO, pe_agg.c.last_pay_date.isnot(None)),
            func.greatest(bills.c.bill_date, pe_agg.c.last_pay_date),
        ),
        else_=bills.c.bill_date,
    )
    inv_activity_ts = case(
        (
            and_(bills.c.paid > _ZERO, pe_agg.c.last_pay_ts.isnot(None)),
            func.greatest(bills.c.created_at, pe_agg.c.last_pay_ts),
        ),
        else_=bills.c.created_at,
    )
    is_supp = bills.c.category == "SUPPLEMENT"
    is_memb = bills.c.category == "MEMBER"

    return (
        select(
            bills.c.customer_id.label("customer_id"),
            func.coalesce(func.sum(case((is_supp, bills.c.due), else_=_ZERO)), _ZERO).label("supp_bal"),
            func.coalesce(func.sum(case((is_memb, bills.c.due), else_=_ZERO)), _ZERO).label("memb_bal"),
            func.coalesce(func.sum(bills.c.due), _ZERO).label("open_bill_bal"),
            func.count(bills.c.id).filter(is_supp).label("supp_cnt"),
            func.count(bills.c.id).filter(is_memb).label("memb_cnt"),
            func.max(inv_activity_date).filter(is_supp).label("supp_last_date"),
            func.max(inv_activity_date).filter(is_memb).label("memb_last_date"),
            func.max(inv_activity_ts).filter(is_supp).label("supp_last_ts"),
            func.max(inv_activity_ts).filter(is_memb).label("memb_last_ts"),
            func.max(inv_activity_date).label("all_last_date"),
            func.max(inv_activity_ts).label("all_last_ts"),
        )
        .select_from(outerjoin(bills, pe_agg, bills.c.id == pe_agg.c.invoice_id))
        .group_by(bills.c.customer_id)
        .subquery()
    )


async def _get_customer_summary(
    db: AsyncSession,
    gym_id: UUID,
    customer_id: UUID,
    category: Literal["all", "supplement", "member"] = "all",
) -> dict:
    """Compute category balances, open bill balance, and last date for one customer."""
    entry_agg = _build_entry_agg_subquery(gym_id)
    bill_agg = _build_bill_agg_subquery(gym_id, customer_id=customer_id)

    base_join = outerjoin(
        outerjoin(KhataCustomer, entry_agg, KhataCustomer.id == entry_agg.c.customer_id),
        bill_agg,
        KhataCustomer.id == bill_agg.c.customer_id,
    )
    supp_bal_col = func.coalesce(entry_agg.c.supp_bal, _ZERO) + func.coalesce(bill_agg.c.supp_bal, _ZERO)
    memb_bal_col = func.coalesce(entry_agg.c.memb_bal, _ZERO) + func.coalesce(bill_agg.c.memb_bal, _ZERO)
    if category == "supplement":
        last_date_col = func.greatest(entry_agg.c.supp_last_date, bill_agg.c.supp_last_date)
    elif category == "member":
        last_date_col = func.greatest(entry_agg.c.memb_last_date, bill_agg.c.memb_last_date)
    else:
        last_date_col = func.greatest(entry_agg.c.all_last_date, bill_agg.c.all_last_date)

    stmt = (
        select(
            supp_bal_col.label("supp_bal"),
            memb_bal_col.label("memb_bal"),
            func.coalesce(bill_agg.c.open_bill_bal, _ZERO).label("open_bill_bal"),
            last_date_col.label("last_entry_date"),
        )
        .select_from(base_join)
        .where(
            KhataCustomer.id == customer_id,
            KhataCustomer.gymId == gym_id,
            KhataCustomer.isDeleted == False,
        )
    )
    row = (await db.execute(stmt)).first()
    supp_bal = _quantize(row.supp_bal if row else _ZERO)
    memb_bal = _quantize(row.memb_bal if row else _ZERO)
    open_bill_bal = _quantize(row.open_bill_bal if row else _ZERO)
    if category == "supplement":
        active_bal = supp_bal
    elif category == "member":
        active_bal = memb_bal
    else:
        active_bal = _quantize(supp_bal + memb_bal)

    return {
        "balance": active_bal,
        "supplementBalance": supp_bal,
        "memberBalance": memb_bal,
        "openBillBalance": open_bill_bal,
        "lastEntryDate": row.last_entry_date if row else None,
    }


async def _ensure_unique_phone(
    db: AsyncSession,
    gym_id: UUID,
    name: Optional[str],
    phone: Optional[str],
    exclude_customer_id: Optional[UUID] = None,
) -> None:
    """Raise 409 if another active customer in the same gym has this name and phone."""
    norm_name = normalize_khata_name(name)
    if not phone or not norm_name:
        return
    stmt = select(KhataCustomer.id).where(
        KhataCustomer.gymId == gym_id,
        KhataCustomer.phone == phone,
        normalize_khata_name_sql(KhataCustomer.name) == norm_name,
        KhataCustomer.isDeleted == False,
    )
    if exclude_customer_id is not None:
        stmt = stmt.where(KhataCustomer.id != exclude_customer_id)
    existing = (await db.execute(stmt)).scalars().first()
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="A customer with this name and phone already exists.",
        )


async def _validate_member_id(
    db: AsyncSession, gym_id: UUID, member_id: Optional[str]
) -> Optional[UUID]:
    """Verify optional memberId belongs to this gym."""
    if member_id is None:
        return None
    member_uuid = _parse_uuid(member_id, "Member")
    res = await db.execute(
        select(Member.id).where(
            Member.id == member_uuid,
            Member.gymId == gym_id,
            Member.isDeleted == False,
        )
    )
    if res.scalar_one_or_none() is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Member not found")
    return member_uuid


def _map_customer(
    customer: KhataCustomer,
    balance: Decimal = _ZERO,
    last_entry_date=None,
    supplement_balance: Decimal = _ZERO,
    member_balance: Decimal = _ZERO,
) -> KhataCustomerResponse:
    return KhataCustomerResponse(
        id=str(customer.id),
        name=customer.name,
        phone=customer.phone,
        notes=customer.notes,
        memberId=str(customer.memberId) if customer.memberId else None,
        balance=_quantize(balance),
        supplementBalance=_quantize(supplement_balance),
        memberBalance=_quantize(member_balance),
        lastEntryDate=last_entry_date,
        createdAt=customer.createdAt,
        updatedAt=customer.updatedAt,
    )


def _map_entry(
    entry: KhataEntry,
    running_balance: Optional[Decimal] = None,
    applied_to_bills: Optional[list[AppliedBillInfo]] = None,
) -> KhataEntryResponse:
    return KhataEntryResponse(
        id=str(entry.id),
        customerId=str(entry.customerId),
        entryType=entry.entryType,
        amount=_quantize(entry.amount),
        entryDate=entry.entryDate,
        note=entry.note,
        paymentMode=entry.paymentMode,
        source=entry.source,
        category=getattr(entry, "category", "SUPPLEMENT") or "SUPPLEMENT",
        appliedToBills=applied_to_bills,
        createdBy=entry.createdBy,
        runningBalance=_quantize(running_balance) if running_balance is not None else None,
        createdAt=entry.createdAt,
        updatedAt=entry.updatedAt,
    )


@router.get("/customer-search", response_model=KhataCustomerSearchResponse)
async def search_customers_for_bill(
    q: str = "",
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _caller: tuple = Depends(get_caller_role),
):
    """Search Khata customers, gym members, and earlier bills for bill entry."""
    trimmed = (q or "").strip()
    if len(trimmed) > 50:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Search query must be 50 characters or fewer.",
        )
    if len(trimmed) < 2:
        return KhataCustomerSearchResponse(data=[])

    digits = re.sub(r"\D", "", trimmed)
    is_phone_search = bool(re.fullmatch(r"[\d\s+\-]+", trimmed)) and len(digits) >= 4
    if is_phone_search and len(digits) == 11 and digits.startswith("0"):
        digits = digits[1:]

    norm_q = normalize_khata_name(trimmed)
    prefix_pat = f"{_escape_like(norm_q)}%"
    contains_pat = f"%{_escape_like(norm_q)}%"

    # 1. Khata customers with total balance across all categories.
    entry_agg = _build_entry_agg_subquery(current_gym.id)
    bill_agg = _build_bill_agg_subquery(current_gym.id)
    khata_join = outerjoin(
        outerjoin(KhataCustomer, entry_agg, KhataCustomer.id == entry_agg.c.customer_id),
        bill_agg,
        KhataCustomer.id == bill_agg.c.customer_id,
    )
    total_bal_col = (
        func.coalesce(entry_agg.c.supp_bal, _ZERO)
        + func.coalesce(entry_agg.c.memb_bal, _ZERO)
        + func.coalesce(bill_agg.c.supp_bal, _ZERO)
        + func.coalesce(bill_agg.c.memb_bal, _ZERO)
    )
    kc_norm = normalize_khata_name_sql(KhataCustomer.name)
    kc_filters = [
        KhataCustomer.gymId == current_gym.id,
        KhataCustomer.isDeleted == False,
        func.btrim(KhataCustomer.name) != "",
    ]
    if is_phone_search:
        kc_filters.append(_phone_search_cond(KhataCustomer.phone, digits))
    else:
        kc_filters.append(kc_norm.like(contains_pat, escape="\\"))

    kc_stmt = (
        select(
            KhataCustomer.id.label("id"),
            KhataCustomer.memberId.label("member_id"),
            KhataCustomer.name.label("name"),
            KhataCustomer.phone.label("phone"),
            total_bal_col.label("due"),
            kc_norm.label("norm_name"),
        )
        .select_from(khata_join)
        .where(*kc_filters)
        .order_by(
            case((kc_norm.like(prefix_pat, escape="\\"), 0), else_=1).asc(),
            kc_norm.asc(),
            KhataCustomer.id.asc(),
        )
        .limit(_SEARCH_SOURCE_LIMIT)
    )

    # 2. Gym members.
    member_phone_col = func.coalesce(
        func.nullif(Member.Mobile, ""),
        func.nullif(Member.Whatsapp, ""),
    )
    mem_norm = normalize_khata_name_sql(Member.Name)
    mem_filters = [
        Member.gymId == current_gym.id,
        Member.isDeleted == False,
        Member.Name.isnot(None),
        func.btrim(Member.Name) != "",
    ]
    if is_phone_search:
        mem_filters.append(_phone_search_cond(member_phone_col, digits))
    else:
        mem_filters.append(mem_norm.like(contains_pat, escape="\\"))

    mem_stmt = (
        select(
            Member.id.label("id"),
            Member.Name.label("name"),
            member_phone_col.label("phone"),
            mem_norm.label("norm_name"),
        )
        .where(*mem_filters)
        .order_by(
            case((mem_norm.like(prefix_pat, escape="\\"), 0), else_=1).asc(),
            mem_norm.asc(),
            Member.id.asc(),
        )
        .limit(_SEARCH_SOURCE_LIMIT)
    )

    # 3. Earlier bills with no memberId, deduplicated by name and phone in SQL.
    inv_norm = normalize_khata_name_sql(Invoice.customerName)
    inv_filters = [
        Invoice.gymId == current_gym.id,
        Invoice.isDeleted == False,
        Invoice.memberId.is_(None),
        Invoice.customerName.isnot(None),
        func.btrim(Invoice.customerName) != "",
    ]
    if is_phone_search:
        inv_filters.append(_phone_search_cond(Invoice.customerPhone, digits))
    else:
        inv_filters.append(inv_norm.like(contains_pat, escape="\\"))

    bill_distinct = (
        select(
            inv_norm.label("norm_name"),
            Invoice.customerName.label("name"),
            Invoice.customerPhone.label("phone"),
        )
        .distinct(inv_norm, Invoice.customerPhone)
        .where(*inv_filters)
        .order_by(
            inv_norm.asc(),
            Invoice.customerPhone.asc(),
            Invoice.createdAt.desc(),
        )
        .subquery()
    )
    bill_stmt = (
        select(
            bill_distinct.c.name,
            bill_distinct.c.phone,
            bill_distinct.c.norm_name,
        )
        .order_by(
            case((bill_distinct.c.norm_name.like(prefix_pat, escape="\\"), 0), else_=1).asc(),
            bill_distinct.c.norm_name.asc(),
            bill_distinct.c.phone.asc().nulls_last(),
        )
        .limit(_SEARCH_SOURCE_LIMIT)
    )

    kc_rows = (await db.execute(kc_stmt)).all()
    mem_rows = (await db.execute(mem_stmt)).all()
    bill_rows = (await db.execute(bill_stmt)).all()

    merged: dict[tuple, tuple[str, dict]] = {}
    khata_keys: set[tuple[str, Optional[str]]] = set()

    def _add_candidate(
        source: str,
        name: str,
        raw_phone: Optional[str],
        khata_id,
        member_id,
        due_val,
    ) -> None:
        norm_name = normalize_khata_name(name)
        if not norm_name:
            return
        norm_phone = safe_norm_phone(raw_phone)
        key = (norm_name, norm_phone)
        if source == "KHATA":
            khata_keys.add(key)
            # Two saved customers can have one name and no phone. Show both.
            key = (*key, khata_id)
        elif key in khata_keys:
            return
        existing = merged.get(key)
        if (
            existing is not None
            and _SEARCH_SOURCE_PRIORITY[existing[0]] <= _SEARCH_SOURCE_PRIORITY[source]
        ):
            return
        merged[key] = (
            source,
            {
                "khataCustomerId": str(khata_id) if khata_id else None,
                "memberId": str(member_id) if member_id else None,
                "name": name.strip(),
                "phone": norm_phone,
                "due": float(_quantize(due_val)),
                "source": source,
            },
        )

    for r in kc_rows:
        _add_candidate("KHATA", r.name, r.phone, r.id, r.member_id, r.due)
    for r in mem_rows:
        _add_candidate("MEMBER", r.name, r.phone, None, r.id, _ZERO)
    for r in bill_rows:
        _add_candidate("BILL", r.name, r.phone, None, None, _ZERO)

    items = [pair[1] for pair in merged.values()]
    items.sort(
        key=lambda item: (
            0 if normalize_khata_name(item["name"]).startswith(norm_q) else 1,
            normalize_khata_name(item["name"]),
            item["phone"] or "",
        )
    )
    return KhataCustomerSearchResponse(
        data=[KhataCustomerSearchItem(**item) for item in items[:_SEARCH_MAX_RESULTS]]
    )


@router.get("/customers", response_model=KhataCustomerListResponse)
@router.get("/customers/", response_model=KhataCustomerListResponse)
async def list_customers(
    search: Optional[str] = None,
    filter: Literal["all", "get", "give", "settled"] = "all",
    category: Literal["all", "supplement", "member"] = "all",
    page: int = 1,
    page_size: int = 30,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """List Khata customers with SQL-computed balances and gym totals."""
    page = max(1, page)
    page_size = max(1, min(page_size, 100))

    entry_agg = _build_entry_agg_subquery(current_gym.id)
    bill_agg = _build_bill_agg_subquery(current_gym.id)

    base_join = outerjoin(
        outerjoin(KhataCustomer, entry_agg, KhataCustomer.id == entry_agg.c.customer_id),
        bill_agg,
        KhataCustomer.id == bill_agg.c.customer_id,
    )

    supp_balance_col = func.coalesce(entry_agg.c.supp_bal, literal(_ZERO)) + func.coalesce(
        bill_agg.c.supp_bal, literal(_ZERO)
    )
    memb_balance_col = func.coalesce(entry_agg.c.memb_bal, literal(_ZERO)) + func.coalesce(
        bill_agg.c.memb_bal, literal(_ZERO)
    )

    if category == "supplement":
        balance_col = supp_balance_col
        last_date_col = func.greatest(entry_agg.c.supp_last_date, bill_agg.c.supp_last_date)
        last_ts_col = func.greatest(entry_agg.c.supp_last_ts, bill_agg.c.supp_last_ts)
        cat_membership_cond = (
            func.coalesce(entry_agg.c.supp_cnt, 0) + func.coalesce(bill_agg.c.supp_cnt, 0)
        ) > 0
    elif category == "member":
        balance_col = memb_balance_col
        last_date_col = func.greatest(entry_agg.c.memb_last_date, bill_agg.c.memb_last_date)
        last_ts_col = func.greatest(entry_agg.c.memb_last_ts, bill_agg.c.memb_last_ts)
        cat_membership_cond = (
            func.coalesce(entry_agg.c.memb_cnt, 0) + func.coalesce(bill_agg.c.memb_cnt, 0)
        ) > 0
    else:
        balance_col = supp_balance_col + memb_balance_col
        last_date_col = func.greatest(entry_agg.c.all_last_date, bill_agg.c.all_last_date)
        last_ts_col = func.greatest(entry_agg.c.all_last_ts, bill_agg.c.all_last_ts)
        cat_membership_cond = None

    totals_conditions = [
        KhataCustomer.gymId == current_gym.id,
        KhataCustomer.isDeleted == False,
    ]
    if cat_membership_cond is not None:
        totals_conditions.append(cat_membership_cond)

    # Whole-gym totals stay independent of search, filter, and page.
    totals_stmt = (
        select(
            func.coalesce(
                func.sum(case((balance_col > _ZERO, balance_col), else_=_ZERO)),
                _ZERO,
            ).label("you_will_get"),
            func.coalesce(
                func.sum(case((balance_col < _ZERO, -balance_col), else_=_ZERO)),
                _ZERO,
            ).label("you_will_give"),
        )
        .select_from(base_join)
        .where(*totals_conditions)
    )
    totals_row = (await db.execute(totals_stmt)).first()
    you_will_get = _quantize(totals_row.you_will_get if totals_row else _ZERO)
    you_will_give = _quantize(totals_row.you_will_give if totals_row else _ZERO)

    conditions = list(totals_conditions)
    if search and search.strip():
        raw_search = search.strip()
        term = f"%{_escape_like(raw_search)}%"
        search_clauses = [
            KhataCustomer.name.ilike(term, escape="\\"),
            KhataCustomer.phone.ilike(term, escape="\\"),
        ]
        if re.fullmatch(r"[\d\s+\-]+", raw_search):
            digits = re.sub(r"\D", "", raw_search)
            if len(digits) == 11 and digits.startswith("0"):
                digits = digits[1:]
            if digits:
                phone_digits = func.regexp_replace(KhataCustomer.phone, r"[^0-9]", "", "g")
                search_clauses.append(
                    and_(
                        KhataCustomer.phone.isnot(None),
                        phone_digits.like(f"%{digits}%", escape="\\"),
                    )
                )
        conditions.append(or_(*search_clauses))

    if filter == "get":
        conditions.append(balance_col > _ZERO)
    elif filter == "give":
        conditions.append(balance_col < _ZERO)
    elif filter == "settled":
        conditions.append(balance_col == _ZERO)

    count_stmt = (
        select(func.count(KhataCustomer.id))
        .select_from(base_join)
        .where(*conditions)
    )
    total = (await db.execute(count_stmt)).scalar() or 0

    offset = (page - 1) * page_size
    list_stmt = (
        select(
            KhataCustomer,
            balance_col.label("balance"),
            supp_balance_col.label("supp_balance"),
            memb_balance_col.label("memb_balance"),
            last_date_col.label("last_entry_date"),
        )
        .select_from(base_join)
        .where(*conditions)
        .order_by(
            last_date_col.desc().nulls_last(),
            last_ts_col.desc().nulls_last(),
            KhataCustomer.createdAt.desc(),
            KhataCustomer.id.desc(),
        )
        .offset(offset)
        .limit(page_size)
    )
    rows = (await db.execute(list_stmt)).all()

    total_pages = (total + page_size - 1) // page_size if page_size > 0 else 1
    data = [
        _map_customer(
            row[0],
            row.balance,
            row.last_entry_date,
            supplement_balance=row.supp_balance,
            member_balance=row.memb_balance,
        )
        for row in rows
    ]

    return KhataCustomerListResponse(
        data=data,
        total=total,
        page=page,
        pageSize=page_size,
        totalPages=total_pages,
        youWillGet=you_will_get,
        youWillGive=you_will_give,
    )


@router.post("/customers", response_model=KhataCustomerResponse, status_code=status.HTTP_201_CREATED)
@router.post("/customers/", response_model=KhataCustomerResponse, status_code=status.HTTP_201_CREATED)
async def create_customer(
    data: KhataCustomerCreate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None,
):
    """Create a Khata customer for the current gym."""
    phone = _normalize_customer_phone(data.phone)
    await _ensure_unique_phone(db, current_gym.id, data.name, phone)
    member_uuid = await _validate_member_id(db, current_gym.id, data.memberId)

    customer = KhataCustomer(
        gymId=current_gym.id,
        name=data.name,
        phone=phone,
        notes=data.notes,
        memberId=member_uuid,
    )
    db.add(customer)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="A customer with this name and phone already exists.",
        )

    log_audit(
        db,
        current_gym.id,
        "KhataCustomer",
        customer.id,
        "CREATE",
        {"name": customer.name},
        caller[1],
        background_tasks=background_tasks,
    )
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="A customer with this name and phone already exists.",
        )
    await db.refresh(customer)
    return _map_customer(customer, _ZERO, None, _ZERO, _ZERO)


@router.get("/customers/{customer_id}", response_model=KhataCustomerResponse)
async def get_customer(
    customer_id: str,
    category: Literal["all", "supplement", "member"] = "all",
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """Get one Khata customer with current balance."""
    cid = _parse_uuid(customer_id, "Customer")
    customer = await _get_active_customer(db, current_gym.id, cid)
    summary = await _get_customer_summary(db, current_gym.id, cid, category=category)
    return _map_customer(
        customer,
        summary["balance"],
        summary["lastEntryDate"],
        supplement_balance=summary["supplementBalance"],
        member_balance=summary["memberBalance"],
    )


@router.put("/customers/{customer_id}", response_model=KhataCustomerResponse)
async def update_customer(
    customer_id: str,
    data: KhataCustomerUpdate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None,
):
    """Update a Khata customer."""
    cid = _parse_uuid(customer_id, "Customer")
    customer = await _get_active_customer(db, current_gym.id, cid, for_update=True)

    update_data = data.model_dump(exclude_unset=True)
    new_name = customer.name
    if "name" in update_data:
        if not update_data["name"]:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Name is required",
            )
        new_name = update_data["name"]

    new_phone = customer.phone
    if "phone" in update_data:
        new_phone = _normalize_customer_phone(update_data["phone"])

    if "name" in update_data or "phone" in update_data:
        await _ensure_unique_phone(
            db, current_gym.id, new_name, new_phone, exclude_customer_id=cid
        )

    customer.name = new_name
    customer.phone = new_phone

    if "notes" in update_data:
        customer.notes = update_data["notes"]

    if "memberId" in update_data:
        customer.memberId = await _validate_member_id(db, current_gym.id, update_data["memberId"])

    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="A customer with this name and phone already exists.",
        )

    audit_changes = {
        k: ("changed" if k == "notes" else v)
        for k, v in update_data.items()
    }
    log_audit(
        db,
        current_gym.id,
        "KhataCustomer",
        customer.id,
        "UPDATE",
        audit_changes,
        caller[1],
        background_tasks=background_tasks,
    )
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="A customer with this name and phone already exists.",
        )
    await db.refresh(customer)
    summary = await _get_customer_summary(db, current_gym.id, cid)
    return _map_customer(
        customer,
        summary["balance"],
        summary["lastEntryDate"],
        supplement_balance=summary["supplementBalance"],
        member_balance=summary["memberBalance"],
    )


@router.delete("/customers/{customer_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_customer(
    customer_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None,
):
    """Soft delete a settled Khata customer. Refuse when balance or bill balance is open."""
    cid = _parse_uuid(customer_id, "Customer")
    # Lock the customer row before checking the balance to stop concurrent entry writes.
    customer = await _get_active_customer(db, current_gym.id, cid, for_update=True)

    summary = await _get_customer_summary(db, current_gym.id, cid)
    if summary["balance"] != _ZERO or summary["openBillBalance"] > _ZERO:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Cannot delete customer with an open balance.",
        )

    now_utc = datetime.now(timezone.utc)
    customer.isDeleted = True
    customer.deletedAt = now_utc
    # Soft delete this customer's imported sales so a later import does not skip them.
    await db.execute(
        update(KhataSale)
        .where(
            KhataSale.gymId == current_gym.id,
            KhataSale.customerId == cid,
            KhataSale.isDeleted == False,
        )
        .values(isDeleted=True, deletedAt=now_utc)
    )

    log_audit(
        db,
        current_gym.id,
        "KhataCustomer",
        customer.id,
        "DELETE",
        {"name": customer.name},
        caller[1],
        background_tasks=background_tasks,
    )
    await db.commit()
    return None


@router.get("/customers/{customer_id}/entries", response_model=KhataEntryListResponse)
async def list_customer_entries(
    customer_id: str,
    category: Literal["all", "supplement", "member"] = "all",
    page: int = 1,
    page_size: int = 30,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """List Khata entries and linked bills newest first with SQL running balance."""
    cid = _parse_uuid(customer_id, "Customer")
    await _get_active_customer(db, current_gym.id, cid)

    page = max(1, page)
    page_size = max(1, min(page_size, 100))

    cat_upper = category.upper() if category != "all" else None
    bills = _bill_rows_cte(current_gym.id, cid)
    bill_filters = [bills.c.category == cat_upper] if cat_upper is not None else []

    # Branch 1: KhataEntry rows.
    entry_filters = [
        KhataEntry.gymId == current_gym.id,
        KhataEntry.customerId == cid,
        KhataEntry.isDeleted == False,
    ]
    if cat_upper is not None:
        entry_filters.append(KhataEntry.category == cat_upper)

    q_entries = select(
        cast(KhataEntry.id, String).label("id"),
        KhataEntry.customerId.label("customerId"),
        KhataEntry.entryType.label("entryType"),
        cast(KhataEntry.amount, _MONEY_TYPE).label("amount"),
        KhataEntry.entryDate.label("entryDate"),
        KhataEntry.createdAt.label("sort_ts"),
        literal(1, Integer).label("sort_kind"),
        KhataEntry.seq.label("sort_seq"),
        cast(KhataEntry.note, Text).label("note"),
        KhataEntry.paymentMode.label("paymentMode"),
        KhataEntry.source.label("source"),
        KhataEntry.category.label("category"),
        cast(literal(None), PGUUID(as_uuid=True)).label("invoiceId"),
        cast(literal(None), String).label("billLabel"),
        cast(literal(None), String).label("billType"),
        KhataEntry.createdBy.label("createdBy"),
        KhataEntry.createdAt.label("createdAt"),
        KhataEntry.updatedAt.label("updatedAt"),
    ).where(*entry_filters)

    # Branch 2: Linked Invoice GAVE rows. A bill with a full discount has amount 0.
    q_bills = select(
        (literal("bill:") + cast(bills.c.id, String)).label("id"),
        bills.c.customer_id.label("customerId"),
        literal("GAVE", String).label("entryType"),
        cast(bills.c.total, _MONEY_TYPE).label("amount"),
        bills.c.bill_date.label("entryDate"),
        bills.c.created_at.label("sort_ts"),
        literal(0, Integer).label("sort_kind"),
        literal(0, Integer).label("sort_seq"),
        cast(bills.c.edit_reason, Text).label("note"),
        cast(literal(None), String).label("paymentMode"),
        literal("BILL", String).label("source"),
        bills.c.category.label("category"),
        bills.c.id.label("invoiceId"),
        bill_label_sql(bills.c.id).label("billLabel"),
        bills.c.bill_type.label("billType"),
        bills.c.created_by.label("createdBy"),
        bills.c.created_at.label("createdAt"),
        bills.c.updated_at.label("updatedAt"),
    ).where(*bill_filters, bills.c.total >= _ZERO)

    # Branch 3: PaymentEvent GOT rows capped so their sum never exceeds the paid part.
    cum_pe = func.sum(PaymentEvent.amount).over(
        partition_by=PaymentEvent.invoiceId,
        order_by=(PaymentEvent.createdAt.asc(), PaymentEvent.id.asc()),
        rows=(None, 0),
    )
    capped_pe = func.greatest(
        _ZERO,
        func.least(PaymentEvent.amount, bills.c.paid - (cum_pe - PaymentEvent.amount)),
    )
    pe_window = (
        select(
            PaymentEvent.id.label("pe_id"),
            bills.c.customer_id.label("customer_id"),
            cast(capped_pe, _MONEY_TYPE).label("capped_amt"),
            func.coalesce(PaymentEvent.createdAt, func.now()).label("pe_created_at"),
            PaymentEvent.notes.label("pe_notes"),
            PaymentEvent.paymentMode.label("pe_mode"),
            PaymentEvent.recordedBy.label("recorded_by"),
            bills.c.id.label("invoice_id"),
            bills.c.category.label("bill_category"),
            bill_label_sql(bills.c.id).label("bill_label"),
            bills.c.bill_type.label("bill_type"),
        )
        .select_from(PaymentEvent)
        .join(bills, bills.c.id == PaymentEvent.invoiceId)
        .where(*bill_filters, bills.c.paid > _ZERO, PaymentEvent.amount > _ZERO)
        .subquery("pe_window")
    )

    q_bill_pays = select(
        (literal("billpay:") + cast(pe_window.c.pe_id, String)).label("id"),
        pe_window.c.customer_id.label("customerId"),
        literal("GOT", String).label("entryType"),
        cast(pe_window.c.capped_amt, _MONEY_TYPE).label("amount"),
        cast(func.timezone("Asia/Kolkata", pe_window.c.pe_created_at), Date).label("entryDate"),
        pe_window.c.pe_created_at.label("sort_ts"),
        literal(2, Integer).label("sort_kind"),
        literal(0, Integer).label("sort_seq"),
        cast(pe_window.c.pe_notes, Text).label("note"),
        pe_window.c.pe_mode.label("paymentMode"),
        literal("BILL_PAYMENT", String).label("source"),
        pe_window.c.bill_category.label("category"),
        pe_window.c.invoice_id.label("invoiceId"),
        pe_window.c.bill_label.label("billLabel"),
        pe_window.c.bill_type.label("billType"),
        pe_window.c.recorded_by.label("createdBy"),
        pe_window.c.pe_created_at.label("createdAt"),
        pe_window.c.pe_created_at.label("updatedAt"),
    ).where(pe_window.c.capped_amt > _ZERO)

    # Branch 4: Fallback GOT row when the paid part exceeds the sum of PaymentEvents.
    pe_sums = (
        select(
            PaymentEvent.invoiceId.label("invoice_id"),
            func.coalesce(func.sum(PaymentEvent.amount), _ZERO).label("pe_sum"),
        )
        .join(bills, bills.c.id == PaymentEvent.invoiceId)
        .where(PaymentEvent.amount > _ZERO)
        .group_by(PaymentEvent.invoiceId)
        .subquery("pe_sums")
    )
    paid_diff = bills.c.paid - func.coalesce(pe_sums.c.pe_sum, _ZERO)
    q_bill_paid_diff = (
        select(
            (literal("billpaid:") + cast(bills.c.id, String)).label("id"),
            bills.c.customer_id.label("customerId"),
            literal("GOT", String).label("entryType"),
            cast(paid_diff, _MONEY_TYPE).label("amount"),
            bills.c.bill_date.label("entryDate"),
            bills.c.updated_at.label("sort_ts"),
            literal(3, Integer).label("sort_kind"),
            literal(0, Integer).label("sort_seq"),
            cast(literal("Paid on bill"), Text).label("note"),
            bills.c.payment_mode.label("paymentMode"),
            literal("BILL_PAYMENT", String).label("source"),
            bills.c.category.label("category"),
            bills.c.id.label("invoiceId"),
            bill_label_sql(bills.c.id).label("billLabel"),
            bills.c.bill_type.label("billType"),
            bills.c.created_by.label("createdBy"),
            bills.c.updated_at.label("createdAt"),
            bills.c.updated_at.label("updatedAt"),
        )
        .select_from(outerjoin(bills, pe_sums, bills.c.id == pe_sums.c.invoice_id))
        .where(*bill_filters, paid_diff > _ZERO)
    )

    combined = union_all(q_entries, q_bills, q_bill_pays, q_bill_paid_diff).subquery("combined")
    total = (await db.execute(select(func.count()).select_from(combined))).scalar() or 0

    signed_combined = case(
        (combined.c.entryType == "GAVE", combined.c.amount),
        else_=-combined.c.amount,
    )
    running_balance_expr = func.sum(signed_combined).over(
        order_by=(
            combined.c.entryDate.asc(),
            combined.c.sort_ts.asc(),
            combined.c.sort_kind.asc(),
            combined.c.sort_seq.asc(),
            combined.c.id.asc(),
        ),
        rows=(None, 0),
    ).label("running_balance")

    window_subq = select(combined, running_balance_expr).subquery("windowed")

    offset = (page - 1) * page_size
    rows_stmt = (
        select(window_subq)
        .order_by(
            window_subq.c.entryDate.desc(),
            window_subq.c.sort_ts.desc(),
            window_subq.c.sort_kind.desc(),
            window_subq.c.sort_seq.desc(),
            window_subq.c.id.desc(),
        )
        .offset(offset)
        .limit(page_size)
    )
    rows = (await db.execute(rows_stmt)).all()

    total_pages = (total + page_size - 1) // page_size if page_size > 0 else 1
    data = [
        KhataEntryResponse(
            id=str(row.id),
            customerId=str(row.customerId),
            entryType=row.entryType,
            amount=_quantize(row.amount),
            entryDate=row.entryDate,
            note=row.note,
            paymentMode=row.paymentMode,
            source=row.source,
            category=row.category,
            invoiceId=str(row.invoiceId) if row.invoiceId else None,
            billLabel=row.billLabel,
            billType=row.billType,
            createdBy=row.createdBy,
            runningBalance=_quantize(row.running_balance),
            createdAt=row.createdAt,
            updatedAt=row.updatedAt,
        )
        for row in rows
    ]

    return KhataEntryListResponse(
        data=data,
        total=total,
        page=page,
        pageSize=page_size,
        totalPages=total_pages,
    )


@router.get("/customers/{customer_id}/sales", response_model=KhataSaleListResponse)
async def list_customer_sales(
    customer_id: str,
    page: int = 1,
    page_size: int = 20,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """List old imported sales with items for one customer."""
    cid = _parse_uuid(customer_id, "Customer")
    await _get_active_customer(db, current_gym.id, cid)

    page = max(1, page)
    page_size = max(1, min(page_size, 100))

    base_filters = (
        KhataSale.gymId == current_gym.id,
        KhataSale.customerId == cid,
        KhataSale.isDeleted == False,
    )
    total = (
        await db.execute(select(func.count(KhataSale.id)).where(*base_filters))
    ).scalar() or 0

    offset = (page - 1) * page_size
    stmt = (
        select(KhataSale)
        .options(selectinload(KhataSale.items))
        .where(*base_filters)
        .order_by(
            KhataSale.saleDate.desc().nulls_last(),
            KhataSale.createdAt.desc(),
            KhataSale.id.desc(),
        )
        .offset(offset)
        .limit(page_size)
    )
    sales = (await db.execute(stmt)).scalars().all()
    total_pages = (total + page_size - 1) // page_size if page_size > 0 else 1

    data = [
        KhataSaleResponse(
            id=str(sale.id),
            customerId=str(sale.customerId) if sale.customerId else None,
            customerName=sale.customerName,
            billNumber=sale.billNumber,
            saleDate=sale.saleDate,
            total=_quantize(sale.total),
            received=_quantize(sale.received),
            paymentMode=sale.paymentMode,
            status=sale.status,
            itemMatchStatus=sale.itemMatchStatus,
            source="OLD_RECORD",
            createdAt=sale.createdAt,
            items=[
                KhataSaleItemResponse(
                    id=str(item.id),
                    name=item.name,
                    quantity=_quantize(item.quantity),
                    price=_quantize(item.price),
                    amount=_quantize(item.amount),
                    matchedBy=item.matchedBy,
                )
                for item in (sale.items or [])
            ],
        )
        for sale in sales
    ]

    return KhataSaleListResponse(
        data=data,
        total=total,
        page=page,
        pageSize=page_size,
        totalPages=total_pages,
    )


@router.post("/customers/{customer_id}/entries", response_model=KhataEntryResponse, status_code=status.HTTP_201_CREATED)
async def create_entry(
    customer_id: str,
    data: KhataEntryCreate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None,
):
    """Create a manual GAVE or GOT entry. GOT pays open bills in that category first.

    For GOT, money pays the oldest bills, then the older Khata balance. A discount
    then lowers what remains, in the same order.
    """
    cid = _parse_uuid(customer_id, "Customer")
    # Lock the customer row before writing so delete_customer sees all entries.
    await _get_active_customer(db, current_gym.id, cid, for_update=True)

    applied: dict[UUID, AppliedBillInfo] = {}
    remaining = _quantize(data.amount)
    discount_left = _quantize(data.discount)
    last_paid_invoice: Optional[Invoice] = None
    discount_entry: Optional[KhataEntry] = None
    bill_mode = data.paymentMode or "CASH"
    entry_date = data.entryDate or today_ist()
    category = data.category

    if data.entryType == "GOT":
        unpaid_invoices = (
            (
                await db.execute(
                    select(Invoice)
                    .options(selectinload(Invoice.lineItems))
                    .where(
                        Invoice.gymId == current_gym.id,
                        Invoice.khataCustomerId == cid,
                        Invoice.isDeleted == False,
                        bill_due_sql(Invoice.total, Invoice.paidAmount, Invoice.status) > _ZERO,
                    )
                    .order_by(
                        Invoice.invoiceDate.asc().nulls_last(),
                        Invoice.createdAt.asc(),
                        Invoice.id.asc(),
                    )
                    .with_for_update()
                )
            )
            .scalars()
            .all()
        )

        # Read the balances after the bills are locked.
        summary = await _get_customer_summary(db, current_gym.id, cid)
        balances = {"SUPPLEMENT": summary["supplementBalance"], "MEMBER": summary["memberBalance"]}
        if category is None:
            # Old apps send no category. Use the only category that has a due.
            due_in = [name for name, value in balances.items() if value > _ZERO]
            category = due_in[0] if len(due_in) == 1 else "SUPPLEMENT"

        if discount_left > _ZERO and discount_left > balances[category] - remaining:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Discount is more than the due.",
            )

        matching_bills = [
            inv for inv in unpaid_invoices if classify_invoice_category(inv) == category
        ]

        if matching_bills and remaining > _ZERO and bill_mode not in _VALID_BILL_PAY_MODES:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Payment mode must be CASH, UPI, CARD, or BANK.",
            )

        async def _pay_bill(inv: Invoice, pay_amt: Decimal, bill_discount: Decimal) -> None:
            await process_invoice_payment(
                db=db,
                invoice_id=str(inv.id),
                gym_id=current_gym.id,
                gym_username=caller[1],
                amount=pay_amt,
                payment_mode=bill_mode,
                notes=data.note or "Paid via Khata",
                payment_date=entry_date,
                discount=bill_discount,
            )
            changes = {
                "action": "Payment",
                "source": "Khata",
                "amount": float(pay_amt),
                "paymentMode": bill_mode,
                "newStatus": inv.status,
            }
            if bill_discount > _ZERO:
                changes["discount"] = float(bill_discount)
            log_audit(
                db,
                current_gym.id,
                "Invoice",
                inv.id,
                "UPDATE",
                changes,
                caller[1],
                background_tasks=background_tasks,
            )
            info = applied.get(inv.id)
            if info is None:
                applied[inv.id] = AppliedBillInfo(
                    invoiceId=str(inv.id),
                    billLabel=format_bill_label(inv.id),
                    amount=pay_amt,
                    discount=bill_discount,
                )
            else:
                info.discount = _quantize(info.discount + bill_discount)

        # 1. Money first, oldest bill first.
        for inv in matching_bills:
            if remaining <= _ZERO:
                break
            pay_amt = min(remaining, bill_due(inv))
            if pay_amt <= _ZERO:
                continue
            await _pay_bill(inv, pay_amt, _ZERO)
            last_paid_invoice = inv
            remaining = _quantize(remaining - pay_amt)

        # 2. Then the discount, on the bills that still have a due.
        # Money that remains pays the older Khata balance before the discount.
        for inv in matching_bills:
            if discount_left <= _ZERO:
                break
            bill_discount = min(discount_left, bill_due(inv))
            if bill_discount <= _ZERO:
                continue
            await _pay_bill(inv, _ZERO, bill_discount)
            last_paid_invoice = inv
            discount_left = _quantize(discount_left - bill_discount)

    category = category or "SUPPLEMENT"
    applied_to_bills = list(applied.values())

    def _new_entry(amount: Decimal, note: Optional[str], mode: Optional[str]) -> KhataEntry:
        entry = KhataEntry(
            gymId=current_gym.id,
            customerId=cid,
            entryType=data.entryType,
            amount=amount,
            entryDate=entry_date,
            note=note,
            paymentMode=mode,
            source="MANUAL",
            category=category,
            createdBy=caller[1],
        )
        db.add(entry)
        return entry

    new_entries: list[KhataEntry] = []
    if remaining > _ZERO:
        new_entries.append(_new_entry(remaining, data.note, data.paymentMode))
        await db.flush()
    # The rest of the discount lowers the older Khata balance. It has no payment mode.
    if discount_left > _ZERO:
        discount_entry = _new_entry(discount_left, "Discount", None)
        new_entries.append(discount_entry)

    await db.flush()
    for entry in new_entries:
        log_audit(
            db,
            current_gym.id,
            "KhataEntry",
            entry.id,
            "CREATE",
            {
                "customerId": str(cid),
                "entryType": entry.entryType,
                "amount": str(entry.amount),
                "category": entry.category,
                **({"discount": str(entry.amount)} if entry is discount_entry else {}),
            },
            caller[1],
            background_tasks=background_tasks,
        )

    # The answer is the money entry. If all money went to bills, it is the bill payment.
    answer_entry = None
    if new_entries and (remaining > _ZERO or not applied_to_bills):
        answer_entry = new_entries[0]

    last_pe_id = getattr(last_paid_invoice, "new_payment_id", None) if data.amount > _ZERO else None

    await db.commit()
    if applied_to_bills:
        from routers.dashboard import invalidate_dashboard_stats
        await invalidate_dashboard_stats(current_gym.id)

    if answer_entry is not None:
        await db.refresh(answer_entry)
        return _map_entry(answer_entry, applied_to_bills=applied_to_bills)

    now_utc = datetime.now(timezone.utc)
    single_bill = applied_to_bills[0] if len(applied_to_bills) == 1 else None
    last_lines = ordered_lines(last_paid_invoice)
    single_bill_type = (
        detect_invoice_type(
            last_paid_invoice.editReason,
            last_lines[0].description if last_lines else None,
            has_protein_stock=any(getattr(li, "proteinStockId", None) is not None for li in last_lines),
        )
        if single_bill is not None
        else None
    )
    return KhataEntryResponse(
        id=f"billpay:{last_pe_id}" if last_pe_id else f"bill:{applied_to_bills[-1].invoiceId}",
        customerId=str(cid),
        entryType="GOT",
        amount=_quantize(data.amount),
        entryDate=entry_date,
        note=data.note,
        paymentMode=bill_mode if data.amount > _ZERO else None,
        source="BILL_PAYMENT",
        category=category,
        invoiceId=single_bill.invoiceId if single_bill else None,
        billLabel=single_bill.billLabel if single_bill else None,
        billType=single_bill_type,
        appliedToBills=applied_to_bills,
        createdBy=caller[1],
        createdAt=now_utc,
        updatedAt=now_utc,
    )


async def _resolve_mutable_entry_id(
    db: AsyncSession, gym_id: UUID, raw_entry_id: str
) -> UUID:
    """Resolve an entry UUID or raise 409 for linked bill rows."""
    raw = str(raw_entry_id)
    if raw.startswith(("bill:", "billpaid:")):
        inv_uuid = _parse_uuid(raw.split(":", 1)[1], "Entry")
        inv_id = (
            await db.execute(
                select(Invoice.id).where(
                    Invoice.id == inv_uuid,
                    Invoice.gymId == gym_id,
                    Invoice.khataCustomerId.isnot(None),
                    Invoice.isDeleted == False,
                )
            )
        ).scalar_one_or_none()
        if inv_id is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="This is a bill. Change it in Finance.",
            )
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Entry not found")

    if raw.startswith("billpay:"):
        pe_uuid = _parse_uuid(raw.split(":", 1)[1], "Entry")
        pe_id = (
            await db.execute(
                select(PaymentEvent.id)
                .join(Invoice, Invoice.id == PaymentEvent.invoiceId)
                .where(
                    PaymentEvent.id == pe_uuid,
                    Invoice.gymId == gym_id,
                    Invoice.khataCustomerId.isnot(None),
                    Invoice.isDeleted == False,
                )
            )
        ).scalar_one_or_none()
        if pe_id is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="This is a bill. Change it in Finance.",
            )
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Entry not found")

    return _parse_uuid(raw, "Entry")


async def _raise_409_if_bill_uuid(db: AsyncSession, gym_id: UUID, eid: UUID) -> None:
    """Raise 409 when a raw UUID belongs to a linked bill or its payment."""
    inv_id = (
        await db.execute(
            select(Invoice.id).where(
                Invoice.id == eid,
                Invoice.gymId == gym_id,
                Invoice.khataCustomerId.isnot(None),
                Invoice.isDeleted == False,
            )
        )
    ).scalar_one_or_none()
    if inv_id is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This is a bill. Change it in Finance.",
        )

    pe_id = (
        await db.execute(
            select(PaymentEvent.id)
            .join(Invoice, Invoice.id == PaymentEvent.invoiceId)
            .where(
                PaymentEvent.id == eid,
                Invoice.gymId == gym_id,
                Invoice.khataCustomerId.isnot(None),
                Invoice.isDeleted == False,
            )
        )
    ).scalar_one_or_none()
    if pe_id is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This is a bill. Change it in Finance.",
        )


@router.put("/entries/{entry_id}", response_model=KhataEntryResponse)
async def update_entry(
    entry_id: str,
    data: KhataEntryUpdate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None,
):
    """Update a manual Khata entry. Refuse old records and bill rows with 409."""
    eid = await _resolve_mutable_entry_id(db, current_gym.id, entry_id)
    entry_meta = (
        await db.execute(
            select(KhataEntry.customerId).where(
                KhataEntry.id == eid,
                KhataEntry.gymId == current_gym.id,
                KhataEntry.isDeleted == False,
            )
        )
    ).first()
    if not entry_meta:
        await _raise_409_if_bill_uuid(db, current_gym.id, eid)
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Entry not found")

    # Lock KhataCustomer first to avoid deadlocks with customer delete.
    await _get_active_customer(db, current_gym.id, entry_meta.customerId, for_update=True)

    stmt = (
        select(KhataEntry)
        .where(
            KhataEntry.id == eid,
            KhataEntry.gymId == current_gym.id,
            KhataEntry.customerId == entry_meta.customerId,
            KhataEntry.isDeleted == False,
        )
        .with_for_update()
    )
    entry = (await db.execute(stmt)).scalars().first()
    if not entry:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Entry not found")

    if entry.source != "MANUAL":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Old records cannot be edited.",
        )

    update_data = data.model_dump(exclude_unset=True)
    for required_field in ("entryType", "amount", "entryDate", "category"):
        if required_field in update_data and update_data[required_field] is None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"{required_field} cannot be null",
            )

    if "entryType" in update_data:
        entry.entryType = update_data["entryType"]
    if "amount" in update_data:
        entry.amount = _quantize(update_data["amount"])
    if "entryDate" in update_data:
        entry.entryDate = update_data["entryDate"]
    if "note" in update_data:
        entry.note = update_data["note"]
    if "paymentMode" in update_data:
        entry.paymentMode = update_data["paymentMode"]
    if "category" in update_data:
        entry.category = update_data["category"]

    audit_changes = {
        k: ("changed" if k == "note" else (str(v) if v is not None else None))
        for k, v in update_data.items()
    }
    log_audit(
        db,
        current_gym.id,
        "KhataEntry",
        entry.id,
        "UPDATE",
        audit_changes,
        caller[1],
        background_tasks=background_tasks,
    )
    await db.commit()
    await db.refresh(entry)
    return _map_entry(entry)


@router.delete("/entries/{entry_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_entry(
    entry_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None,
):
    """Soft delete a manual Khata entry. Refuse old records and bill rows with 409."""
    eid = await _resolve_mutable_entry_id(db, current_gym.id, entry_id)
    entry_meta = (
        await db.execute(
            select(KhataEntry.customerId).where(
                KhataEntry.id == eid,
                KhataEntry.gymId == current_gym.id,
                KhataEntry.isDeleted == False,
            )
        )
    ).first()
    if not entry_meta:
        await _raise_409_if_bill_uuid(db, current_gym.id, eid)
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Entry not found")

    # Lock KhataCustomer first to avoid deadlocks with customer delete.
    await _get_active_customer(db, current_gym.id, entry_meta.customerId, for_update=True)

    stmt = (
        select(KhataEntry)
        .where(
            KhataEntry.id == eid,
            KhataEntry.gymId == current_gym.id,
            KhataEntry.customerId == entry_meta.customerId,
            KhataEntry.isDeleted == False,
        )
        .with_for_update()
    )
    entry = (await db.execute(stmt)).scalars().first()
    if not entry:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Entry not found")

    if entry.source != "MANUAL":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Old records cannot be deleted.",
        )

    entry.isDeleted = True
    entry.deletedAt = datetime.now(timezone.utc)

    log_audit(
        db,
        current_gym.id,
        "KhataEntry",
        entry.id,
        "DELETE",
        {"entryType": entry.entryType, "amount": str(entry.amount)},
        caller[1],
        background_tasks=background_tasks,
    )
    await db.commit()
    return None
