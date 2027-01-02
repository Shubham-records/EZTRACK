from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import re
from typing import List, Literal, Optional
from pydantic import Field, field_validator, model_validator

from core.format_utils import normalize_phone, parse_date
from schemas.base import AppBaseModel as BaseModel, UUIDStr

_TWO_PLACES = Decimal("0.01")
_MAX_MONEY = Decimal("9999999999.99")
IST = timezone(timedelta(hours=5, minutes=30))


def today_ist() -> date:
    """Return today's date in India (UTC+05:30)."""
    return datetime.now(IST).date()


def normalize_khata_name(value: Optional[str]) -> str:
    """Trim, collapse spaces, and lowercase a customer name."""
    if not value:
        return ""
    return re.sub(r"\s+", " ", str(value).strip()).lower()


def normalize_khata_phone(value: Optional[str]) -> Optional[str]:
    """Validate and normalize a Khata customer phone number."""
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError("Invalid phone number")
    raw = str(value).strip()
    if not raw:
        return None
    if not re.fullmatch(r"[\d\s+\-().]+", raw):
        raise ValueError("Invalid phone number")

    cleaned = re.sub(r"[\s\-().]", "", raw)
    if not cleaned or "+" in cleaned[1:]:
        raise ValueError("Invalid phone number")

    if cleaned.startswith("+"):
        if not re.fullmatch(r"\+[1-9]\d{6,14}", cleaned):
            raise ValueError("Invalid phone number")
        if cleaned.startswith("+91") and (len(cleaned) != 13 or cleaned[3] == "0"):
            raise ValueError("Invalid phone number")
        return normalize_phone(cleaned)

    # Strip a leading 0 from an 11-digit Indian number before normalization.
    if len(cleaned) == 11 and cleaned.startswith("0"):
        cleaned = cleaned[1:]

    if len(cleaned) == 10 and cleaned[0] != "0":
        return normalize_phone(cleaned)
    if len(cleaned) == 12 and cleaned.startswith("91") and cleaned[2] != "0":
        return normalize_phone(cleaned)

    raise ValueError("Invalid phone number")


def _parse_money(value, allow_zero: bool = False) -> Decimal:
    """Convert numeric or string input to a 2-decimal Decimal."""
    if value is None or isinstance(value, bool):
        raise ValueError("Amount must be a number")
    try:
        dec = value if isinstance(value, Decimal) else Decimal(str(value).strip())
    except (InvalidOperation, ValueError):
        raise ValueError("Invalid money amount")
    if not dec.is_finite():
        raise ValueError("Amount must be finite")
    if dec < Decimal("0") or (dec == Decimal("0") and not allow_zero):
        raise ValueError("Amount must be greater than zero")
    if dec > _MAX_MONEY:
        raise ValueError("Amount is too large")
    exp = dec.as_tuple().exponent
    if isinstance(exp, int) and exp < -2:
        raise ValueError("Amount cannot have more than 2 decimal places")
    return dec.quantize(_TWO_PLACES, rounding=ROUND_HALF_UP)


def _parse_entry_date(value) -> date:
    """Parse a date and reject future dates in IST."""
    parsed = parse_date(value)
    if parsed is None:
        raise ValueError("Invalid entry date")
    if parsed > today_ist():
        raise ValueError("Entry date cannot be in the future")
    return parsed


class KhataCustomerCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    phone: Optional[str] = Field(None, max_length=30)
    notes: Optional[str] = Field(None, max_length=1000)
    memberId: Optional[UUIDStr] = None

    @field_validator("name", mode="before")
    @classmethod
    def validate_name(cls, v):
        if v is None or not str(v).strip():
            raise ValueError("Name is required")
        return str(v).strip()

    @field_validator("phone", mode="before")
    @classmethod
    def validate_phone(cls, v):
        return normalize_khata_phone(v)


class KhataCustomerUpdate(BaseModel):
    name: Optional[str] = Field(None, max_length=120)
    phone: Optional[str] = Field(None, max_length=30)
    notes: Optional[str] = Field(None, max_length=1000)
    memberId: Optional[UUIDStr] = None

    @field_validator("name", mode="before")
    @classmethod
    def validate_name(cls, v):
        if v is None:
            return None
        cleaned = str(v).strip()
        if not cleaned:
            raise ValueError("Name cannot be empty")
        return cleaned

    @field_validator("phone", mode="before")
    @classmethod
    def validate_phone(cls, v):
        return normalize_khata_phone(v)


class KhataCustomerResponse(BaseModel):
    id: UUIDStr
    name: str
    phone: Optional[str] = None
    notes: Optional[str] = None
    memberId: Optional[UUIDStr] = None
    balance: Decimal = Decimal("0.00")
    supplementBalance: Decimal = Decimal("0.00")
    memberBalance: Decimal = Decimal("0.00")
    lastEntryDate: Optional[date] = None
    createdAt: datetime
    updatedAt: datetime

    class Config:
        from_attributes = True


class KhataCustomerListResponse(BaseModel):
    data: List[KhataCustomerResponse]
    total: int
    page: int
    pageSize: int
    totalPages: int
    youWillGet: Decimal
    youWillGive: Decimal


class KhataEntryCreate(BaseModel):
    entryType: Literal["GAVE", "GOT"]
    amount: Decimal
    entryDate: date = Field(default_factory=lambda: today_ist())
    note: Optional[str] = Field(None, max_length=300)
    paymentMode: Optional[str] = Field(None, max_length=30)
    # None means that the app did not send it (old app versions).
    category: Optional[Literal["SUPPLEMENT", "MEMBER"]] = None
    discount: Decimal = Decimal("0.00")

    @field_validator("category", mode="before")
    @classmethod
    def normalize_category(cls, v):
        if v is None:
            return None
        return str(v).strip().upper()

    @field_validator("discount", mode="before")
    @classmethod
    def validate_discount(cls, v):
        if v is None:
            return Decimal("0.00")
        return _parse_money(v, allow_zero=True)

    @model_validator(mode="after")
    def check_amount_and_discount(self):
        if self.discount > 0 and self.entryType != "GOT":
            raise ValueError("Discount is only for a payment")
        if self.amount == 0 and self.discount == 0:
            raise ValueError("Amount must be greater than zero")
        return self

    @field_validator("entryType", mode="before")
    @classmethod
    def normalize_entry_type(cls, v):
        if v is None:
            raise ValueError("Entry type is required")
        return str(v).strip().upper()

    @field_validator("amount", mode="before")
    @classmethod
    def validate_amount(cls, v):
        return _parse_money(v, allow_zero=True)

    @field_validator("entryDate", mode="before")
    @classmethod
    def validate_entry_date(cls, v):
        if v is None:
            return today_ist()
        return _parse_entry_date(v)

    @field_validator("note", mode="before")
    @classmethod
    def clean_note(cls, v):
        if v is None:
            return None
        cleaned = str(v).strip()
        return cleaned or None

    @field_validator("paymentMode", mode="before")
    @classmethod
    def clean_payment_mode(cls, v):
        if v is None:
            return None
        cleaned = str(v).strip().upper()
        return cleaned or None


class KhataEntryUpdate(BaseModel):
    entryType: Optional[Literal["GAVE", "GOT"]] = None
    amount: Optional[Decimal] = None
    entryDate: Optional[date] = None
    note: Optional[str] = Field(None, max_length=300)
    paymentMode: Optional[str] = Field(None, max_length=30)
    category: Optional[Literal["SUPPLEMENT", "MEMBER"]] = None

    @field_validator("category", mode="before")
    @classmethod
    def normalize_category(cls, v):
        if v is None:
            return None
        return str(v).strip().upper()

    @field_validator("entryType", mode="before")
    @classmethod
    def normalize_entry_type(cls, v):
        if v is None:
            return None
        return str(v).strip().upper()

    @field_validator("amount", mode="before")
    @classmethod
    def validate_amount(cls, v):
        if v is None:
            return None
        return _parse_money(v)

    @field_validator("entryDate", mode="before")
    @classmethod
    def validate_entry_date(cls, v):
        if v is None:
            return None
        return _parse_entry_date(v)

    @field_validator("note", mode="before")
    @classmethod
    def clean_note(cls, v):
        if v is None:
            return None
        cleaned = str(v).strip()
        return cleaned or None

    @field_validator("paymentMode", mode="before")
    @classmethod
    def clean_payment_mode(cls, v):
        if v is None:
            return None
        cleaned = str(v).strip().upper()
        return cleaned or None


class AppliedBillInfo(BaseModel):
    invoiceId: UUIDStr
    billLabel: str
    amount: Decimal
    discount: Decimal = Decimal("0.00")


class KhataEntryResponse(BaseModel):
    id: UUIDStr
    customerId: UUIDStr
    entryType: str
    amount: Decimal
    entryDate: date
    note: Optional[str] = None
    paymentMode: Optional[str] = None
    source: str
    category: str = "SUPPLEMENT"
    invoiceId: Optional[UUIDStr] = None
    billLabel: Optional[str] = None
    billType: Optional[str] = None
    appliedToBills: Optional[List[AppliedBillInfo]] = None
    createdBy: Optional[str] = None
    runningBalance: Optional[Decimal] = None
    createdAt: datetime
    updatedAt: datetime

    class Config:
        from_attributes = True


class KhataEntryListResponse(BaseModel):
    data: List[KhataEntryResponse]
    total: int
    page: int
    pageSize: int
    totalPages: int


class KhataSaleItemResponse(BaseModel):
    id: UUIDStr
    name: str
    quantity: Decimal
    price: Decimal
    amount: Decimal
    matchedBy: Optional[str] = None

    class Config:
        from_attributes = True


class KhataSaleResponse(BaseModel):
    id: UUIDStr
    customerId: Optional[UUIDStr] = None
    customerName: Optional[str] = None
    billNumber: Optional[str] = None
    saleDate: Optional[date] = None
    total: Decimal
    received: Decimal
    paymentMode: Optional[str] = None
    status: Optional[str] = None
    itemMatchStatus: Optional[str] = None
    source: str = "OLD_RECORD"
    createdAt: datetime
    items: List[KhataSaleItemResponse] = []

    class Config:
        from_attributes = True


class KhataSaleListResponse(BaseModel):
    data: List[KhataSaleResponse]
    total: int
    page: int
    pageSize: int
    totalPages: int


class KhataCustomerSearchItem(BaseModel):
    khataCustomerId: Optional[UUIDStr] = None
    memberId: Optional[UUIDStr] = None
    name: str
    phone: Optional[str] = None
    due: float = 0.0
    source: Literal["KHATA", "BILL", "MEMBER"]


class KhataCustomerSearchResponse(BaseModel):
    data: List[KhataCustomerSearchItem]
