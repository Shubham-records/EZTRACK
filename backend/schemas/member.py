from pydantic import Field, field_validator
from schemas.base import AppBaseModel as BaseModel, UUIDStr
from typing import Optional, List, Any
from core.format_utils import normalize_phone
from datetime import datetime, date

class MemberBase(BaseModel):
    Name: str
    MembershipReceiptnumber: Optional[int] = None
    Gender: Optional[str] = None
    Age: Optional[int] = None
    # AccessStatus: removed (deprecated - computed dynamically now)
    height: Optional[float] = None
    weight: Optional[int] = None
    DateOfJoining: Optional[str] = None
    DateOfReJoin: Optional[str] = None
    Billtype: Optional[str] = None
    Address: Optional[str] = None
    Whatsapp: Optional[str] = None 
    PlanPeriod: Optional[str] = None
    PlanType: Optional[str] = None
    LastPaymentDate: Optional[str] = None
    NextDuedate: Optional[str] = None
    LastPaymentAmount: Optional[float] = None  # SCH-NEW-02: was int — truncated decimal/GST amounts
    RenewalReceiptNumber: Optional[int] = None
    Aadhaar: Optional[str] = None # ORM is string (Fernet), we receive raw string initially
    Remark: Optional[str] = None
    Mobile: Optional[str] = None
    extraDays: Optional[int] = 0
    agreeTerms: Optional[bool] = False
    
    # Billing fields (not stored in Member table, but used for Invoice)
    admissionPrice: Optional[float] = 0.0
    extraAmount: Optional[float] = 0.0
    
    # Personal Training fields (billing only)
    applyPersonalTraining: Optional[bool] = False
    ptPlanType: Optional[str] = None
    ptPlanPeriod: Optional[str] = None
    ptAmount: Optional[float] = 0.0

    @field_validator("extraDays", mode="before")
    @classmethod
    def validate_extra_days(cls, v: Any) -> Optional[int]:
        if v is None or str(v).strip() == "":
            return 0
        try:
            return int(float(str(v).strip()))
        except (ValueError, TypeError):
            return 0

    @field_validator("Whatsapp", "Mobile", mode="before")
    @classmethod
    def validate_phones(cls, v: Any) -> Optional[str]:
        if v is None or str(v).strip() == "":
            return None
        # Normalizes phone format to strict E.164 (SCH-01)
        normalized = normalize_phone(str(v))
        if normalized is None:
            return None
        return normalized

    @field_validator("Aadhaar", mode="before")
    @classmethod
    def validate_aadhaar(cls, v: Any) -> Optional[str]:
        if v is None or str(v).strip() == "":
            return None
        return str(v).strip()

class MemberCreate(MemberBase):
    paymentMode: Optional[str] = "CASH"
    paidAmount: Optional[float] = None
    # Matrix list price for the selected plan and period (billing only).
    planListPrice: Optional[float] = Field(None, ge=0)
    # True only when the user edited the client number field.
    clientNumberTyped: Optional[bool] = False

class MemberUpdate(MemberBase):
    # All fields from Base are optional by default if not '...' required, 
    # but in Base they are Optional. 
    # Name is Required in Base (not Optional), so must redefine for Update to be optional
    Name: Optional[str] = None
    lastEditedBy: Optional[str] = None
    editReason: Optional[str] = None

class MemberResponse(MemberBase):
    id: UUIDStr
    legacy_id: str = Field(..., alias="_id", serialization_alias="_id")
    lastEditedBy: Optional[str] = None
    editReason: Optional[str] = None
    createdAt: datetime
    updatedAt: datetime
    
    # Override BigInt fields to deserialize as String for frontend compatibility if needed
    # But Pydantic int is fine for strictly "numbers". 
    # If frontend explicitly wants string for these, we redefine:
    Whatsapp: Optional[str] = None
    Aadhaar: Optional[str] = None
    Mobile: Optional[str] = None
    
    # Computed fields
    computed_status: Optional[str] = None
    latestInvoiceId: Optional[str] = None
    latestInvoiceCreatedBy: Optional[str] = None
    latestInvoiceGstPercent: Optional[float] = None
    latestInvoiceGstAmount: Optional[float] = None
    # Set only by create, renewal and re-admission: the bill that this request made.
    createdInvoiceId: Optional[str] = None
    is_expired: Optional[bool] = None
    days_until_expiry: Optional[int] = None
    admission_expiry_date: Optional[str] = None
    is_admission_expired: Optional[bool] = None
    MembershipStatus: Optional[str] = None
    hasImage: Optional[bool] = False
    imageUrl: Optional[str] = None

    class Config:
        from_attributes = True
        populate_by_name = True

    @staticmethod
    def resolve__id(obj):
        return obj.id


class DuplicateSearchRequest(BaseModel):
    Name: Optional[str] = None
    Mobile: Optional[str] = None
    Whatsapp: Optional[str] = None
    Aadhaar: Optional[str] = None

class BulkDuplicateCheckRequest(BaseModel):
    members: List[DuplicateSearchRequest] = Field(..., max_length=500)
