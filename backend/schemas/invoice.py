from pydantic import Field
from schemas.base import AppBaseModel as BaseModel, UUIDStr
from typing import List, Optional, Any
from datetime import datetime, date



class InvoiceItem(BaseModel):
    description: str
    quantity: int
    rate: float
    amount: float
    # Optional link to the supplement (ProteinStock) this line sold; null for non-product lines.
    proteinStockId: Optional[UUIDStr] = None

class InvoiceBase(BaseModel):
    memberId: Optional[str] = None
    customerName: Optional[str] = None
    customerPhone: Optional[str] = None
    # SCH-06: invoiceDate is a Date — use date.today() as default, not datetime.now()
    invoiceDate: Optional[date] = None
    dueDate: Optional[date] = None
    items: List[InvoiceItem] = []
    subTotal: float = 0
    tax: float = 0
    discount: float = 0
    total: float = 0
    status: Optional[str] = "PENDING"
    paymentMode: Optional[str] = "CASH"
    termsAndConditions: Optional[Any] = None

class InvoiceCreate(InvoiceBase):
    """Extends InvoiceBase with create-specific fields."""
    invoiceType: Optional[str] = None
    paidAmount: Optional[float] = None
    khataCustomerId: Optional[str] = None

class InvoiceResponse(InvoiceBase):
    id: UUIDStr
    gymId: UUIDStr
    createdAt: datetime
    updatedAt: datetime
    lastEditedBy: Optional[str] = None
    createdBy: Optional[str] = None
    invoiceType: Optional[str] = None
    gstPercent: Optional[float] = None
    gstAmount: float = 0.0
    paidAmount: Optional[float] = None
    balance: Optional[float] = None

    class Config:
        from_attributes = True


class PendingCreate(BaseModel):
    entityType: str  # 'member' or 'protein'
    entityName: str
    phone: Optional[str] = None
    amount: float
    dueDate: Optional[date] = None
    notes: Optional[str] = None
