from schemas.base import AppBaseModel as BaseModel, UUIDStr
from typing import List, Optional
from datetime import datetime

class TermsCreate(BaseModel):
    text: str
    appliesTo: List[str]
    sortOrder: Optional[int] = 0
    isActive: Optional[bool] = True

class TermsUpdate(BaseModel):
    text: Optional[str] = None
    appliesTo: Optional[List[str]] = None
    sortOrder: Optional[int] = None
    isActive: Optional[bool] = None

class TermsResponse(BaseModel):
    id: UUIDStr
    gymId: UUIDStr
    text: str
    appliesTo: List[str]
    sortOrder: int
    isActive: bool
    createdAt: datetime
    updatedAt: datetime

    class Config:
        from_attributes = True
