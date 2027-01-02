import uuid
from uuid import uuid4
from sqlalchemy import func
from sqlalchemy import (

    Column, Integer, String, Float, Boolean, Date, ForeignKey,
    Text, JSON, Index, DateTime, Numeric, CheckConstraint, text
)
from sqlalchemy.orm import relationship, validates
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.ext.hybrid import hybrid_property
from datetime import date
from core.database import Base

MONEY = Numeric(12, 2)

class Invoice(Base):
    __tablename__ = "Invoice"
    __table_args__ = (
        Index("ix_invoice_gym_id",     "gymId"),
        Index("ix_invoice_gym_date",   "gymId", "invoiceDate"),
        Index("ix_invoice_gym_status", "gymId", "status"),
        Index("ix_invoice_gym_member", "gymId", "memberId"),
        Index("ix_invoice_gym_khata_customer", "gymId", "khataCustomerId"),
        # SCH-NEW-05: Enforce valid status values at DB level
        CheckConstraint("status IN ('PENDING', 'PARTIAL', 'PAID')", name="ck_invoice_status"),
        # SCH-NEW-05: Enforce valid paymentMode values
        CheckConstraint(
            "\"paymentMode\" IS NULL OR \"paymentMode\" IN ('CASH', 'UPI', 'CARD', 'BANK')",
            name="ck_invoice_payment_mode"
        ),
        # SCH-REC-04 (P2-6): Financial integrity constraints
        CheckConstraint("total >= 0", name="ck_invoice_total_positive"),
        CheckConstraint("\"paidAmount\" >= 0", name="ck_invoice_paid_positive"),
        # Prevent paidAmount from exceeding total
        CheckConstraint("\"paidAmount\" <= total", name="ck_invoice_paid_le_total"),
        # SCH-01: Optimized dashboard aggregation (includes status)
        Index("idx_invoice_gym_date_status_v2", "gymId", "invoiceDate", "status", 
              postgresql_where=text('"isDeleted" = false')),
    )

    id     = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId  = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False)

    memberId     = Column(UUID(as_uuid=True), ForeignKey("Member.id"), nullable=True)
    khataCustomerId = Column(UUID(as_uuid=True), ForeignKey("KhataCustomer.id", ondelete="SET NULL"), nullable=True)
    customerName = Column(String, nullable=True)
    customerPhone = Column(String, nullable=True)

    # SCH-06: Date (not DateTime) — business date; use createdAt for the audit timestamp
    invoiceDate = Column(Date, default=func.current_date())
    dueDate     = Column(Date, nullable=True, index=True)

    # Line items extracted to InvoiceLineItem table (P2-1)
    lineItems = relationship("InvoiceLineItem", back_populates="invoice",
                             cascade="all, delete-orphan")

    subTotal = Column(MONEY, nullable=False)  # ARCH-03: was Float
    tax      = Column(MONEY, default=0)
    discount = Column(MONEY, default=0)
    total    = Column(MONEY, nullable=False)
    gstPercent = Column(Numeric(5, 2), nullable=True)

    # FIX: paidAmount is now the ONLY source of truth for payment state.
    # editReason must NEVER encode financial data (e.g. "Paid: ₹500").
    paidAmount = Column(MONEY, default=0)  # ARCH-03: was Float

    status      = Column(String, default="PENDING")   # PENDING | PARTIAL | PAID
    paymentMode = Column(String, nullable=True)        # CASH | UPI | CARD | BANK

    # editReason is a CATEGORY TAG only: Admission | Renewal | Re-Admission | Protein
    lastEditedBy        = Column(String, nullable=True)   # Holds the name of the person who created the bill.
    lastEditedByUserId  = Column(UUID(as_uuid=True), ForeignKey("User.id", ondelete="SET NULL"), nullable=True)
    editReason          = Column(String, nullable=True)   # category tag — NOT financial data
    termsAndConditions = Column(JSON, nullable=True)    # snapshot of T&C at invoice time

    branchId = Column(UUID(as_uuid=True), ForeignKey("Branch.id"), nullable=True)

    # SCH-08: Soft-delete — never hard-delete invoices (financial audit trail)
    isDeleted = Column(Boolean, default=False, index=True)
    deletedAt = Column(DateTime(timezone=True), nullable=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    gym     = relationship("Gym")
    member  = relationship("Member")
    khataCustomer = relationship("KhataCustomer")
    branch  = relationship("Branch")

    # paymentLogs JSON column removed.
    # Payment history now lives in PaymentEvent table (append-only, queryable).
    paymentEvents = relationship("PaymentEvent", back_populates="invoice",
                                 cascade="all, delete-orphan")


# ─────────────────────────────────────────────────────────────────────────────
# InvoiceLineItem (replaces Invoice.items JSON blob)
# ─────────────────────────────────────────────────────────────────────────────



class InvoiceLineItem(Base):
    """
    P2-1: One row per item on an invoice.
    Replaces the unstructured JSON blob, enabling item-level analytics and 
    referential integrity (e.g. linking to ProteinStock/ProteinLot).
    """
    __tablename__ = "InvoiceLineItem"
    __table_args__ = (
        # SCH-03: gymId removed — derive gym context via invoiceId → Invoice.gymId
        Index("ix_invoice_line_invoice", "invoiceId"),
        CheckConstraint("quantity > 0", name="ck_inv_line_qty_positive"),
        # Allow negative amount only on Discount rows so lines still sum to total.
        CheckConstraint("amount >= 0 OR description = 'Discount'", name="ck_inv_line_amt_positive"),
    )

    id        = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    invoiceId = Column(UUID(as_uuid=True), ForeignKey("Invoice.id", ondelete="CASCADE"), nullable=False, index=True)

    # Optional references to inventory items
    proteinStockId = Column(UUID(as_uuid=True), ForeignKey("ProteinStock.id", ondelete="SET NULL"), nullable=True, index=True)
    # SW-8: lot-level FK enables FIFO costing and expiry-aware selling
    proteinLotId   = Column(UUID(as_uuid=True), ForeignKey("ProteinLot.id"),  nullable=True)

    description = Column(String, nullable=False)
    quantity    = Column(Integer, default=1, nullable=False)
    rate        = Column(MONEY, default=0, nullable=False)
    amount      = Column(MONEY, default=0, nullable=False)

    createdAt   = Column(DateTime(timezone=True), default=func.now())

    invoice     = relationship("Invoice", back_populates="lineItems")
    proteinStock = relationship("ProteinStock")
    proteinLot   = relationship("ProteinLot")


# ─────────────────────────────────────────────────────────────────────────────
# PaymentEvent  (replaces Invoice.paymentLogs JSON blob)
# ─────────────────────────────────────────────────────────────────────────────



class PaymentEvent(Base):
    """
    One row per payment action on an invoice.  Append-only.
    Eliminates the TOAST rewrite problem from paymentLogs JSON growing large.
    paidAmount on Invoice = SUM(PaymentEvent.amount WHERE invoiceId = X).
    """
    __tablename__ = "PaymentEvent"
    __table_args__ = (
        # SCH-03: gymId removed — derive gym context via invoiceId → Invoice.gymId
        Index("ix_payment_invoice", "invoiceId"),
        CheckConstraint(
            "\"paymentMode\" IN ('CASH', 'UPI', 'CARD', 'BANK')",
            name="ck_payment_event_mode"
        ),
        CheckConstraint("amount >= 0", name="ck_payment_event_amount_positive"),
    )

    id        = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    invoiceId = Column(UUID(as_uuid=True), ForeignKey("Invoice.id"), nullable=False)

    amount      = Column(MONEY, nullable=False)          # ARCH-03: was Float
    paymentMode = Column(String(20), nullable=False)   # CASH | UPI | CARD | BANK
    notes       = Column(Text, nullable=True)
    recordedBy  = Column(String, nullable=True)        # username of staff recording payment

    createdAt = Column(DateTime(timezone=True), default=func.now())

    invoice = relationship("Invoice", back_populates="paymentEvents")


# ─────────────────────────────────────────────────────────────────────────────
# Member
# ─────────────────────────────────────────────────────────────────────────────



class Expense(Base):
    __tablename__ = "Expense"
    __table_args__ = (
        Index("ix_expense_gym_id",       "gymId"),
        Index("ix_expense_gym_date",     "gymId", "date"),
        Index("ix_expense_gym_category", "gymId", "category"),
        # SCH-REC-04 (P2-6): Financial integrity constraints
        CheckConstraint("amount >= 0", name="ck_expense_amount_positive"),
        # SW-6: entryType replaces isAdjustment boolean — enforces valid discriminator values
        CheckConstraint("\"entryType\" IN ('EXPENSE','ADJUSTMENT','REFUND')", name="ck_expense_entry_type"),
        # SCH-01: Optimized summary aggregation (includes category)
        Index("idx_expense_gym_date_cat_v2", "gymId", "date", "category",
              postgresql_where=text('"isDeleted" = false')),
    )

    id    = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False)

    category    = Column(String, nullable=False)
    description = Column(Text, nullable=True)
    amount      = Column(MONEY, nullable=False)   # ARCH-03: was Float
    date        = Column(Date, nullable=False)
    paymentMode = Column(String, nullable=True)
    reference   = Column(String, nullable=True)
    notes       = Column(Text, nullable=True)

    # Object storage — receipt image URL
    # FIX: replaced LargeBinary receiptImage with a URL column
    receiptUrl      = Column(String, nullable=True)
    hasReceipt      = Column(Boolean, default=False)

    # Multi-branch support
    branchId = Column(UUID(as_uuid=True), ForeignKey("Branch.id"), nullable=True)

    lastEditedBy        = Column(String, nullable=True)
    lastEditedByUserId  = Column(UUID(as_uuid=True), ForeignKey("User.id", ondelete="SET NULL"), nullable=True)
    editReason          = Column(String, nullable=True)
    # SW-6: replaces isAdjustment boolean — EXPENSE | ADJUSTMENT | REFUND
    entryType    = Column(String, default="EXPENSE", nullable=False)

    # SEC-NEW-04: Soft-delete for expenses
    isDeleted = Column(Boolean, default=False, index=True)
    deletedAt = Column(DateTime(timezone=True), nullable=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    gym    = relationship("Gym", backref="expenses")
    branch = relationship("Branch", backref="expenses")


# ─────────────────────────────────────────────────────────────────────────────
# ExternalContact  (vendors, consultants, partners with pending balances)
# ─────────────────────────────────────────────────────────────────────────────



