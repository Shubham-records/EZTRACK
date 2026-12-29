from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
import logging
import re
from typing import Literal, Optional
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, status
from sqlalchemy import and_, case, func, literal, or_, outerjoin, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.orm import selectinload

from core.audit_utils import log_audit
from core.database import get_async_db
from core.dependencies import get_caller_role, get_current_gym, require_owner_or_manager
from core.idempotency import IdempotentRoute
from models import Gym, KhataCustomer, KhataEntry, KhataSale, Member
from schemas.khata import (
    KhataCustomerCreate,
    KhataCustomerListResponse,
    KhataCustomerResponse,
    KhataCustomerUpdate,
    KhataEntryCreate,
    KhataEntryListResponse,
    KhataEntryResponse,
    KhataEntryUpdate,
    KhataSaleItemResponse,
    KhataSaleListResponse,
    KhataSaleResponse,
    normalize_khata_phone,
    today_ist,
)

logger = logging.getLogger(__name__)
router = APIRouter(route_class=IdempotentRoute)

_ZERO = Decimal("0.00")
_TWO_PLACES = Decimal("0.01")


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


async def _get_customer_summary(
    db: AsyncSession, gym_id: UUID, customer_id: UUID
) -> tuple[Decimal, Optional[datetime]]:
    """Compute balance and last entry date for one customer in SQL."""
    signed_amt = case(
        (KhataEntry.entryType == "GAVE", KhataEntry.amount),
        else_=-KhataEntry.amount,
    )
    stmt = select(
        func.coalesce(func.sum(signed_amt), _ZERO).label("balance"),
        func.max(KhataEntry.entryDate).label("last_entry_date"),
    ).where(
        KhataEntry.gymId == gym_id,
        KhataEntry.customerId == customer_id,
        KhataEntry.isDeleted == False,
    )
    row = (await db.execute(stmt)).first()
    balance = _quantize(row.balance if row else _ZERO)
    last_entry_date = row.last_entry_date if row else None
    return balance, last_entry_date


async def _ensure_unique_phone(
    db: AsyncSession,
    gym_id: UUID,
    phone: Optional[str],
    exclude_customer_id: Optional[UUID] = None,
) -> None:
    """Raise 409 if another active customer in the same gym has this phone."""
    if not phone:
        return
    stmt = select(KhataCustomer.id).where(
        KhataCustomer.gymId == gym_id,
        KhataCustomer.phone == phone,
        KhataCustomer.isDeleted == False,
    )
    if exclude_customer_id is not None:
        stmt = stmt.where(KhataCustomer.id != exclude_customer_id)
    existing = (await db.execute(stmt)).scalars().first()
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="A customer with this phone already exists.",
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
) -> KhataCustomerResponse:
    return KhataCustomerResponse(
        id=str(customer.id),
        name=customer.name,
        phone=customer.phone,
        notes=customer.notes,
        memberId=str(customer.memberId) if customer.memberId else None,
        balance=_quantize(balance),
        lastEntryDate=last_entry_date,
        createdAt=customer.createdAt,
        updatedAt=customer.updatedAt,
    )


def _map_entry(
    entry: KhataEntry,
    running_balance: Optional[Decimal] = None,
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
        createdBy=entry.createdBy,
        runningBalance=_quantize(running_balance) if running_balance is not None else None,
        createdAt=entry.createdAt,
        updatedAt=entry.updatedAt,
    )


@router.get("/customers", response_model=KhataCustomerListResponse)
@router.get("/customers/", response_model=KhataCustomerListResponse)
async def list_customers(
    search: Optional[str] = None,
    filter: Literal["all", "get", "give", "settled"] = "all",
    page: int = 1,
    page_size: int = 30,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """List Khata customers with SQL-computed balances and gym totals."""
    page = max(1, page)
    page_size = max(1, min(page_size, 100))

    signed_amt = case(
        (KhataEntry.entryType == "GAVE", KhataEntry.amount),
        else_=-KhataEntry.amount,
    )
    entry_agg = (
        select(
            KhataEntry.customerId.label("customer_id"),
            func.coalesce(func.sum(signed_amt), _ZERO).label("balance"),
            func.max(KhataEntry.entryDate).label("last_entry_date"),
            func.max(KhataEntry.createdAt).label("last_entry_created_at"),
        )
        .where(
            KhataEntry.gymId == current_gym.id,
            KhataEntry.isDeleted == False,
        )
        .group_by(KhataEntry.customerId)
        .subquery()
    )

    balance_col = func.coalesce(entry_agg.c.balance, literal(_ZERO))
    base_join = outerjoin(
        KhataCustomer,
        entry_agg,
        KhataCustomer.id == entry_agg.c.customer_id,
    )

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
        .where(
            KhataCustomer.gymId == current_gym.id,
            KhataCustomer.isDeleted == False,
        )
    )
    totals_row = (await db.execute(totals_stmt)).first()
    you_will_get = _quantize(totals_row.you_will_get if totals_row else _ZERO)
    you_will_give = _quantize(totals_row.you_will_give if totals_row else _ZERO)

    conditions = [
        KhataCustomer.gymId == current_gym.id,
        KhataCustomer.isDeleted == False,
    ]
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
            entry_agg.c.last_entry_date.label("last_entry_date"),
        )
        .select_from(base_join)
        .where(*conditions)
        .order_by(
            entry_agg.c.last_entry_date.desc().nulls_last(),
            entry_agg.c.last_entry_created_at.desc().nulls_last(),
            KhataCustomer.createdAt.desc(),
            KhataCustomer.id.desc(),
        )
        .offset(offset)
        .limit(page_size)
    )
    rows = (await db.execute(list_stmt)).all()

    total_pages = (total + page_size - 1) // page_size if page_size > 0 else 1
    data = [
        _map_customer(row[0], row.balance, row.last_entry_date)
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
    await _ensure_unique_phone(db, current_gym.id, phone)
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
            detail="A customer with this phone already exists.",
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
            detail="A customer with this phone already exists.",
        )
    await db.refresh(customer)
    return _map_customer(customer, _ZERO, None)


@router.get("/customers/{customer_id}", response_model=KhataCustomerResponse)
async def get_customer(
    customer_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """Get one Khata customer with current balance."""
    cid = _parse_uuid(customer_id, "Customer")
    customer = await _get_active_customer(db, current_gym.id, cid)
    balance, last_entry_date = await _get_customer_summary(db, current_gym.id, cid)
    return _map_customer(customer, balance, last_entry_date)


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
    if "name" in update_data:
        if not update_data["name"]:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Name is required",
            )
        customer.name = update_data["name"]

    if "phone" in update_data:
        phone = _normalize_customer_phone(update_data["phone"])
        await _ensure_unique_phone(db, current_gym.id, phone, exclude_customer_id=cid)
        customer.phone = phone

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
            detail="A customer with this phone already exists.",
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
            detail="A customer with this phone already exists.",
        )
    await db.refresh(customer)
    balance, last_entry_date = await _get_customer_summary(db, current_gym.id, cid)
    return _map_customer(customer, balance, last_entry_date)


@router.delete("/customers/{customer_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_customer(
    customer_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None,
):
    """Soft delete a settled Khata customer. Refuse when balance is not zero."""
    cid = _parse_uuid(customer_id, "Customer")
    # Lock the customer row before checking the balance to stop concurrent entry writes.
    customer = await _get_active_customer(db, current_gym.id, cid, for_update=True)

    balance, _ = await _get_customer_summary(db, current_gym.id, cid)
    if balance != _ZERO:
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
    page: int = 1,
    page_size: int = 30,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """List Khata entries newest first with SQL window running balance."""
    cid = _parse_uuid(customer_id, "Customer")
    await _get_active_customer(db, current_gym.id, cid)

    page = max(1, page)
    page_size = max(1, min(page_size, 100))

    total_stmt = select(func.count(KhataEntry.id)).where(
        KhataEntry.gymId == current_gym.id,
        KhataEntry.customerId == cid,
        KhataEntry.isDeleted == False,
    )
    total = (await db.execute(total_stmt)).scalar() or 0

    signed_amt = case(
        (KhataEntry.entryType == "GAVE", KhataEntry.amount),
        else_=-KhataEntry.amount,
    )
    running_balance_expr = func.sum(signed_amt).over(
        order_by=(
            KhataEntry.entryDate.asc(),
            KhataEntry.createdAt.asc(),
            KhataEntry.seq.asc(),
            KhataEntry.id.asc(),
        ),
        rows=(None, 0),
    ).label("running_balance")

    window_subq = (
        select(
            KhataEntry.id.label("id"),
            KhataEntry.customerId.label("customerId"),
            KhataEntry.entryType.label("entryType"),
            KhataEntry.amount.label("amount"),
            KhataEntry.entryDate.label("entryDate"),
            KhataEntry.seq.label("seq"),
            KhataEntry.note.label("note"),
            KhataEntry.paymentMode.label("paymentMode"),
            KhataEntry.source.label("source"),
            KhataEntry.createdBy.label("createdBy"),
            KhataEntry.createdAt.label("createdAt"),
            KhataEntry.updatedAt.label("updatedAt"),
            running_balance_expr,
        )
        .where(
            KhataEntry.gymId == current_gym.id,
            KhataEntry.customerId == cid,
            KhataEntry.isDeleted == False,
        )
        .subquery()
    )

    offset = (page - 1) * page_size
    rows_stmt = (
        select(window_subq)
        .order_by(
            window_subq.c.entryDate.desc(),
            window_subq.c.createdAt.desc(),
            window_subq.c.seq.desc(),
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
    """Create a manual GAVE or GOT entry for a Khata customer."""
    cid = _parse_uuid(customer_id, "Customer")
    # Lock the customer row before writing so delete_customer sees all entries.
    await _get_active_customer(db, current_gym.id, cid, for_update=True)

    entry = KhataEntry(
        gymId=current_gym.id,
        customerId=cid,
        entryType=data.entryType,
        amount=_quantize(data.amount),
        entryDate=data.entryDate or today_ist(),
        note=data.note,
        paymentMode=data.paymentMode,
        source="MANUAL",
        createdBy=caller[1],
    )
    db.add(entry)
    await db.flush()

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
        },
        caller[1],
        background_tasks=background_tasks,
    )
    await db.commit()
    await db.refresh(entry)
    return _map_entry(entry)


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
    """Update a manual Khata entry. Refuse old records with 409."""
    eid = _parse_uuid(entry_id, "Entry")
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
    for required_field in ("entryType", "amount", "entryDate"):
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
    """Soft delete a manual Khata entry. Refuse old records with 409."""
    eid = _parse_uuid(entry_id, "Entry")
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
