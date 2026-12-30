import logging
from fastapi import APIRouter, Depends, HTTPException, status, Request, BackgroundTasks
from sqlalchemy.orm import Session, joinedload
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import update, delete, func, or_
from sqlalchemy.orm import selectinload
from typing import List, Optional
from datetime import datetime, date
from decimal import Decimal
from pydantic import BaseModel, Field, field_validator, model_validator

from core.database import get_async_db
from core.dependencies import get_current_gym, require_owner_or_manager, get_branch_filter, get_bill_creator
from core.format_utils import safe_orm_to_dict
from models import Branch, Gym, Invoice, Member, PaymentEvent
from schemas.invoice import InvoiceCreate, InvoiceResponse, PendingCreate, InvoiceItem
from core.audit_utils import log_audit
from core.rate_limit import rate_limit
from core.queries import invoice_overdue_filters
from core.idempotency import IdempotentRoute
from services.invoice_service import (
    process_invoice_creation,
    process_invoice_payment,
    PaymentConflictError,
    _to_decimal,
    _quantize_money,
)

logger = logging.getLogger(__name__)
router = APIRouter(route_class=IdempotentRoute)

# SEC-04/SEC-07: Strongly-typed update schema — prevents mass assignment of total/gymId
class InvoiceUpdateRequest(BaseModel):
    id: Optional[str] = None
    status: Optional[str] = None
    paymentMode: Optional[str] = None
    dueDate: Optional[date] = None
    customerName: Optional[str] = None
    editReason: Optional[str] = None
    items: Optional[List["InvoiceItem"]] = Field(None, max_length=50)  # SEC-07: typed + bounded
    # NOTE: total, subTotal, tax, discount, paidAmount, gymId are NOT accepted here.
    # Financial recalculation must happen through create_invoice or pay_invoice.


class BulkInvoiceCreate(BaseModel):
    invoices: List[InvoiceCreate]
    
    @field_validator("invoices")
    @classmethod
    def cap_size(cls, v):
        if len(v) > 100:
            raise ValueError("Max 100 invoices per bulk request")  # SEC-14: reduced from 1000
        return v

class PaymentRequest(BaseModel):
    amount: float = Field(..., ge=0, le=10_000_000)
    discount: float = Field(default=0, ge=0, le=10_000_000)
    paymentMode: str = Field(default="CASH", pattern="^(CASH|UPI|CARD|BANK|cash|upi|card|bank)$")
    notes: Optional[str] = Field(None, max_length=500)

    @model_validator(mode="after")
    def check_amount_and_discount(self):
        if self.amount <= 0 and self.discount <= 0:
            raise ValueError("Amount must be greater than zero")
        return self


_INVOICE_ALLOWED_FIELDS = {
    'id', 'memberId', 'customerName', 'customerPhone', 'invoiceDate', 'dueDate',
    'subTotal', 'tax', 'discount', 'total', 'status', 'paymentMode',
    'termsAndConditions', 'createdAt', 'updatedAt', 'lastEditedBy',
    'editReason', 'paidAmount',
}


def _detect_invoice_type(
    edit_reason: Optional[str],
    first_item_description: Optional[str],
) -> str:
    """Return the invoice type from editReason or the first item description."""
    # Billing writes reasons that start with the type, such as "New Admission | Paid: 100".
    # Match only the start, so a free-text reason ("Corrected admission fee") does not set the type.
    reason = (edit_reason or "").strip().lower()
    if reason.startswith(("re-admission", "readmission")):
        return "Re-Admission"
    if reason.startswith(("new admission", "admission")):
        return "Admission"
    if reason.startswith("renewal"):
        return "Renewal"
    if reason.startswith(("protein", "supplement")):
        return "Protein"

    desc = (first_item_description or "").lower()
    if "re-admission" in desc or "readmission" in desc:
        return "Re-Admission"
    if "admission" in desc:
        return "Admission"
    if "renewal" in desc:
        return "Renewal"

    return "Other"


def map_invoice_response(invoice: Invoice):
    # SEC-06: Explicit allowlist — never expose branchId or future ORM columns
    # We include gymId, id, and memberId explicitly cast to strings to satisfy InvoiceResponse validation.
    i_dict = safe_orm_to_dict(invoice, _INVOICE_ALLOWED_FIELDS)
    i_dict["id"] = str(invoice.id)
    i_dict["gymId"] = str(invoice.gymId)
    i_dict["memberId"] = str(invoice.memberId) if invoice.memberId else None

    # P2-1: Dynamically reconstruct standard JSON array for frontend consumption
    line_arr = invoice.lineItems if hasattr(invoice, "lineItems") and invoice.lineItems else []

    first_desc = line_arr[0].description if line_arr else None
    i_dict["invoiceType"] = _detect_invoice_type(invoice.editReason, first_desc)
    
    i_dict["items"] = [
        {
            "description": li.description,
            "quantity": li.quantity,
            "rate": float(_quantize_money(_to_decimal(li.rate))),
            "amount": float(_quantize_money(_to_decimal(li.amount))),
            "proteinStockId": str(li.proteinStockId) if li.proteinStockId else None,
        } for li in line_arr
    ]

    # ── Payment amounts ───────────────────────────────────────────────────────
    # FIX: trust Invoice.paidAmount directly — the authoritative column.
    # Removed the regex fallback that parsed "Paid: ₹NNN" from editReason;
    # that was a v1 workaround and could silently corrupt balances.
    paid_amount = _quantize_money(_to_decimal(invoice.paidAmount))
    total       = _quantize_money(_to_decimal(invoice.total))
    balance     = max(total - paid_amount, Decimal("0.00"))

    i_dict["paidAmount"] = float(paid_amount)
    i_dict["balance"]    = float(_quantize_money(balance))
    i_dict["createdBy"]  = invoice.lastEditedBy

    return InvoiceResponse.model_validate(i_dict).model_dump(by_alias=True)


@router.get("")
@router.get("/")
async def get_invoices(
    page: int = 1,
    page_size: int = 30,
    status_filter: Optional[str] = None,   # PENDING | PARTIAL | PAID
    member_id: Optional[str] = None,
    cursor: Optional[str] = None,          # BN-2: keyset cursor = last invoiceDate ISO string
    include_lines: bool = True,            # MED-B-06: set false to skip InvoiceLineItem join on list views
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
    _rbac=Depends(require_owner_or_manager),  # SEC-VULN-03: Protect financial data
    branch_filter: list | None = Depends(get_branch_filter),  # SEC-02: branch-level isolation
    ):
    """ARCH-06: Paginated invoice list. max page_size=500. Supports cursor pagination."""
    page_size = max(1, min(page_size, 500))

    # HIGH-04: Build base filters once; reuse for count + data query separately.
    # Avoids wrapping a selectinload-annotated stmt as a subquery for counting.
    base_filters = [
        Invoice.gymId == current_gym.id,
        Invoice.isDeleted == False,
    ]
    # SEC-02: restrict STAFF/MANAGER to their assigned branches
    if branch_filter is not None:
        base_filters.append(or_(Invoice.branchId.in_(branch_filter), Invoice.branchId.is_(None)))
    if status_filter:
        base_filters.append(Invoice.status == status_filter.upper())
    if member_id:
        base_filters.append(Invoice.memberId == member_id)

    # Simple count query — no selectinload, no ordering, no offset
    count_stmt = select(func.count(Invoice.id)).where(*base_filters)
    total = (await db.execute(count_stmt)).scalar() or 0

    stmt = select(Invoice).where(*base_filters)

    # BN-2: keyset pagination — O(1) at any depth when cursor provided
    # SCH-06: invoiceDate is now Date — cursor is a YYYY-MM-DD string
    if cursor:
        try:
            from datetime import date as _date
            cursor_date = _date.fromisoformat(cursor)
            stmt = stmt.where(Invoice.invoiceDate < cursor_date)
            offset = 0
        except (ValueError, TypeError):
            offset = (page - 1) * page_size
    else:
        offset = (page - 1) * page_size

    # MED-B-06: skip the InvoiceLineItem join when include_lines=false (default true for
    # backward compat). List views that don't need line-item detail should pass ?include_lines=false.
    if include_lines:
        stmt = stmt.options(selectinload(Invoice.lineItems))
    # Order same-day bills by creation time and ID so offset pages stay stable.
    stmt = (stmt.order_by(
                   Invoice.invoiceDate.desc(),
                   Invoice.createdAt.desc().nulls_last(),
                   Invoice.id.desc(),
               )
               .offset(offset)
               .limit(page_size + 1))
    inv_res = await db.execute(stmt)
    rows = inv_res.scalars().all()

    has_more = len(rows) > page_size
    invoices = rows[:page_size]

    total_pages = (total + page_size - 1) // page_size if page_size > 0 else 1
    next_cursor = invoices[-1].invoiceDate.isoformat() if invoices and has_more and invoices[-1].invoiceDate else None

    return {
        "data": [map_invoice_response(i) for i in invoices],
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
        "nextCursor": next_cursor,
    }



@router.post("", response_model=InvoiceResponse, status_code=status.HTTP_201_CREATED)
@router.post("/", response_model=InvoiceResponse, status_code=status.HTTP_201_CREATED)
@rate_limit("30/minute")
async def create_invoice(
    data: InvoiceCreate,
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    bill_creator: str = Depends(get_bill_creator),
    background_tasks: BackgroundTasks = None,
    ):
    # SW-04: Delegate core business logic to the service layer
    try:
        new_invoice = await process_invoice_creation(
            db=db,
            gym_id=current_gym.id,
            gym_username=current_gym.username,
            items=[item.model_dump() for item in data.items],
            member_id=data.memberId,
            customer_name=data.customerName,
            customer_phone=data.customerPhone,
            tax=Decimal(str(data.tax)) if data.tax is not None else Decimal("0.00"),
            discount=Decimal(str(data.discount)) if data.discount is not None else Decimal("0.00"),
            status=data.status,
            payment_mode=data.paymentMode,
            invoice_date=data.invoiceDate,
            due_date=data.dueDate,
            paid_amount_input=Decimal(str(data.paidAmount)) if data.paidAmount is not None else None,
            invoice_type=getattr(data, 'invoiceType', None),
            created_by=bill_creator,
        )
    except ValueError as e:
        # Map service layer ValueError to explicit HTTP responses
        error_msg = str(e)
        if "not found" in error_msg.lower():
            raise HTTPException(status_code=404, detail=error_msg)
        elif "does not belong" in error_msg.lower():
            raise HTTPException(status_code=403, detail=error_msg)
        else:
            raise HTTPException(status_code=400, detail=error_msg)

    log_audit(db, current_gym.id, "Invoice", new_invoice.id, "CREATE",
              {"customerName": data.customerName, "total": float(new_invoice.total or 0), "status": data.status},
              current_gym.username, background_tasks=background_tasks)
    await db.commit()
    # Eagerly load lineItems to prevent lazy-loading MissingGreenlet errors
    stmt = select(Invoice).options(selectinload(Invoice.lineItems)).where(Invoice.id == new_invoice.id, Invoice.gymId == current_gym.id)
    res = await db.execute(stmt)
    new_invoice = res.scalars().first()
    return map_invoice_response(new_invoice)


@router.post("/bulk-create", status_code=202)
@rate_limit("5/minute")
async def bulk_create_invoices(request: Request, data: BulkInvoiceCreate, current_gym: Gym = Depends(get_current_gym), db: AsyncSession = Depends(get_async_db),
    bill_creator: str = Depends(get_bill_creator),
    background_tasks: BackgroundTasks = None
):
    """SW-06: Bulk create invoices — returns 202 with jobId for large imports."""
    import asyncio
    from core.background import create_job

    invoices_list = [inv.model_dump(by_alias=True) for inv in data.invoices]

    gym_id = current_gym.id

    async def _invoice_batch_fn(bg_db, batch):
        from models import InvoiceLineItem, PaymentEvent
        for invoice_data in batch:
            customer_name = invoice_data.get("CustomerName") or invoice_data.get("customerName")
            if not customer_name:
                continue
            total_amount = _quantize_money(_to_decimal(invoice_data.get("Total") or invoice_data.get("total") or 0))
            items = invoice_data.get("Items") or invoice_data.get("items")
            if not items:
                items = [{"description": "Imported Item", "quantity": 1, "rate": total_amount, "amount": total_amount}]
            from services.invoice_service import validate_protein_stock_ids
            try:
                await validate_protein_stock_ids(bg_db, gym_id, [it.get("proteinStockId") for it in items])
            except ValueError:
                continue  # skip rows referencing unknown/foreign products
            line_models = [InvoiceLineItem(
                proteinStockId=it.get("proteinStockId") or None,
                description=it.get("description", "Item"),
                quantity=it.get("quantity", 1),
                rate=_quantize_money(_to_decimal(it.get("rate", total_amount))),
                amount=_quantize_money(_to_decimal(it.get("amount", total_amount))),
            ) for it in items]
            date_str = invoice_data.get("InvoiceDate") or invoice_data.get("invoiceDate")
            status_val = (invoice_data.get("Status") or invoice_data.get("status") or "PAID").upper()
            raw_paid = invoice_data.get("paidAmount")
            if status_val == "PAID":
                paid_val = total_amount
            elif status_val == "PARTIAL" and raw_paid is not None:
                paid_val = min(max(_quantize_money(_to_decimal(raw_paid)), Decimal("0.00")), total_amount)
            else:
                paid_val = Decimal("0.00")
            new_invoice = Invoice(
                gymId=gym_id,
                customerName=customer_name,
                customerPhone=invoice_data.get("CustomerPhone") or invoice_data.get("customerPhone"),
                lineItems=line_models,
                subTotal=total_amount, tax=Decimal("0.00"), discount=Decimal("0.00"), total=total_amount, status=status_val,
                paymentMode=(invoice_data.get("PaymentMode") or invoice_data.get("paymentMode") or "CASH").upper(),
                invoiceDate=date_str or date.today(),
                dueDate=invoice_data.get("DueDate") or invoice_data.get("dueDate"),
                paidAmount=paid_val,
                lastEditedBy=bill_creator, editReason=invoice_data.get("invoiceType") or 'Bulk Import',
            )
            bg_db.add(new_invoice)
            await bg_db.flush()
            if new_invoice.paidAmount and _to_decimal(new_invoice.paidAmount) > Decimal("0"):
                bg_db.add(PaymentEvent(
                    invoiceId=new_invoice.id,
                    amount=_quantize_money(_to_decimal(new_invoice.paidAmount)),
                    paymentMode=new_invoice.paymentMode or "CASH",
                    notes="Bulk import", recordedBy=bill_creator,
                ))
            from services.khata_link import link_invoice_to_khata
            await link_invoice_to_khata(bg_db, new_invoice)
        await bg_db.flush()

    from core.bulk import bulk_runner

    # Small imports (≤100 rows) — process inline for snappy UX
    if len(invoices_list) <= 100:
        created, failed = await bulk_runner(
            invoices_list, _invoice_batch_fn,
            gym_id=gym_id, job_label="bulk_create_invoices",
            inline=True, db=db
        )
        await db.commit()
        return {"message": f"Created {created} invoices, {failed} failed", "count": created, "failed": failed}

    # Large imports (>100 rows) — offload to background task
    job_id = await create_job(db, current_gym.id, "bulk_create_invoices", total=len(invoices_list))

    async def _bg_bulk_create_invoices():
        await bulk_runner(
            invoices_list, _invoice_batch_fn,
            gym_id=gym_id, job_id=job_id, job_label="bulk_create_invoices",
        )

    asyncio.create_task(_bg_bulk_create_invoices())
    return {"jobId": job_id, "message": f"Import of {len(invoices_list)} invoices started in background. Poll GET /api/jobs/{job_id} for status."}


@router.post("/bulk-delete")
async def bulk_delete_invoices(
    data: dict,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
    _rbac=Depends(require_owner_or_manager)
    ):
    """Bulk delete invoices (soft-delete)"""
    ids = data.get("ids", [])
    if not ids:
        raise HTTPException(status_code=400, detail="No IDs provided")

    # SEC-NEW-04: Cap bulk deletes to prevent oversized IN-clause queries
    MAX_BULK_DELETE = 500
    if len(ids) > MAX_BULK_DELETE:
        raise HTTPException(
            status_code=400,
            detail=f"Bulk delete limited to {MAX_BULK_DELETE} items per request. Got {len(ids)}.",
        )

    try:
        from datetime import datetime, timezone
        # Restore stock only for invoices not already deleted (exactly-once)
        live = await db.execute(select(Invoice.id).where(
            Invoice.id.in_(ids), Invoice.gymId == current_gym.id, Invoice.isDeleted == False
        ).with_for_update())
        live_ids = list(live.scalars().all())
        from services.invoice_service import restore_stock_for_invoices
        await restore_stock_for_invoices(db, current_gym.id, live_ids)
        stmt = update(Invoice).where(
            Invoice.id.in_(live_ids),
            Invoice.gymId == current_gym.id
        ).values(isDeleted=True, deletedAt=datetime.now(timezone.utc))

        result = await db.execute(stmt)

        # WA-1: single summarized audit entry instead of N individual ones
        from core.audit_utils import log_audit
        log_audit(db, current_gym.id, "Invoice", "bulk", "DELETE",
                  {"count": result.rowcount, "requestedIds": len(ids)},
                  current_gym.username, background_tasks=background_tasks)
        from routers.dashboard import invalidate_dashboard_stats
        await invalidate_dashboard_stats(current_gym.id)
        await db.commit()
        return {"message": f"Deleted {result.rowcount} invoices", "count": result.rowcount}
    except Exception as e:
        await db.rollback()
        logger.error(str(e))
        raise HTTPException(status_code=500, detail="Operation failed. Please try again.")


# ─── Pending Sub-Router ───────────────────────────────────────────────────────

import urllib.parse

pending_router = APIRouter(prefix="/pending", route_class=IdempotentRoute)

def map_invoice_to_pending(invoice: Invoice):
    total_amt = _quantize_money(_to_decimal(invoice.total))
    paid_amt = _quantize_money(_to_decimal(getattr(invoice, "paidAmount", None)))
    if invoice.status == "PAID":
        paid_amt = total_amt
        
    phone = None
    if invoice.member and hasattr(invoice.member, 'Mobile') and invoice.member.Mobile:
        raw_phone = str(invoice.member.Mobile)
        phone = f"******{raw_phone[-4:]}" if len(raw_phone) >= 4 else raw_phone
    elif hasattr(invoice, 'customerPhone') and invoice.customerPhone:
        raw_phone = str(invoice.customerPhone)
        phone = f"******{raw_phone[-4:]}" if len(raw_phone) >= 4 else raw_phone

    return {
        "_id": str(invoice.id),
        "id": str(invoice.id),
        "gymId": str(invoice.gymId),
        "entityType": "member" if invoice.memberId else "external",
        "entityName": invoice.customerName or "Unknown",
        "phone": phone,
        "amount": float(total_amt),
        "paidAmount": float(paid_amt),
        "dueDate": invoice.dueDate.strftime('%Y-%m-%d') if invoice.dueDate else None,
        "status": invoice.status.lower() if invoice.status else "pending",
        "notes": invoice.editReason
    }

@pending_router.get("")
@pending_router.get("/")
async def get_pending_balances(
    status_filter: Optional[str] = None,
    entity_type: Optional[str] = None,
    page: int = 1,
    page_size: int = 200,
    current_gym: Gym = Depends(get_current_gym),
    branch_filter: list | None = Depends(get_branch_filter),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
):
    """Get pending balances — Issue-14: paginated + branch-filtered."""
    page_size = min(max(page_size, 1), 200)
    stmt = select(Invoice).options(joinedload(Invoice.member)).where(
        Invoice.gymId == current_gym.id,
        Invoice.isDeleted == False,
    )
    if branch_filter is not None:
        stmt = stmt.where(or_(Invoice.branchId.in_(branch_filter), Invoice.branchId.is_(None)))

    if status_filter:
        stmt = stmt.where(Invoice.status == status_filter.upper())
    else:
        stmt = stmt.where(Invoice.status.in_(['PENDING', 'PARTIAL']))

    if entity_type == 'member':
        stmt = stmt.where(Invoice.memberId != None)
    elif entity_type == 'external':
        stmt = stmt.where(Invoice.memberId == None)

    # Order equal due dates by creation time and ID so pages stay stable.
    stmt = (
        stmt.order_by(
            Invoice.dueDate.asc().nulls_last(),
            Invoice.createdAt.asc().nulls_last(),
            Invoice.id.asc(),
        )
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    res = await db.execute(stmt)
    invoices = res.scalars().all()

    return [map_invoice_to_pending(inv) for inv in invoices]

@pending_router.post("")
@pending_router.post("/")
async def create_pending_balance(
    data: PendingCreate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    bill_creator: str = Depends(get_bill_creator),
    background_tasks: BackgroundTasks = None,
):
    """Create a new pending balance (simplified invoice)."""
    # Simply create an invoice with one item representing the generic balance
    # We store the "EntityName" in customerName on the Invoice
    try:
        pending_amount = _quantize_money(Decimal(str(data.amount)))
        new_invoice = await process_invoice_creation(
            db=db,
            gym_id=current_gym.id,
            gym_username=current_gym.username,
            items=[{
                "description": f"Pending Balance ({data.entityType})",
                "quantity": 1,
                "rate": pending_amount,
                "amount": pending_amount
            }],
            member_id=None,
            customer_name=data.entityName,
            customer_phone=data.phone,
            status="PENDING",
            payment_mode="CASH",
            invoice_date=datetime.now(),
            due_date=data.dueDate,
            paid_amount_input=Decimal("0.00"),
            edit_reason=data.notes or f"Manual pending entry for {data.entityType}",
            created_by=bill_creator,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    
    log_audit(db, current_gym.id, "Invoice", new_invoice.id, "CREATE_PENDING", 
              {"name": data.entityName, "amount": float(pending_amount)}, 
              current_gym.username, background_tasks=background_tasks)
    
    await db.commit()
    # To map efficiently back to response, but no member because it's newly created manual.
    return map_invoice_to_pending(new_invoice)

@pending_router.get("/summary")
async def get_pending_summary(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
):
    """Get pending balance summary from invoices.
    Optimized: Uses a single SQL aggregate instead of downloading all rows.
    """
    from sqlalchemy import select, func, literal_column
    from datetime import datetime
    
    today = datetime.now().date()
    
    # 2.5 Pending Summary — single SQL aggregate avoiding Python OOM at scale
    stmt = select(
        func.count().label("totalCount"),
        func.coalesce(func.sum(Invoice.total - func.coalesce(Invoice.paidAmount, 0)), 0).label("totalPending"),
        func.count().filter(Invoice.dueDate < today).label("overdueCount"),
        func.coalesce(func.sum(Invoice.total - func.coalesce(Invoice.paidAmount, 0)).filter(Invoice.memberId.isnot(None)), 0).label("memberPending"),
        func.coalesce(func.sum(Invoice.total - func.coalesce(Invoice.paidAmount, 0)).filter(Invoice.memberId.is_(None)), 0).label("externalPending")
    ).where(
        Invoice.gymId == current_gym.id,
        Invoice.status.in_(['PENDING', 'PARTIAL']),
        Invoice.isDeleted == False
    )
    
    res = await db.execute(stmt)
    row = res.first()
    
    return {
        "totalPending": round(float(getattr(row, "totalPending", 0) or 0), 2),
        "byType": {
            "member": round(float(getattr(row, "memberPending", 0) or 0), 2),
            "external": round(float(getattr(row, "externalPending", 0) or 0), 2)
        },
        "totalCount": int(getattr(row, "totalCount", 0) or 0),
        "overdueCount": int(getattr(row, "overdueCount", 0) or 0)
    }

@pending_router.get("/overdue")
async def get_overdue_balances(
    page: int = 1,
    page_size: int = 200,
    current_gym: Gym = Depends(get_current_gym),
    branch_filter: list | None = Depends(get_branch_filter),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
):
    """Get overdue pending balances — Issue-15: paginated + branch-filtered."""
    today = datetime.now().date()
    page_size = min(max(page_size, 1), 200)

    stmt = select(Invoice).options(joinedload(Invoice.member)).where(
        Invoice.gymId == current_gym.id,
        *invoice_overdue_filters(today),
    )
    if branch_filter is not None:
        stmt = stmt.where(or_(Invoice.branchId.in_(branch_filter), Invoice.branchId.is_(None)))

    # Order equal due dates by creation time and ID so pages stay stable.
    stmt = (
        stmt.order_by(
            Invoice.dueDate.asc().nulls_last(),
            Invoice.createdAt.asc().nulls_last(),
            Invoice.id.asc(),
        )
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    res = await db.execute(stmt)
    invoices = res.scalars().all()

    return [map_invoice_to_pending(inv) for inv in invoices]

@pending_router.get("/{pending_id}")
async def get_pending_balance(
    pending_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
):
    """Get single pending balance from invoice."""
    stmt = select(Invoice).options(joinedload(Invoice.member)).where(
        Invoice.id == pending_id,
        Invoice.gymId == current_gym.id
    )
    res = await db.execute(stmt)
    invoice = res.scalars().first()
    
    if not invoice:
        raise HTTPException(status_code=404, detail="Pending balance not found")
    
    return map_invoice_to_pending(invoice)

@pending_router.post("/{pending_id}/pay")
async def record_payment(
    pending_id: str,
    data: PaymentRequest,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    bill_creator: str = Depends(get_bill_creator),
    background_tasks: BackgroundTasks = None,
):
    """Record a payment against pending balance (invoice).
    Uses the same logic as pay_invoice internally.
    """
    return await pay_invoice(
        invoice_id=pending_id,
        data=data,
        current_gym=current_gym,
        db=db,
        bill_creator=bill_creator,
        background_tasks=background_tasks,
    )

@pending_router.get("/{pending_id}/whatsapp-link")
async def get_whatsapp_reminder_link(
    pending_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None
):
    """Payment reminder: message, phone and the values for the reminder image."""
    stmt = select(Invoice).options(joinedload(Invoice.member), selectinload(Invoice.lineItems)).where(
        Invoice.id == pending_id,
        Invoice.gymId == current_gym.id
    )
    res = await db.execute(stmt)
    invoice = res.scalars().first()

    if not invoice:
        raise HTTPException(status_code=404, detail="Pending balance not found")

    member = invoice.member
    raw_phone = (member and (member.Whatsapp or member.Mobile)) or invoice.customerPhone or ""
    phone = "".join(ch for ch in str(raw_phone) if ch.isdigit())
    if not phone:
        raise HTTPException(status_code=400, detail="No phone number available")
    # A 10-digit number can also start with 91, so check the length.
    if len(phone) == 10:
        phone = "91" + phone

    branch_res = await db.execute(
        select(Branch).where(Branch.gymId == current_gym.id).order_by(Branch.isDefault.desc()).limit(1)
    )
    branch = branch_res.scalars().first()
    gym_name = (branch and (branch.displayName or branch.name)) or current_gym.gymname

    remaining = max(_to_decimal(invoice.total) - _to_decimal(getattr(invoice, "paidAmount", None)), Decimal("0.00"))
    amount_text = f"{remaining:,.2f}".removesuffix(".00")
    customer_name = invoice.customerName or "Customer"
    due_date = invoice.dueDate.strftime("%d/%m/%Y") if invoice.dueDate else None
    items = [item.description for item in invoice.lineItems if item.description and item.amount >= 0]
    purpose = items[0] + (f" + {len(items) - 1} more" if len(items) > 1 else "") if items else None

    message = f"Hi {customer_name}, your payment of ₹{amount_text} to {gym_name} is pending."
    if due_date:
        message += f" Due date: {due_date}."
    message += " Please pay at your earliest convenience. Thank you!"

    return {
        "link": f"https://web.whatsapp.com/send?phone={phone}&text={urllib.parse.quote(message)}",
        "message": message,
        "phone": phone,
        "gymName": gym_name,
        "customerName": customer_name,
        "amount": float(remaining),
        "dueDate": due_date,
        "purpose": purpose,
    }

router.include_router(pending_router)


@router.get("/{invoice_id}")
async def get_invoice(
    invoice_id: str, 
    current_gym: Gym = Depends(get_current_gym), 
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
    _rbac=Depends(require_owner_or_manager)
):
    stmt = select(Invoice).options(selectinload(Invoice.lineItems)).where(Invoice.id == invoice_id, Invoice.gymId == current_gym.id)
    res = await db.execute(stmt)
    invoice = res.scalars().first()
    if not invoice:
        raise HTTPException(status_code=404, detail="Invoice not found")
    return map_invoice_response(invoice)


@router.patch("/update")
@rate_limit("10/minute")
async def update_invoice(
    data: InvoiceUpdateRequest,   # SEC-04: typed schema, not raw dict
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
    _rbac=Depends(require_owner_or_manager),
    ):
    invoice_id = data.id
    if not invoice_id:
        raise HTTPException(status_code=400, detail="Invoice ID required")
    
    stmt = select(Invoice).where(Invoice.id == invoice_id, Invoice.gymId == current_gym.id)
    res = await db.execute(stmt)
    invoice = res.scalars().first()
    if not invoice:
        raise HTTPException(status_code=404, detail="Invoice not found")
    
    # SEC-04: Only safe, explicitly listed fields can be changed.
    # Financial fields (total, subTotal, tax, discount, paidAmount, gymId) are NOT here.
    if data.status is not None:
        invoice.status = data.status
    if data.paymentMode is not None:
        invoice.paymentMode = data.paymentMode
    if data.dueDate is not None:
        invoice.dueDate = data.dueDate
    if data.customerName is not None:
        invoice.customerName = data.customerName
    # Read the old lines first. They give the bill type and the product links.
    from models import InvoiceLineItem
    from services.khata_link import detect_invoice_type
    old_lines_res = await db.execute(
        select(InvoiceLineItem).where(InvoiceLineItem.invoiceId == invoice.id)
    )
    old_lines = sorted(
        old_lines_res.scalars().all(),
        key=lambda li: (li.createdAt is None, li.createdAt or datetime.min, str(li.id)),
    )
    old_type = detect_invoice_type(
        invoice.editReason,
        old_lines[0].description if old_lines else None,
        has_protein_stock=any(li.proteinStockId is not None for li in old_lines),
    )

    if data.items is not None:
        await db.execute(
            delete(InvoiceLineItem).where(InvoiceLineItem.invoiceId == invoice.id)
        )
        # Keep a product link when its line stays. An edit cannot add a new link.
        linked = [li for li in old_lines if li.proteinStockId is not None]
        for item in data.items:
            sent_id = str(item.proteinStockId) if item.proteinStockId else None
            kept = next((li for li in linked if str(li.proteinStockId) == sent_id), None) or next(
                (li for li in linked if li.description == item.description), None
            )
            if kept is not None:
                linked.remove(kept)
            db.add(InvoiceLineItem(
                proteinStockId=kept.proteinStockId if kept is not None else None,
                invoiceId=invoice.id,
                description=item.description,
                quantity=item.quantity,
                rate=_quantize_money(_to_decimal(item.rate)),
                amount=_quantize_money(_to_decimal(item.amount)),
            ))

    # Keep the bill type: put it at the start of the new reason when necessary.
    reason = data.editReason or 'Invoice Updated'
    first_desc = data.items[0].description if data.items else (
        old_lines[0].description if old_lines else None
    )
    if detect_invoice_type(reason, first_desc) != old_type:
        label = {"Admission": "New Admission", "Other": "Updated"}.get(old_type, old_type)
        reason = f"{label} | {reason}"
    invoice.editReason = reason
    await db.flush()

    from services.khata_link import link_invoice_to_khata
    await link_invoice_to_khata(db, invoice)

    await db.commit()
    stmt = select(Invoice).options(selectinload(Invoice.lineItems)).where(Invoice.id == invoice.id, Invoice.gymId == current_gym.id)
    res = await db.execute(stmt)
    invoice = res.scalars().first()
    return map_invoice_response(invoice)


@router.delete("/{invoice_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_invoice(
    invoice_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
    _rbac=Depends(require_owner_or_manager),   # SEC-02: MANAGER+ only
    ):
    stmt = select(Invoice).where(Invoice.id == invoice_id, Invoice.gymId == current_gym.id).with_for_update()
    res = await db.execute(stmt)
    invoice = res.scalars().first()
    if not invoice:
        raise HTTPException(status_code=404, detail="Invoice not found")
    if invoice.isDeleted:
        return None  # already deleted: idempotent, no second stock restore

    from services.invoice_service import restore_stock_for_invoices
    await restore_stock_for_invoices(db, current_gym.id, [invoice.id])

    # SCH-08: Soft-delete — preserves PaymentEvent history and audit trail
    from datetime import datetime, timezone
    invoice.isDeleted = True
    invoice.deletedAt = datetime.now(timezone.utc)
    await db.commit()
    from routers.dashboard import invalidate_dashboard_stats
    await invalidate_dashboard_stats(current_gym.id)
    return None


# MISSING-2: Payment history endpoint
@router.get("/{invoice_id}/payment-history")
async def get_payment_history(
    invoice_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
    _rbac=Depends(require_owner_or_manager)
    ):
    stmt = select(Invoice).where(
        Invoice.id == invoice_id,
        Invoice.gymId == current_gym.id
    )
    res = await db.execute(stmt)
    invoice = res.scalars().first()
    if not invoice:
        raise HTTPException(status_code=404, detail="Invoice not found")

    p_stmt = select(PaymentEvent).where(
        PaymentEvent.invoiceId == invoice_id
    ).order_by(PaymentEvent.createdAt.asc())
    p_res = await db.execute(p_stmt)
    events = p_res.scalars().all()

    return [{
        "id": e.id,
        "amount": float(_quantize_money(_to_decimal(e.amount))),
        "paymentMode": e.paymentMode,
        "notes": e.notes,
        "recordedBy": e.recordedBy,
        "createdAt": e.createdAt.isoformat() if e.createdAt else None,
    } for e in events]



@router.post("/{invoice_id}/pay")
async def pay_invoice(
    invoice_id: str,
    data: PaymentRequest,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    bill_creator: str = Depends(get_bill_creator),
    background_tasks: BackgroundTasks = None,
    ):
    amount = Decimal(str(data.amount))
    discount = Decimal(str(data.discount))
    mode   = str(data.paymentMode).upper()
    notes  = data.notes or ""

    # SW-04: Delegate core business logic
    try:
        invoice = await process_invoice_payment(
            db=db,
            invoice_id=invoice_id,
            gym_id=current_gym.id,
            gym_username=bill_creator,
            amount=amount,
            payment_mode=mode,
            notes=notes,
            discount=discount,
        )
    except PaymentConflictError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except ValueError as e:
        error_msg = str(e)
        if "not found" in error_msg.lower():
            raise HTTPException(status_code=404, detail=error_msg)
        elif "belong" in error_msg.lower():
            raise HTTPException(status_code=403, detail=error_msg)
        else:
            raise HTTPException(status_code=400, detail=error_msg)

    changes = {"action": "Payment", "amount": float(amount), "paymentMode": mode, "newStatus": invoice.status}
    if discount > 0:
        changes["discount"] = float(discount)
    log_audit(db, current_gym.id, "Invoice", invoice.id, "UPDATE",
              changes, bill_creator, background_tasks=background_tasks)

    await db.commit()
    from routers.dashboard import invalidate_dashboard_stats
    await invalidate_dashboard_stats(current_gym.id)
    
    stmt = select(Invoice).options(selectinload(Invoice.lineItems)).where(Invoice.id == invoice.id, Invoice.gymId == current_gym.id)
    res = await db.execute(stmt)
    invoice = res.scalars().first()
    return map_invoice_response(invoice)
