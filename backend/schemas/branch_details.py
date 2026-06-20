from schemas.base import AppBaseModel as BaseModel, UUIDStr
from typing import Optional


class BranchDetailsCreate(BaseModel):
    branchId: Optional[str] = None
    gymName: Optional[str] = None
    phone: Optional[str] = None
    whatsapp: Optional[str] = None
    email: Optional[str] = None
    slogan: Optional[str] = None
    website: Optional[str] = None
    address: Optional[str] = None
    city: Optional[str] = None
    state: Optional[str] = None
    pincode: Optional[str] = None
    phoneCountryCode: Optional[str] = '+91'


class BranchDetailsUpdate(BaseModel):
    gymName: Optional[str] = None
    phone: Optional[str] = None
    whatsapp: Optional[str] = None
    email: Optional[str] = None
    slogan: Optional[str] = None
    website: Optional[str] = None
    address: Optional[str] = None
    city: Optional[str] = None
    state: Optional[str] = None
    pincode: Optional[str] = None
    phoneCountryCode: Optional[str] = None
    isActive: Optional[bool] = None



class BranchDetailsResponse(BaseModel):
    id: UUIDStr
    gymId: UUIDStr
    branchId: Optional[str] = None
    gymName: Optional[str] = None
    phone: Optional[str] = None
    whatsapp: Optional[str] = None
    email: Optional[str] = None
    slogan: Optional[str] = None
    website: Optional[str] = None
    address: Optional[str] = None
    city: Optional[str] = None
    state: Optional[str] = None
    pincode: Optional[str] = None
    phoneCountryCode: Optional[str] = '+91'
    hasLogo: bool = False

    class Config:
        from_attributes = True
