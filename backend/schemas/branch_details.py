import base64
import binascii
from pydantic import Field, field_validator
from schemas.base import AppBaseModel as BaseModel, UUIDStr
from typing import Optional

_MAX_SIGNATURE_LENGTH = 200_000
_SIGNATURE_PREFIXES = ("data:image/png;base64,", "data:image/jpeg;base64,")


class _SignatureFields(BaseModel):
    """Invoice signature of a branch."""
    authorizedSignatory: Optional[str] = Field(None, max_length=80)
    signatureImage: Optional[str] = None

    @field_validator("authorizedSignatory", mode="before")
    @classmethod
    def _clean_signatory(cls, v):
        if v is None:
            return None
        if not isinstance(v, str):
            raise ValueError("authorizedSignatory must be text")
        cleaned = v.strip()
        return cleaned or None

    @field_validator("signatureImage", mode="before")
    @classmethod
    def _validate_signature_image(cls, v):
        if v is None:
            return None
        if not isinstance(v, str):
            raise ValueError("signatureImage must be a data URL")
        cleaned = v.strip()
        if not cleaned:
            return None
        if len(cleaned) > _MAX_SIGNATURE_LENGTH:
            raise ValueError(f"signatureImage must be at most {_MAX_SIGNATURE_LENGTH} characters")
        if not cleaned.startswith(_SIGNATURE_PREFIXES):
            raise ValueError("signatureImage must be a PNG or JPEG base64 data URL")
        b64_payload = cleaned.split(",", 1)[1]
        if not b64_payload:
            raise ValueError("signatureImage data is empty")
        try:
            decoded = base64.b64decode(b64_payload, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise ValueError("signatureImage contains invalid base64 data") from exc
        if not decoded:
            raise ValueError("signatureImage data is empty")
        return cleaned


class BranchDetailsCreate(_SignatureFields):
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


class BranchDetailsUpdate(_SignatureFields):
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
    authorizedSignatory: Optional[str] = None
    signatureImage: Optional[str] = None

    class Config:
        from_attributes = True
