from schemas.base import AppBaseModel as BaseModel, UUIDStr
from typing import Optional


class WhatsAppTemplateCreate(BaseModel):
    templateType: str  # Admission, Re-Admission, Renewal, Protein, Membership Expiring, Membership Expired
    messageTemplate: str


class WhatsAppTemplateUpdate(BaseModel):
    messageTemplate: Optional[str] = None
    isActive: Optional[bool] = None


class TemplatePreviewRequest(BaseModel):
    messageTemplate: str
    sampleData: dict[str, str] = {}


class WhatsAppTemplateResponse(BaseModel):
    id: UUIDStr
    gymId: UUIDStr
    templateType: str
    messageTemplate: str
    isActive: bool

    class Config:
        from_attributes = True
