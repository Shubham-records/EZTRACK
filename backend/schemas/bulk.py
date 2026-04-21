from pydantic import BaseModel, Field
from typing import Optional


class BulkDeleteRequest(BaseModel):
    """Shared schema for all bulk-delete endpoints. Validates ids is a non-empty list capped at 500."""
    ids: list[str] = Field(..., min_length=1, max_length=500)


class MemberBulkUpdateItem(BaseModel):
    """SEC-VULN-02: Allowlisted fields for bulk member updates.
    Security-critical fields (gymId, AadhaarHash, isDeleted, status_computed, branchId)
    are intentionally excluded to prevent mass assignment attacks.
    """
    id: str
    Name: Optional[str] = None
    Gender: Optional[str] = None
    Age: Optional[int] = None
    height: Optional[float] = None
    weight: Optional[int] = None
    Mobile: Optional[str] = None
    Whatsapp: Optional[str] = None
    Address: Optional[str] = None
    EMAILID: Optional[str] = None
    PlanType: Optional[str] = None
    PlanPeriod: Optional[str] = None
    Remark: Optional[str] = None
    extraDays: Optional[int] = None
    Aadhaar: Optional[str] = None
    agreeTerms: Optional[bool] = None


class BulkUpdateRequest(BaseModel):
    """SEC-VULN-02: Typed container preventing raw dict mass assignment."""
    members: list[MemberBulkUpdateItem] = Field(..., min_length=1, max_length=500)
