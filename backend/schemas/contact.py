from pydantic import Field
from schemas.base import AppBaseModel as BaseModel, UUIDStr
from typing import Optional
from datetime import datetime

class ExternalContactBase(BaseModel):
    name: str
    phone: str
    email: Optional[str] = None
    contactType: str  # "vendor", "service", "consultant", "partner", "other"
    company: Optional[str] = None
    address: Optional[str] = None
    notes: Optional[str] = None
    isActive: Optional[bool] = True

class ExternalContactCreate(ExternalContactBase):
    pass

class ExternalContactUpdate(BaseModel):
    name: Optional[str] = None
    phone: Optional[str] = None
    email: Optional[str] = None
    contactType: Optional[str] = None
    company: Optional[str] = None
    address: Optional[str] = None
    notes: Optional[str] = None
    isActive: Optional[bool] = None

class ExternalContactResponse(ExternalContactBase):
    id: UUIDStr
    legacy_id: str = Field(..., alias="_id", serialization_alias="_id")
    gymId: UUIDStr
    createdAt: datetime
    updatedAt: datetime

    class Config:
        from_attributes = True
        populate_by_name = True
