import logging
from fastapi import APIRouter, Depends, HTTPException, status, Request
from sqlalchemy.orm import Session, joinedload
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import update, delete, func, or_
from sqlalchemy.orm import selectinload
from typing import List, Optional
from datetime import datetime, date
from pydantic import BaseModel, Field, field_validator

from core.database import get_async_db
from core.dependencies import get_current_gym, require_owner_or_manager, get_branch_filter
from models import Gym, Invoice, Member, PaymentEvent
from schemas.invoice import InvoiceCreate, InvoiceResponse, PendingCreate, InvoiceItem
from core.audit_utils import log_audit
from core.rate_limit import rate_limit
from services.invoice_service import process_invoice_creation, process_invoice_payment

logger = logging.getLogger(__name__)
router = APIRouter()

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
    amount: float = Field(..., gt=0, le=10_000_000)
    paymentMode: str = Field(default="CASH", pattern="^(CASH|UPI|CARD|BANK|cash|upi|card|bank)$")
    notes: Optional[str] = Field(None, max_length=500)


_INVOICE_ALLOWED_FIELDS = {
    'id', 'memberId', 'customerName', 'invoiceDate', 'dueDate',
    'subTotal', 'tax', 'discount', 'total', 'status', 'paymentMode',
    'termsAndConditions', 'createdAt', 'updatedAt', 'lastEditedBy',
    'editReason', 'paidAmount',
}

def map_invoice_response(invoice: Invoice):
    # SEC-06: Explicit allowlist — never expose gymId, branchId, or future ORM columns
    i_dict = {field: getattr(invoice, field, None) for field in _INVOICE_ALLOWED_FIELDS}
    i_dict['_id'] = invoice.id

    # P2-1: Dynamically reconstruct standard JSON array for frontend consumption
    line_arr = invoice.lineItems if hasattr(invoice, "lineItems") and invoice.lineItems else []
    
    invoice_type = "Other"
    if invoice.editReason in ("Admission", "Renewal", "Re-Admission", "Protein"):
        invoice_type = invoice.editReason
    elif line_arr:
        desc = line_arr[0].description.lower()
        if "re-admission" in desc:
            invoice_type = "Re-Admission"
        elif "admission" in desc:
            invoice_type = "Admission"
        elif "renewal" in desc:
            invoice_type = "Renewal"
            
    i_dict["invoiceType"] = invoice_type
    
    i_dict["items"] = [
        {
            "description": li.description,
            "quantity": li.quantity,
            "rate": float(li.rate),
            "amount": float(li.amount)
        } for li in line_arr
    ]

    # ── Payment amounts ───────────────────────────────────────────────────────
    # FIX: trust Invoice.paidAmount directly — the authoritative column.
    # Removed the regex fallback that parsed "Paid: ₹NNN" from editReason;
    # that was a v1 workaround and could silently corrupt balances.
    paid_amount = invoice.paidAmount or 0
    total       = invoice.total or 0
    balance     = max(total - paid_amount, 0)

    i_dict["paidAmount"] = round(paid_amount, 2)
    i_dict["balance"]    = round(balance, 2)

    return InvoiceResponse.model_validate(i_dict).model_dump(by_alias=True)


@router.get("")
@router.get("/")
async def get_invoices(
    page: int = 1,
    page_size: int = 30,
    status_filter: Optional[str] = None,   # PENDING | PARTIAL | PAID
    member_id: Optional[str] = None,
    cursor: Optional[str] = None,          # BN-2: keyset cursor = last invoiceDate ISO string
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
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

    stmt = (stmt.options(selectinload(Invoice.lineItems))
               .order_by(Invoice.invoiceDate.desc())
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
    _rbac=Depends(require_owner_or_manager),   # SEC-HIGH-02: MANAGER+ can create invoices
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
            tax=data.tax or 0.0,
            discount=data.discount or 0.0,
            status=data.status,
            payment_mode=data.paymentMode,
            invoice_date=data.invoiceDate,
            due_date=data.dueDate,
            paid_amount_input=data.paidAmount,
            invoice_type=getattr(data, 'invoiceType', None),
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
              {"customerName": data.customerName, "total": new_invoice.total, "status": data.status},
              current_gym.username)
    await db.commit()
    await db.refresh(new_invoice)
    return map_invoice_response(new_invoice)


@router.post("/bulk-create", status_code=202)
@rate_limit("5/minute")
async def bulk_create_invoices(request: Request, data: BulkInvoiceCreate, current_gym: Gym = Depends(get_current_gym), db: AsyncSession = Depends(get_async_db)):
    """SW-06: Bulk create invoices — returns 202 with jobId for large imports."""
    import asyncio
    from core.background import create_job, update_job, complete_job, fail_job
    from core.database import AsyncSessionLocal

    invoices_list = [inv.model_dump(by_alias=True) for inv in data.invoices]

    # Small imports (≤100 rows) — process inline for snappy UX
    if len(invoices_list) <= 100:
        created_count = 0
        failed_count = 0
        batch_size = 100
        for i in range(0, len(invoices_list), batch_size):
            batch = invoices_list[i : i + batch_size]
            try:
                async with db.begin_nested():
                    for invoice_data in batch:
                        customer_name = invoice_data.get("CustomerName") or invoice_data.get("customerName")
                        if not customer_name:
                            continue
                        total_amount = float(invoice_data.get("Total") or invoice_data.get("total") or 0)
                        items = invoice_data.get("Items") or invoice_data.get("items")
                        if not items:
                            items = [{"description": "Imported Item", "quantity": 1, "rate": total_amount, "amount": total_amount}]
                        from models import InvoiceLineItem
                        line_models = [InvoiceLineItem(
                            description=it.get("description", "Item"),
                            quantity=it.get("quantity", 1),
                            rate=it.get("rate", total_amount),
                            amount=it.get("amount", total_amount)
                        ) for it in items]
                        
                        date_str = invoice_data.get("InvoiceDate") or invoice_data.get("invoiceDate")
                        status_val = (invoice_data.get("Status") or invoice_data.get("status") or "PAID").upper()
                        new_invoice = Invoice(
                            gymId=current_gym.id, customerName=customer_name, lineItems=line_models,
                            subTotal=total_amount, tax=0, discount=0, total=total_amount, status=status_val,
                            paymentMode=(invoice_data.get("PaymentMode") or invoice_data.get("paymentMode") or "CASH").upper(),
                            invoiceDate=date_str or date.today(),
                            dueDate=invoice_data.get("DueDate") or invoice_data.get("dueDate"),
                            paidAmount=total_amount if status_val == "PAID" else 0,
                            lastEditedBy=current_gym.username, editReason='Bulk Import'
                        )
                        db.add(new_invoice)
                        await db.flush()
                        if new_invoice.paidAmount and new_invoice.paidAmount > 0:
                            db.add(PaymentEvent(
                                invoiceId=new_invoice.id,
                                amount=new_invoice.paidAmount, paymentMode=new_invoice.paymentMode or "CASH",
                                notes="Bulk import", recordedBy=current_gym.username,
                            ))
                    await db.flush()
                created_count += len(batch)
            except Exception as e:
                logger.error("Bulk invoice batch %d failed: %s", i // batch_size, type(e).__name__)
                failed_count += len(batch)
                continue

        await db.commit()
        return {"message": f"Created {created_count} invoices, {failed_count} failed", "count": created_count, "failed": failed_count}

    # Large imports (>100 rows) — offload to background task
    job_id = await create_job(db, current_gym.id, "bulk_create_invoices", total=len(invoices_list))
    gym_id = current_gym.id
    gym_username = current_gym.username

    async def _bg_bulk_create_invoices():
        created_count = 0
        failed_count = 0
        batch_size = 100
        try:
            async with AsyncSessionLocal() as bg_db:
                from sqlalchemy import text
                await bg_db.execute(text("SET app.current_gym_id = :gym_id"), {"gym_id": gym_id})

                for i in range(0, len(invoices_list), batch_size):
                    batch = invoices_list[i : i + batch_size]
                    try:
                        async with bg_db.begin_nested():
                            for invoice_data in batch:
                                customer_name = invoice_data.get("CustomerName") or invoice_data.get("customerName")
                                if not customer_name:
                                    continue
                                total_amount = float(invoice_data.get("Total") or invoice_data.get("total") or 0)
                                items = invoice_data.get("Items") or invoice_data.get("items")
                                if not items:
                                    items = [{"description": "Imported Item", "quantity": 1, "rate": total_amount, "amount": total_amount}]
                                from models import InvoiceLineItem
                                line_models = [InvoiceLineItem(
                                    description=it.get("description", "Item"),
                                    quantity=it.get("quantity", 1),
                                    rate=it.get("rate", total_amount),
                                    amount=it.get("amount", total_amount)
                                ) for it in items]

                                date_str = invoice_data.get("InvoiceDate") or invoice_data.get("invoiceDate")
                                status_val = (invoice_data.get("Status") or invoice_data.get("status") or "PAID").upper()
                                new_invoice = Invoice(
                                    gymId=gym_id, customerName=customer_name, lineItems=line_models,
                                    subTotal=total_amount, tax=0, discount=0, total=total_amount, status=status_val,
                                    paymentMode=(invoice_data.get("PaymentMode") or invoice_data.get("paymentMode") or "CASH").upper(),
                                    invoiceDate=date_str or date.today(),
                                    dueDate=invoice_data.get("DueDate") or invoice_data.get("dueDate"),
                                    paidAmount=total_amount if status_val == "PAID" else 0,
                                    lastEditedBy=gym_username, editReason='Bulk Import'
                                )
                                bg_db.add(new_invoice)
                                await bg_db.flush()
                                if new_invoice.paidAmount and new_invoice.paidAmount > 0:
                                    bg_db.add(PaymentEvent(
                                        invoiceId=new_invoice.id,
                                        amount=new_invoice.paidAmount, paymentMode=new_invoice.paymentMode or "CASH",
                                        notes="Bulk import", recordedBy=gym_username,
                                    ))
                            await bg_db.flush()
                        created_count += len(batch)
                    except Exception as e:
                        logger.error("BG bulk invoice batch %d failed: %s", i // batch_size, type(e).__name__)
                        failed_count += len(batch)
                        continue
                    await update_job(bg_db, job_id, created_count + failed_count)

                await bg_db.commit()
            async with AsyncSessionLocal() as fin_db:
                await complete_job(fin_db, job_id, {"count": created_count, "failed": failed_count})
        except Exception as exc:
            logger.exception("BG bulk_create_invoices job %s crashed", job_id)
            async with AsyncSessionLocal() as err_db:
                await fail_job(err_db, job_id, str(exc))

    asyncio.create_task(_bg_bulk_create_invoices())
    return {"jobId": job_id, "message": f"Import of {len(invoices_list)} invoices started in background. Poll GET /api/jobs/{job_id} for status."}


@router.post("/bulk-delete")
async def bulk_delete_invoices(
    data: dict,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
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
        stmt = update(Invoice).where(
            Invoice.id.in_(ids),
            Invoice.gymId == current_gym.id
        ).values(isDeleted=True, deletedAt=datetime.now(timezone.utc))

        result = await db.execute(stmt)

        # WA-1: single summarized audit entry instead of N individual ones
        from core.audit_utils import log_audit
        log_audit(db, current_gym.id, "Invoice", "bulk", "DELETE",
                  {"count": result.rowcount, "requestedIds": len(ids)},
                  current_gym.username)
        from routers.dashboard import invalidate_dashboard_stats
        await invalidate_dashboard_stats(current_gym.id)
        await db.commit()
        return {"message": f"Deleted {result.rowcount} invoices", "count": result.rowcount}
    except Exception as e:
        await db.rollback()
        logger.error(str(e))
        raise HTTPException(status_code=500, detail="Operation failed. Please try again.")


@router.get("/{invoice_id}")
async def get_invoice(
    invoice_id: str, 
    current_gym: Gym = Depends(get_current_gym), 
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    stmt = select(Invoice).where(Invoice.id == invoice_id, Invoice.gymId == current_gym.id)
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
    if data.items is not None:
        invoice.items = data.items
    
    invoice.lastEditedBy = current_gym.username
    invoice.editReason = data.editReason or 'Invoice Updated'
    
    await db.commit()
    await db.refresh(invoice)
    return map_invoice_response(invoice)


@router.delete("/{invoice_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_invoice(
    invoice_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),   # SEC-02: MANAGER+ only
    ):
    stmt = select(Invoice).where(Invoice.id == invoice_id, Invoice.gymId == current_gym.id)
    res = await db.execute(stmt)
    invoice = res.scalars().first()
    if not invoice:
        raise HTTPException(status_code=404, detail="Invoice not found")

    # SCH-08: Soft-delete — preserves PaymentEvent history and audit trail
    from datetime import datetime, timezone
    invoice.isDeleted = True
    invoice.deletedAt = datetime.now(timezone.utc)
    await db.commit()
    return None


# MISSING-2: Payment history endpoint
@router.get("/{invoice_id}/payment-history")
async def get_payment_history(
    invoice_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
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
        "amount": e.amount,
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
    _rbac=Depends(require_owner_or_manager),   # SEC-HIGH-02: MANAGER+ can record payments
    ):
    amount = float(data.amount)
    mode   = str(data.paymentMode).upper()
    notes  = data.notes or ""

    # SW-04: Delegate core business logic
    try:
        invoice = await process_invoice_payment(
            db=db,
            invoice_id=invoice_id,
            gym_id=current_gym.id,
            gym_username=current_gym.username,
            amount=amount,
            payment_mode=mode,
            notes=notes
        )
    except ValueError as e:
        error_msg = str(e)
        if "not found" in error_msg.lower():
            raise HTTPException(status_code=404, detail=error_msg)
        elif "belong" in error_msg.lower():
            raise HTTPException(status_code=403, detail=error_msg)
        else:
            raise HTTPException(status_code=400, detail=error_msg)

    log_audit(db, current_gym.id, "Invoice", invoice.id, "UPDATE",
              {"action": "Payment", "amount": amount, "paymentMode": mode, "newStatus": invoice.status},
              current_gym.username)

    await db.commit()
    return map_invoice_response(invoice)


# ─── Pending Sub-Router ───────────────────────────────────────────────────────

import urllib.parse

pending_router = APIRouter(prefix="/pending")

def map_invoice_to_pending(invoice: Invoice):
    paid_amt = getattr(invoice, "paidAmount", 0) or 0
    if invoice.status == "PAID":
        paid_amt = invoice.total
        
    phone = None
    if invoice.member and hasattr(invoice.member, 'Mobile') and invoice.member.Mobile:
        raw_phone = str(invoice.member.Mobile)
        phone = f"******{raw_phone[-4:]}" if len(raw_phone) >= 4 else raw_phone

    return {
        "_id": invoice.id,
        "id": invoice.id,
        "gymId": invoice.gymId,
        "entityType": "member" if invoice.memberId else "external",
        "entityName": invoice.customerName or "Unknown",
        "phone": phone,
        "amount": invoice.total or 0,
        "paidAmount": paid_amt,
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
    page_size: int = 50,
    current_gym: Gym = Depends(get_current_gym),
    branch_filter: list | None = Depends(get_branch_filter),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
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

    stmt = stmt.order_by(Invoice.dueDate).offset((page - 1) * page_size).limit(page_size)
    res = await db.execute(stmt)
    invoices = res.scalars().all()

    return [map_invoice_to_pending(inv) for inv in invoices]

@pending_router.post("")
@pending_router.post("/")
async def create_pending_balance(
    data: PendingCreate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """Create a new pending balance (simplified invoice)."""
    # Simply create an invoice with one item representing the generic balance
    # We store the "EntityName" in customerName on the Invoice
    try:
        new_invoice = await process_invoice_creation(
            db=db,
            gym_id=current_gym.id,
            gym_username=current_gym.username,
            items=[{
                "description": f"Pending Balance ({data.entityType})",
                "quantity": 1,
                "rate": float(data.amount),
                "amount": float(data.amount)
            }],
            member_id=None,
            customer_name=data.entityName,
            status="PENDING",
            payment_mode="CASH",
            invoice_date=datetime.now(),
            due_date=data.dueDate,
            paid_amount_input=0.0,
            edit_reason=data.notes or f"Manual pending entry for {data.entityType}"
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    
    log_audit(db, current_gym.id, "Invoice", new_invoice.id, "CREATE_PENDING", 
              {"name": data.entityName, "amount": data.amount}, 
              current_gym.username)
    
    await db.commit()
    # To map efficiently back to response, but no member because it's newly created manual.
    return map_invoice_to_pending(new_invoice)

@pending_router.get("/summary")
async def get_pending_summary(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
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
    page_size: int = 50,
    current_gym: Gym = Depends(get_current_gym),
    branch_filter: list | None = Depends(get_branch_filter),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Get overdue pending balances — Issue-15: paginated + branch-filtered."""
    today = datetime.now().date()
    page_size = min(max(page_size, 1), 200)

    stmt = select(Invoice).options(joinedload(Invoice.member)).where(
        Invoice.gymId == current_gym.id,
        Invoice.status.in_(['PENDING', 'PARTIAL']),
        Invoice.dueDate < today,
        Invoice.isDeleted == False,
    )
    if branch_filter is not None:
        stmt = stmt.where(or_(Invoice.branchId.in_(branch_filter), Invoice.branchId.is_(None)))

    stmt = stmt.order_by(Invoice.dueDate).offset((page - 1) * page_size).limit(page_size)
    res = await db.execute(stmt)
    invoices = res.scalars().all()

    return [map_invoice_to_pending(inv) for inv in invoices]

@pending_router.get("/{pending_id}")
async def get_pending_balance(
    pending_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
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
    _rbac=Depends(require_owner_or_manager),
):
    """Record a payment against pending balance (invoice).
    Uses the same logic as pay_invoice internally.
    """
    return await pay_invoice(
        invoice_id=pending_id,
        data=data,
        current_gym=current_gym,
        db=db
    )

@pending_router.get("/{pending_id}/whatsapp-link")
async def get_whatsapp_reminder_link(
    pending_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db)
):
    """Generate WhatsApp reminder link."""
    stmt = select(Invoice).options(joinedload(Invoice.member)).where(
        Invoice.id == pending_id,
        Invoice.gymId == current_gym.id
    )
    res = await db.execute(stmt)
    invoice = res.scalars().first()
    
    if not invoice:
        raise HTTPException(status_code=404, detail="Pending balance not found")
    
    phone = None
    if invoice.member and hasattr(invoice.member, 'Mobile') and invoice.member.Mobile:
        phone = str(invoice.member.Mobile).replace("+", "").replace(" ", "")
        
    if not phone:
        raise HTTPException(status_code=400, detail="No phone number available")
    
    if not phone.startswith("91"):
        phone = "91" + phone
    
    remaining = invoice.total - getattr(invoice, "paidAmount", 0)
    customer_name = invoice.customerName or "Customer"
    
    message = f"Hi {customer_name}, this is a friendly reminder about your pending balance of ₹{remaining:.2f} at our gym."
    if invoice.dueDate:
        message += f" Due date: {invoice.dueDate.strftime('%Y-%m-%d')}."
    message += " Please clear at your earliest convenience. Thank you!"
    
    encoded_message = urllib.parse.quote(message)
    
    return {
        "link": f"https://web.whatsapp.com/send?phone={phone}&text={encoded_message}",
        "message": message,
        "phone": phone
    }

router.include_router(pending_router)
