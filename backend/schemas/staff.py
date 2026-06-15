from pydantic import field_validator
from schemas.base import AppBaseModel as BaseModel, UUIDStr
from typing import List, Optional, Literal
from datetime import datetime
from core.validators import validate_password


class UserBase(BaseModel):
    username: str
    role: Optional[Literal["OWNER", "MANAGER", "STAFF"]] = "STAFF"
    permissions: Optional[List[str]] = []
    branchIds: Optional[List[str]] = []
    isActive: Optional[bool] = True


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
    branchIds: Optional[List[str]] = None
    password: Optional[str] = None  # will be hashed before storage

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
