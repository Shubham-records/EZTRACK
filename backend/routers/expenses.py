import logging
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, status, UploadFile, File, Request
from fastapi.responses import Response
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import update, func, or_
from typing import List, Optional

from core.database import get_async_db
from core.dependencies import get_current_gym, require_owner_or_manager, get_branch_filter
from core.format_utils import parse_date, format_date
from core.storage import upload_image, get_signed_url, delete_image, StorageFolder, download_image
from models import Gym, Expense
from schemas.expense import ExpenseCreate, ExpenseUpdate, ExpenseResponse, BulkExpenseCreate, BulkDeleteRequest
from core.audit_utils import log_audit
from core.rate_limit import rate_limit
from core.cache import _expense_cache, invalidate_expense_cache
from core.idempotency import IdempotentRoute

logger = logging.getLogger(__name__)
router = APIRouter(route_class=IdempotentRoute)


def map_expense_response(expense: Expense):
    # DATA-02: Explicit allowlist — never expose ORM internals or unexpected columns
    return ExpenseResponse.model_validate({
        "id": str(expense.id),
        "_id": str(expense.id),
        "gymId": str(expense.gymId),
        "category": expense.category,
        "description": expense.description,
        "amount": expense.amount,
        "date": format_date(expense.date),
        "paymentMode": expense.paymentMode,
        "reference": expense.reference,
        "notes": expense.notes,
        "branchId": str(expense.branchId) if expense.branchId else None,
        "entryType": expense.entryType,
        "createdAt": expense.createdAt,
        "updatedAt": expense.updatedAt,
        "hasReceipt": bool(getattr(expense, "receiptUrl", None)),
        "receiptUrl": expense.receiptUrl,
    }).model_dump(by_alias=True)


@router.get("")
@router.get("/")
async def get_expenses(
    category: Optional[str] = None,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
    page: int = 1,
    page_size: int = 30,
    cursor: Optional[str] = None,    # BN-2: keyset cursor = last expense date ISO string
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    branch_filter: list | None = Depends(get_branch_filter),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """ARCH-06: Paginated expenses. max page_size=200. Supports cursor pagination."""
    page_size = max(1, min(page_size, 200))  # SCALE-13: cap at 200

    # SEC-02: STAFF with no branch assignments have no data access
    if branch_filter is not None and len(branch_filter) == 0:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="No branch access assigned. Contact your manager.")

    stmt = select(Expense).where(
        Expense.gymId == current_gym.id,
        Expense.isDeleted == False
    )

    # SEC-02: Filter by allowed branches for STAFF
    if branch_filter is not None:
        stmt = stmt.where(or_(Expense.branchId.in_(branch_filter), Expense.branchId.is_(None)))

    if category:
        stmt = stmt.where(Expense.category == category)
    if start_date:
        stmt = stmt.where(Expense.date >= parse_date(start_date))
    if end_date:
        stmt = stmt.where(Expense.date <= parse_date(end_date))

    # Get total count
    count_stmt = select(func.count()).select_from(stmt.subquery())
    count_res = await db.execute(count_stmt)
    total = count_res.scalar()

    # BN-2: keyset pagination — O(1) at any depth when cursor provided
    if cursor:
        try:
            cursor_date = parse_date(cursor)
            if cursor_date:
                stmt = stmt.where(Expense.date < cursor_date)
                offset = 0
            else:
                offset = (page - 1) * page_size
        except (ValueError, TypeError):
            offset = (page - 1) * page_size
    else:
        offset = (page - 1) * page_size

    # Order same-day expenses by creation time and ID so pages stay stable.
    stmt = (
        stmt.order_by(
            Expense.date.desc(),
            Expense.createdAt.desc().nulls_last(),
            Expense.id.desc(),
        )
        .offset(offset)
        .limit(page_size + 1)
    )
    res = await db.execute(stmt)
    rows = res.scalars().all()

    has_more = len(rows) > page_size
    expenses = rows[:page_size]

    total_pages = (total + page_size - 1) // page_size if page_size > 0 else 1
    next_cursor = expenses[-1].date.isoformat() if expenses and has_more and expenses[-1].date else None

    return {
        "data": [map_expense_response(e) for e in expenses],
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
        "nextCursor": next_cursor,
    }


@router.post("", response_model=ExpenseResponse, status_code=status.HTTP_201_CREATED)
@router.post("/", response_model=ExpenseResponse, status_code=status.HTTP_201_CREATED)
@rate_limit("30/minute")
async def create_expense(
    data: ExpenseCreate,
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),   # SEC-HIGH-03: MANAGER+ only
    background_tasks: BackgroundTasks = None,
):
    """Create a new expense record."""
    expense_data = data.model_dump()
    expense_data['date'] = parse_date(expense_data.get('date'))
    expense = Expense(gymId=current_gym.id, **expense_data)
    db.add(expense)
    await db.flush()
    log_audit(db, current_gym.id, "Expense", expense.id, "CREATE",
              {"category": expense.category, "amount": expense.amount},
              current_gym.username, background_tasks=background_tasks)
    await db.commit()
    await db.refresh(expense)
    await invalidate_expense_cache(current_gym.id)
    return map_expense_response(expense)


@router.post("/bulk-create")
@rate_limit("5/minute")
async def bulk_create_expenses(
    request: Request,
    data: BulkExpenseCreate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),   # SEC-HIGH-03: MANAGER+ only
    background_tasks: BackgroundTasks = None,
):
    """Bulk create expenses from import.
    SEC-CRIT-02: Uses BulkExpenseCreate typed schema — no raw dict.
    """
    expenses_list = data.all_items()
    created_count = 0
    failed_count = 0
    batch_size = 100

    for i in range(0, len(expenses_list), batch_size):
        batch = expenses_list[i : i + batch_size]
        try:
            async with db.begin_nested():
                for item in batch:
                    new_expense = Expense(
                        gymId=current_gym.id,
                        description=item.description or "Imported Expense",
                        amount=float(item.amount),
                        category=item.category or "Other",
                        paymentMode=item.paymentMode or "Cash",
                        date=parse_date(item.date),
                        notes=item.notes,
                        lastEditedBy=current_gym.username,
                        editReason='Bulk Import',
                    )
                    db.add(new_expense)
                await db.flush()
            created_count += len(batch)
        except Exception as e:
            logger.error("Bulk expense batch %d failed: %s", i // batch_size, type(e).__name__)
            failed_count += len(batch)
            continue

    await db.commit()
    await invalidate_expense_cache(current_gym.id)
    return {"message": f"Created {created_count} expenses, {failed_count} failed", "count": created_count, "failed": failed_count}


@router.post("/bulk-delete")
async def bulk_delete_expenses(
    data: BulkDeleteRequest,   # SW-06: typed, max 500 ids validated by Pydantic
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None,
):
    """Bulk delete expenses. SEC-NEW-04: Requires MANAGER+, capped at 500, audit-logged.
    SW-06: Replaced raw dict with BulkDeleteRequest schema — Pydantic validates
    that ids is a non-empty list of strings with at most 500 items.
    """
    ids = data.ids

    try:
        from datetime import datetime, timezone
        stmt = update(Expense).where(
            Expense.id.in_(ids),
            Expense.gymId == current_gym.id
        ).values(isDeleted=True, deletedAt=datetime.now(timezone.utc))
        result = await db.execute(stmt)
        # SEC-NEW-04: Audit log for bulk soft-deletes
        log_audit(db, current_gym.id, "Expense", "bulk", "DELETE",
                  {"ids_count": result.rowcount, "requested_ids": len(ids)},
                  current_gym.username, background_tasks=background_tasks)
        await db.commit()
        await invalidate_expense_cache(current_gym.id)
        return {"message": f"Deleted {result.rowcount} expenses", "count": result.rowcount}
    except Exception as e:
        await db.rollback()
        logger.error("Bulk expense delete error: %s", type(e).__name__, exc_info=True)
        raise HTTPException(status_code=500, detail="Bulk delete failed. Please try again.")


@router.put("/{expense_id}", response_model=ExpenseResponse)
async def update_expense(
    expense_id: str,
    data: ExpenseUpdate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),   # SEC-HIGH-03: MANAGER+ only
    background_tasks: BackgroundTasks = None,
):
    """Update an expense record."""
    stmt = select(Expense).where(
        Expense.id == expense_id,
        Expense.gymId == current_gym.id,
        Expense.isDeleted == False
    )
    res = await db.execute(stmt)
    expense = res.scalars().first()
    
    if not expense:
        raise HTTPException(status_code=404, detail="Expense not found")
    
    update_data = data.model_dump(exclude_unset=True)
    if 'date' in update_data:
        update_data['date'] = parse_date(update_data['date'])
    for key, value in update_data.items():
        setattr(expense, key, value)
    
    log_audit(db, current_gym.id, "Expense", expense.id, "UPDATE",
              update_data, current_gym.username, background_tasks=background_tasks)
    await db.commit()
    await db.refresh(expense)
    await invalidate_expense_cache(current_gym.id)
    return map_expense_response(expense)


@router.delete("/{expense_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_expense(
    expense_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None,
):
    """Delete an expense record."""
    stmt = select(Expense).where(
        Expense.id == expense_id,
        Expense.gymId == current_gym.id,
        Expense.isDeleted == False
    )
    res = await db.execute(stmt)
    expense = res.scalars().first()
    
    if not expense:
        raise HTTPException(status_code=404, detail="Expense not found")
    
    log_audit(db, current_gym.id, "Expense", expense.id, "DELETE",
              {"category": expense.category, "amount": expense.amount},
              current_gym.username, background_tasks=background_tasks)
    from datetime import datetime, timezone
    expense.isDeleted = True
    expense.deletedAt = datetime.now(timezone.utc)
    await db.commit()
    await invalidate_expense_cache(current_gym.id)
    return None


@router.post("/{expense_id}/receipt")
@rate_limit("10/minute")
async def upload_receipt(
    expense_id: str,
    request: Request,
    file: UploadFile = File(...),
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager), # SEC-VULN-09: restrict receipt uploads
    background_tasks: BackgroundTasks = None
):
    """Upload receipt image for an expense — stored in object storage (not DB)."""
    stmt = select(Expense).where(
        Expense.id == expense_id,
        Expense.gymId == current_gym.id,
        Expense.isDeleted == False
    )
    res = await db.execute(stmt)
    expense = res.scalars().first()

    if not expense:
        raise HTTPException(status_code=404, detail="Expense not found")

    # Delete old receipt from storage if one exists
    if expense.receiptUrl:
        delete_image(expense.receiptUrl)

    image_data = await file.read()
    # FIX: store in object storage, keep only the key in DB
    storage_key = await upload_image(
        image_data,
        folder=StorageFolder.RECEIPTS,
        mime_type=file.content_type,
    )

    expense.receiptUrl      = storage_key
    expense.hasReceipt      = True
    await db.commit()
    await invalidate_expense_cache(current_gym.id)

    return {
        "message":    "Receipt uploaded successfully",
        "receiptUrl": get_signed_url(storage_key),
    }


@router.get("/{expense_id}/receipt")
async def get_receipt(
    expense_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """
    Get a fresh signed URL for an expense receipt.
    Returns a redirect to the signed URL so the browser fetches the image
    directly from object storage — no binary data passes through the API.
    """
    stmt = select(Expense).where(
        Expense.id == expense_id,
        Expense.gymId == current_gym.id,
        Expense.isDeleted == False
    )
    res = await db.execute(stmt)
    expense = res.scalars().first()

    if not expense or not expense.receiptUrl:
        raise HTTPException(status_code=404, detail="Receipt not found")
    # LOW-SEC-12: proxy-stream bytes instead of redirecting to a signed URL
    image_bytes, content_type = await download_image(expense.receiptUrl)
    return Response(content=image_bytes, media_type=content_type)


# Expense summary cache is now managed centrally in core/cache.py for multi worker consistency.

@router.get("/summary")
async def get_expense_summary(
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """Get expense summary by category.
    BUG-02 fix: parse date strings before comparing with Date column.
    BUG-03 fix: use SQL GROUP BY instead of Python in-memory grouping.
    PB-09 fix: Cache full-table aggregations.
    """
    # MED-19: Normalise date strings before building the cache key so that
    # '2026-04-01', '2026-4-1', and '01/04/2026' all map to the same entry.
    # Without normalisation, every date-format variant is a separate cache entry
    # and the hit-rate collapses for callers with different formatting habits.
    _norm_start = parse_date(start_date).isoformat() if start_date and parse_date(start_date) else ""
    _norm_end   = parse_date(end_date).isoformat()   if end_date   and parse_date(end_date)   else ""
    cache_key = f"{current_gym.id}:{_norm_start}:{_norm_end}"
    _cache = _expense_cache
    cached_entry = _cache.get(cache_key)
    if cached_entry:
        return cached_entry["data"]

    from sqlalchemy import func

    stmt = select(
        Expense.category,
        func.sum(Expense.amount).label("category_total"),
        func.count(Expense.id).label("category_count"),
    ).where(
        Expense.gymId == current_gym.id,
        Expense.isDeleted == False,
    )

    # BUG-02 / SCH-08: parse strings to native date before comparing with Date column.
    if start_date:
        parsed_start = parse_date(start_date)
        if not parsed_start:
            raise HTTPException(status_code=400, detail="Invalid start_date format")
        stmt = stmt.where(Expense.date >= parsed_start)
        
    if end_date:
        parsed_end = parse_date(end_date)
        if not parsed_end:
            raise HTTPException(status_code=400, detail="Invalid end_date format")
        stmt = stmt.where(Expense.date <= parsed_end)

    stmt = stmt.group_by(Expense.category)
    res = await db.execute(stmt)
    rows = res.all()

    summary = {r.category: round(float(r.category_total or 0), 2) for r in rows}
    total   = round(sum(summary.values()), 2)
    count   = sum(r.category_count for r in rows)

    response_data = {
        "summary": summary,
        "totalAmount": total,
        "totalExpenses": count,
    }
    
    from datetime import datetime
    _cache.set(cache_key, {"data": response_data, "ts": datetime.now()})
    return response_data


# Expense categories constant
EXPENSE_CATEGORIES = [
    "Rent",
    "Electricity",
    "Salaries",
    "Maintenance",
    "Supplies",
    "Marketing",
    "Equipment",
    "Insurance",
    "Utilities",
    "Other"
]


@router.get("/categories")
@rate_limit("60/minute")
async def get_expense_categories(
    request: Request,
    _rbac=Depends(require_owner_or_manager)
):
    """Get list of expense categories."""
    return EXPENSE_CATEGORIES
