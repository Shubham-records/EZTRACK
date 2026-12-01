from datetime import datetime, date
from decimal import Decimal, ROUND_HALF_UP
from typing import Optional, List, Dict, Any, Union
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from models import Invoice, PaymentEvent, Member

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
    invoice_type: str = "New Admission"
) -> Invoice:
    """
    Creates an Invoice and PaymentEvent for a new admission, re-admission, or renewal.
    NOTE: Caller is responsible for commit and audit logging.
    """
    items = []
        
    # Calculate base plan price
    total_amount = _quantize_money(_to_decimal(last_payment_amount))
    paid_dec = _quantize_money(_to_decimal(paid_amount))
    admission_dec = _quantize_money(_to_decimal(admission_price))
    extra_dec = _quantize_money(_to_decimal(extra_amount))
    pt_dec = _quantize_money(_to_decimal(pt_amount))
    base_plan_price = total_amount - admission_dec - extra_dec - pt_dec
        
    # Add items
    if base_plan_price > 0:
        items.append({
            "description": f"{plan_type}",
            "quantity": 1,
            "rate": base_plan_price,
            "amount": base_plan_price
        })

    if admission_dec > 0:
        items.append({
            "description": "Admission Fee",
            "quantity": 1,
            "rate": admission_dec,
            "amount": admission_dec
        })
        
    if extra_dec > 0:
        items.append({
            "description": "Extra Charges",
            "quantity": 1,
            "rate": extra_dec,
            "amount": extra_dec
        })

    if pt_dec > 0:
        pt_desc = f"Personal Training - {pt_plan_type or 'PT'}" + (f" ({pt_plan_period})" if pt_plan_period else "")
        items.append({
            "description": pt_desc,
            "quantity": 1,
            "rate": pt_dec,
            "amount": pt_dec
        })

    # Calculate payment details
    balance = max(Decimal("0.00"), total_amount - paid_dec)
    
    payment_status = 'PAID'
    if balance > 0:
        payment_status = 'PARTIAL' if paid_dec > 0 else 'PENDING'

    from models import InvoiceLineItem
    line_models = [
        InvoiceLineItem(
            description=item["description"],
            quantity=item["quantity"],
            rate=item["rate"],
            amount=item["amount"]
        ) for item in items
    ]

    new_invoice = Invoice(
        gymId=gym_id,
        memberId=member_id,
        customerName=member_name,
        invoiceDate=datetime.now().date(),
        lineItems=line_models,
        subTotal=total_amount,
        total=total_amount,
        status=payment_status,
        paymentMode=payment_mode,
        tax=Decimal("0.00"),
        discount=Decimal("0.00"),
        paidAmount=paid_dec,
        lastEditedBy=gym_username,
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
            recordedBy=gym_username,
        ))
        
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

    from models import InvoiceLineItem
    line_models = [
        InvoiceLineItem(
            description=item["description"],
            quantity=item["quantity"],
            rate=item["rate"],
            amount=item["amount"]
        ) for item in validated_items
    ]

    new_invoice = Invoice(
        gymId=gym_id,
        memberId=member_id,
        customerName=customer_name,
        customerPhone=customer_phone,
        lineItems=line_models,  # Use relational objects instead of JSON
        subTotal=sub_total,     # Server-computed
        tax=tax_dec,
        discount=discount_dec,
        total=total,            # Server-computed
        status=status,
        paymentMode=payment_mode,
        invoiceDate=actual_invoice_date,
        dueDate=due_date,
        paidAmount=paid,
        lastEditedBy=gym_username,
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
            recordedBy=gym_username,
        )
        db.add(payment_event)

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
    notes: str = ""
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
    if amount_dec <= Decimal("0"):
        raise ValueError("Invalid amount")

    # SCH-NORM-02: Explicit cross-tenant guard
    if invoice.gymId != gym_id:
        raise ValueError("Invoice does not belong to this gym")

    # Reject payments on already fully paid invoices (stops double payment when
    # offline payments sync). Overpayments on unpaid/partial invoices are allowed.
    remaining = _quantize_money(
        _to_decimal(invoice.total) - _to_decimal(invoice.paidAmount)
    )
    if remaining <= Decimal("0"):
        raise PaymentConflictError("Invoice is already fully paid")

    # Insert the PaymentEvent row (append-only)
    payment_event = PaymentEvent(
        invoiceId   = invoice.id,
        amount      = amount_dec,
        paymentMode = payment_mode,
        notes       = notes,
        recordedBy  = gym_username,
    )
    db.add(payment_event)

    # HIGH-B-09: Increment paidAmount in-memory under the FOR UPDATE lock instead of
    # re-running SUM(PaymentEvent.amount). Avoids O(n) aggregate over payment history.
    # dashboard.reconcile_payments does a full SUM periodically as a correctness sweep.
    total     = _quantize_money(_to_decimal(invoice.total))
    new_paid  = _quantize_money(_to_decimal(invoice.paidAmount) + amount_dec)

    if new_paid >= total:
        invoice.status     = "PAID"
        invoice.paidAmount = total          # cap at total; no overpayment drift
    else:
        invoice.status     = "PARTIAL"
        invoice.paidAmount = new_paid

    invoice.lastEditedBy = gym_username
    return invoice

