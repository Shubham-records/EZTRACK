from datetime import datetime, date, time
from uuid import uuid4
from decimal import Decimal, ROUND_HALF_UP
from typing import Optional, List, Dict, Any, Union
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from models import Invoice, InvoiceLineItem, PaymentEvent, Member, GymSettings
from core.bill_gst import detect_invoice_type, gst_percent_for
from schemas.khata import IST, today_ist
from services.bill_money import bill_due, bill_paid

_TWO_PLACES = Decimal("0.01")


def _to_decimal(value: Any) -> Decimal:
    """Convert numeric inputs to Decimal without binary float drift."""
    if value is None:
        return Decimal("0")
    if isinstance(value, Decimal):
        return value
    return Decimal(str(value))


def _quantize_money(value: Decimal) -> Decimal:
    return value.quantize(_TWO_PLACES, rounding=ROUND_HALF_UP)

async def _read_gst_percent(db, gym_id, bill_type: str) -> Optional[Decimal]:
    """Read the GST percent for a new bill.

    Do not use the settings cache. The bill keeps this value, and the cache can be old.
    Select the columns, so that an object in the session does not hide the database value.
    """
    res = await db.execute(select(GymSettings.__table__).where(GymSettings.gymId == gym_id))
    return gst_percent_for(res.first(), bill_type)


async def validate_protein_stock_ids(db, gym_id, ids) -> None:
    """Raise ValueError unless every non-empty id is a ProteinStock of this gym (tenant isolation)."""
    from uuid import UUID
    from models import ProteinStock
    wanted = set()
    for raw in ids:
        if not raw:
            continue
        try:
            wanted.add(UUID(str(raw)))
        except ValueError:
            raise ValueError("Invalid proteinStockId")
    if not wanted:
        return
    res = await db.execute(
        select(ProteinStock.id).where(ProteinStock.id.in_(wanted), ProteinStock.gymId == gym_id)
    )
    if len(set(res.scalars().all())) != len(wanted):
        raise ValueError("Invalid proteinStockId: product not found for this gym")


async def restore_stock_for_invoices(db, gym_id, invoice_ids) -> int:
    """Put stock back for linked line items of the given invoices (caller guarantees they were
    not already deleted). Uses the same adjustment-lot + resync mechanism as adjust-stock."""
    from collections import defaultdict
    from models import InvoiceLineItem, ProteinLot, ProteinStock
    from routers.proteins import _resync_protein_quantity
    if not invoice_ids:
        return 0
    res = await db.execute(
        select(InvoiceLineItem.proteinStockId, InvoiceLineItem.quantity)
        .join(Invoice, Invoice.id == InvoiceLineItem.invoiceId)
        .where(
            InvoiceLineItem.invoiceId.in_(invoice_ids),
            Invoice.gymId == gym_id,
            InvoiceLineItem.proteinStockId.isnot(None),
        )
    )
    totals = defaultdict(int)
    for pid, qty in res.all():
        totals[pid] += int(qty or 0)
    restored = 0
    for pid, qty in totals.items():
        if qty <= 0:
            continue
        pres = await db.execute(
            select(ProteinStock).where(ProteinStock.id == pid, ProteinStock.gymId == gym_id)
        )
        protein = pres.scalars().first()
        if not protein:
            continue
        db.add(ProteinLot(
            gymId=gym_id, proteinId=protein.id, lotNumber="ADJ-Invoice deleted",
            quantity=qty, purchasePrice=protein.LandingPrice,
            sellingPrice=protein.SellingPrice, expiryDate=protein.ExpiryDate,
        ))
        await db.flush()
        await _resync_protein_quantity(db, protein.id, gym_id, delta=qty)
        restored += 1
    return restored


async def create_membership_invoice(
    db: AsyncSession,
    gym_id: str,
    gym_username: str,
    member_id: str,
    member_name: str,
    plan_type: str,
    plan_period: str,
    last_payment_amount: Union[Decimal, float],
    paid_amount: Union[Decimal, float],
    payment_mode: str,
    admission_price: Union[Decimal, float] = Decimal("0.00"),
    extra_amount: Union[Decimal, float] = Decimal("0.00"),
    pt_amount: Union[Decimal, float] = Decimal("0.00"),
    pt_plan_type: Optional[str] = None,
    pt_plan_period: Optional[str] = None,
    invoice_type: str = "New Admission",
    invoice_date: Optional[date] = None,
    plan_list_price: Optional[Union[Decimal, float]] = None,
    created_by: Optional[str] = None,
) -> Invoice:
    """
    Create an Invoice and PaymentEvent for admission, re-admission, or renewal.
    Caller handles commit and audit logging.
    """
    items = []

    total_amount = _quantize_money(_to_decimal(last_payment_amount))
    paid_dec = _quantize_money(_to_decimal(paid_amount))
    admission_dec = _quantize_money(_to_decimal(admission_price))
    extra_dec = _quantize_money(_to_decimal(extra_amount))
    pt_dec = _quantize_money(_to_decimal(pt_amount))

    plan_desc = f"{plan_type} - {plan_period}" if plan_period else f"{plan_type}"
    is_readmission = (invoice_type or "").strip().lower() in ("re-admission", "readmission")
    fee_label = "Re-admission Fee" if is_readmission else "Admission Fee"

    discount_dec = Decimal("0.00")
    sub_total_dec = total_amount
    base_plan_price = total_amount - admission_dec - extra_dec - pt_dec

    if plan_list_price is not None:
        list_price_dec = _quantize_money(_to_decimal(plan_list_price))
        expected_sum = _quantize_money(list_price_dec + admission_dec + extra_dec + pt_dec)
        if total_amount < expected_sum:
            # Keep the list price on the plan line and add a negative Discount line.
            discount_dec = _quantize_money(expected_sum - total_amount)
            sub_total_dec = expected_sum
            base_plan_price = list_price_dec

    if base_plan_price > 0:
        items.append({
            "description": plan_desc,
            "quantity": 1,
            "rate": base_plan_price,
            "amount": base_plan_price,
        })

    if admission_dec > 0:
        items.append({
            "description": fee_label,
            "quantity": 1,
            "rate": admission_dec,
            "amount": admission_dec,
        })

    if extra_dec > 0:
        items.append({
            "description": "Extra Charges",
            "quantity": 1,
            "rate": extra_dec,
            "amount": extra_dec,
        })

    if pt_dec > 0:
        pt_desc = f"Personal Training - {pt_plan_type or 'PT'}" + (f" ({pt_plan_period})" if pt_plan_period else "")
        items.append({
            "description": pt_desc,
            "quantity": 1,
            "rate": pt_dec,
            "amount": pt_dec,
        })

    if discount_dec > 0:
        items.append({
            "description": "Discount",
            "quantity": 1,
            "rate": -discount_dec,
            "amount": -discount_dec,
        })

    # A full discount leaves nothing to pay.
    if total_amount <= 0:
        paid_dec = Decimal("0.00")

    # Calculate payment details
    balance = max(Decimal("0.00"), total_amount - paid_dec)

    payment_status = 'PAID'
    if balance > 0:
        payment_status = 'PARTIAL' if paid_dec > 0 else 'PENDING'

    line_models = [
        InvoiceLineItem(
            description=item["description"],
            quantity=item["quantity"],
            rate=item["rate"],
            amount=item["amount"]
        ) for item in items
    ]

    creator_name = created_by or gym_username
    bill_type = detect_invoice_type(invoice_type, items[0]["description"] if items else None)
    gst_percent = await _read_gst_percent(db, gym_id, bill_type)

    new_invoice = Invoice(
        gymId=gym_id,
        memberId=member_id,
        customerName=member_name,
        invoiceDate=invoice_date or datetime.now().date(),
        lineItems=line_models,
        subTotal=sub_total_dec,
        total=total_amount,
        status=payment_status,
        paymentMode=payment_mode,
        tax=Decimal("0.00"),
        gstPercent=gst_percent,
        discount=discount_dec,
        paidAmount=paid_dec,
        lastEditedBy=creator_name,
        editReason=f"{invoice_type} | Paid: ₹{paid_dec:.0f} | Balance: ₹{balance:.0f}" if payment_status != 'PAID' else invoice_type
    )
    db.add(new_invoice)
    await db.flush()

    # Insert PaymentEvent for invoice paidAmount sync
    if paid_dec > 0:
        db.add(PaymentEvent(
            invoiceId=new_invoice.id,
            amount=paid_dec,
            paymentMode=payment_mode or "CASH",
            notes=invoice_type,
            recordedBy=creator_name,
        ))

    from services.khata_link import link_invoice_to_khata
    await link_invoice_to_khata(db, new_invoice)

    return new_invoice

async def process_invoice_creation(
    db: AsyncSession,
    gym_id: str,
    gym_username: str,
    items: List[Dict[str, Any]],
    member_id: Optional[str] = None,
    customer_name: Optional[str] = None,
    customer_phone: Optional[str] = None,
    tax: Union[Decimal, float] = Decimal("0.00"),
    discount: Union[Decimal, float] = Decimal("0.00"),
    status: str = "PAID",
    payment_mode: str = "CASH",
    invoice_date: Optional[datetime] = None,
    due_date: Optional[date] = None,
    paid_amount_input: Optional[Union[Decimal, float]] = None,
    invoice_type: Optional[str] = None,
    edit_reason: Optional[str] = None,
    created_by: Optional[str] = None,
    apply_gst: bool = True,
    khata_customer_id: Optional[str] = None,
) -> Invoice:
    """
    Core business logic for creating a generic invoice.
    Can be called by API routes or background jobs (e.g. auto-renewal).
    Raises ValueError for invalid business constraints.
    
    AUDIT-FIX (P0-2 / CLIENT-01): Server-side total recomputation.
    The backend NEVER trusts client-sent total/subTotal. It recomputes from items.
    """
    # SCH-NORM-01: Cross-tenant guard (filter in SQL to avoid leaking member existence)
    if member_id:
        stmt = select(Member).where(
            Member.id == member_id,
            Member.gymId == gym_id,
            Member.isDeleted == False,
        )
        mem_res = await db.execute(stmt)
        member = mem_res.scalars().first()
        
        if not member:
            raise ValueError("Member not found")

    khata_customer_uuid = None
    if khata_customer_id is not None:
        # A wrong or deleted customer must not stop the bill. The link checks the gym.
        from uuid import UUID
        try:
            khata_customer_uuid = UUID(str(khata_customer_id))
        except (ValueError, TypeError):
            khata_customer_uuid = None

    # AUDIT-FIX (P0-2 / CLIENT-01): Server-side total recomputation.
    # Never trust client-sent total/subTotal — recompute from line items.
    if not items or len(items) == 0:
        raise ValueError("Invoice must have at least one line item")

    validated_items = []
    sub_total = Decimal("0.00")
    for item in items:
        qty = max(int(item.get("quantity", 1) or 1), 1)
        rate_raw = _to_decimal(item.get("rate", 0) or 0)
        # Multiply first, round once (matches previous round(qty * rate, 2) behaviour).
        computed_amount = _quantize_money(_to_decimal(qty) * rate_raw)
        rate = _quantize_money(rate_raw)
        validated_items.append({
            "description": str(item.get("description", "Item")),
            "quantity": qty,
            "rate": rate,
            "amount": computed_amount,  # Server-recomputed, not client-sent
            "proteinStockId": item.get("proteinStockId"),
        })
        sub_total += computed_amount

    sub_total = _quantize_money(sub_total)
    tax_dec = max(_quantize_money(_to_decimal(tax)), Decimal("0.00"))
    discount_dec = max(_quantize_money(_to_decimal(discount)), Decimal("0.00"))
    total = _quantize_money(sub_total + tax_dec - discount_dec)
    total = max(total, Decimal("0.00"))  # Prevent negative totals
    
    paid = _quantize_money(_to_decimal(paid_amount_input)) if paid_amount_input is not None else total
    if status == "PENDING":
        paid = Decimal("0.00")
    elif status == "PAID":
        paid = total
    # Cap paid at total to prevent overpayment
    paid = min(max(paid, Decimal("0.00")), total)
        
    # SCH-06: invoiceDate is Date — coerce invoice_date to a date object
    _raw_date = invoice_date or datetime.now()
    actual_invoice_date = _raw_date.date() if isinstance(_raw_date, datetime) else _raw_date
    actual_edit_reason = edit_reason or (invoice_type if invoice_type else 'New Invoice')

    await validate_protein_stock_ids(db, gym_id, [i["proteinStockId"] for i in validated_items])
    line_models = [
        InvoiceLineItem(
            description=item["description"],
            quantity=item["quantity"],
            rate=item["rate"],
            amount=item["amount"],
            proteinStockId=item["proteinStockId"] or None,
        ) for item in validated_items
    ]

    creator_name = created_by or gym_username
    first_desc = validated_items[0]["description"] if validated_items else None
    gst_percent = None
    if apply_gst:
        bill_type = detect_invoice_type(
            actual_edit_reason,
            first_desc,
            has_protein_stock=any(item["proteinStockId"] for item in validated_items),
        )
        gst_percent = await _read_gst_percent(db, gym_id, bill_type)

    new_invoice = Invoice(
        gymId=gym_id,
        memberId=member_id,
        customerName=customer_name,
        customerPhone=customer_phone,
        lineItems=line_models,  # Use relational objects instead of JSON
        subTotal=sub_total,     # Server-computed
        tax=tax_dec,
        gstPercent=gst_percent,
        discount=discount_dec,
        total=total,            # Server-computed
        status=status,
        paymentMode=payment_mode,
        invoiceDate=actual_invoice_date,
        dueDate=due_date,
        paidAmount=paid,
        lastEditedBy=creator_name,
        editReason=actual_edit_reason
    )
    
    db.add(new_invoice)
    await db.flush()

    # ARCH-NEW-09: Always create a PaymentEvent when paid > 0.
    if paid > 0:
        payment_event = PaymentEvent(
            invoiceId=new_invoice.id,
            amount=paid,
            paymentMode=payment_mode or "CASH",
            notes=actual_edit_reason if actual_edit_reason != 'New Invoice' else "Initial payment at invoice creation",
            recordedBy=creator_name,
        )
        db.add(payment_event)

    from services.khata_link import link_invoice_to_khata
    await link_invoice_to_khata(db, new_invoice, requested_khata_customer_id=khata_customer_uuid)

    return new_invoice


class PaymentConflictError(ValueError):
    """Raised only when a payment is attempted on an already fully paid invoice."""


async def process_invoice_payment(
    db: AsyncSession,
    invoice_id: str,
    gym_id: str,
    gym_username: str,
    amount: Union[Decimal, float, int],
    payment_mode: str = "CASH",
    notes: str = "",
    payment_date: Optional[date] = None,
    discount: Union[Decimal, float, int] = 0,
) -> Invoice:
    """
    Core business logic for recording a payment against an invoice.
    Raises ValueError for invalid business constraints.
    """
    # WA-2: SELECT FOR UPDATE prevents concurrent payment race condition.
    # Two staff recording payments simultaneously both queue here; the second
    # one sees the PaymentEvent already inserted by the first.
    stmt = select(Invoice).where(
        Invoice.id == invoice_id,
        Invoice.gymId == gym_id
    ).with_for_update()
    res = await db.execute(stmt)
    invoice = res.scalars().first()

    if not invoice:
        raise ValueError("Invoice not found")

    amount_dec = _quantize_money(_to_decimal(amount))
    discount_dec = _quantize_money(_to_decimal(discount))
    if amount_dec < 0 or discount_dec < 0 or (amount_dec == 0 and discount_dec == 0):
        raise ValueError("Invalid amount")

    # SCH-NORM-02: Explicit cross-tenant guard
    if invoice.gymId != gym_id:
        raise ValueError("Invoice does not belong to this gym")

    if invoice.isDeleted:
        raise ValueError("Invoice not found. A deleted bill cannot be paid.")

    # Reject payments on already fully paid invoices (stops double payment when
    # offline payments sync). Overpayments on unpaid/partial invoices are allowed.
    remaining = bill_due(invoice)
    if remaining <= Decimal("0"):
        raise PaymentConflictError("Invoice is already fully paid")

    # The row lock is held, so the due cannot change before this check.
    if discount_dec > 0 and discount_dec > remaining - amount_dec:
        raise ValueError("Discount is more than the due.")

    paid_before = bill_paid(invoice)

    # Insert the PaymentEvent row (append-only). A discount is not a payment.
    if amount_dec > 0:
        payment_event = PaymentEvent(
            id          = uuid4(),
            invoiceId   = invoice.id,
            amount      = amount_dec,
            paymentMode = payment_mode,
            notes       = notes,
            recordedBy  = gym_username,
        )
        # A back-dated payment goes on its own day, at noon in India.
        if payment_date is not None and payment_date < today_ist():
            payment_event.createdAt = datetime.combine(payment_date, time(12, 0), tzinfo=IST)
        db.add(payment_event)
        # Not a column. The caller reads it to name the new payment.
        invoice.new_payment_id = payment_event.id

    total = _quantize_money(_to_decimal(invoice.total))
    if discount_dec > 0:
        total = _quantize_money(total - discount_dec)
        invoice.total = total
        invoice.discount = _quantize_money(_to_decimal(invoice.discount) + discount_dec)
        db.add(InvoiceLineItem(
            invoiceId=invoice.id,
            description="Discount",
            quantity=1,
            rate=-discount_dec,
            amount=-discount_dec,
        ))

    # HIGH-B-09: Increment paidAmount in-memory under the FOR UPDATE lock instead of
    # re-running SUM(PaymentEvent.amount). Avoids O(n) aggregate over payment history.
    # dashboard.reconcile_payments does a full SUM periodically as a correctness sweep.
    new_paid = _quantize_money(paid_before + amount_dec)

    if new_paid >= total:
        invoice.status     = "PAID"
        invoice.paidAmount = total          # cap at total; no overpayment drift
    else:
        invoice.status     = "PARTIAL" if new_paid > 0 else "PENDING"
        invoice.paidAmount = new_paid

    return invoice
