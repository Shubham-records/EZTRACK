from pydantic import field_validator
from schemas.base import AppBaseModel as BaseModel, UUIDStr
from typing import List, Optional, Literal, Any
from datetime import datetime
from core.validators import validate_password


class UserBase(BaseModel):
    username: str
    role: Optional[Literal["OWNER", "MANAGER", "STAFF"]] = "STAFF"
    permissions: Optional[List[str]] = []
    branchIds: Optional[List[UUIDStr]] = []
    isActive: Optional[bool] = True

    # Profile fields
    fullName: Optional[str] = None
    phone: Optional[str] = None
    email: Optional[str] = None
    address: Optional[str] = None
    gender: Optional[str] = None
    dob: Optional[str] = None
    joiningDate: Optional[str] = None
    documentType: Optional[str] = None
    documentNumber: Optional[str] = None
    documentUrl: Optional[str] = None
    photoUrl: Optional[str] = None


class UserCreate(UserBase):
    password: str
    gymId: Optional[str] = None  # Optional — inferred from JWT in create_staff()

    @field_validator("password")
    @classmethod
    def password_strength(cls, v):
        return validate_password(v)


class UserUpdate(BaseModel):
    """
    SEC-NEW-05: Typed update schema — replaces raw dict in update_staff().
    Only explicitly listed safe fields are accepted.
    Role is validated as a Literal to prevent garbage values like 'SUPERADMIN'.
    """
    role: Optional[Literal["OWNER", "MANAGER", "STAFF"]] = None
    permissions: Optional[List[str]] = None
    branchIds: Optional[List[UUIDStr]] = None
    password: Optional[str] = None  # will be hashed before storage

    # Profile fields
    fullName: Optional[str] = None
    phone: Optional[str] = None
    email: Optional[str] = None
    address: Optional[str] = None
    gender: Optional[str] = None
    dob: Optional[str] = None
    joiningDate: Optional[str] = None
    documentType: Optional[str] = None
    documentNumber: Optional[str] = None

    @field_validator("password")
    @classmethod
    def password_strength(cls, v):
        return validate_password(v)

    # NOTE: username, gymId, id are NOT accepted here.
    # Username changes require a separate endpoint with duplicate checking.


class UserResponse(UserBase):
    id: UUIDStr
    gymId: UUIDStr
    createdAt: datetime
    # password is never returned

    class Config:
        from_attributes = True

    @field_validator("photoUrl", "documentUrl", mode="before")
    @classmethod
    def resolve_signed_url(cls, v: Any) -> Optional[str]:
        if not v or not isinstance(v, str):
            return None
        if v.startswith("http://") or v.startswith("https://"):
            return v
        from core.storage import get_signed_url_or_none
        return get_signed_url_or_none(v)
