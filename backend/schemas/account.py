"""Schemas for self-service account endpoints."""

from typing import Any, Optional

from pydantic import EmailStr, Field, field_validator

from core.identity import normalize
from core.validators import validate_password
from schemas.base import AppBaseModel as BaseModel
from schemas.staff import _clean_username


class ProfileUpdateRequest(BaseModel):
    """Payload for updating the gym name."""

    gymName: str

    @field_validator("gymName")
    @classmethod
    def clean_gym_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not 1 <= len(cleaned) <= 100:
            raise ValueError("Gym name must be 1 to 100 characters.")
        return cleaned


class ChangePasswordRequest(BaseModel):
    """Payload for changing the caller's own password."""

    currentPassword: str = Field(..., min_length=1, max_length=128)
    newPassword: str = Field(..., min_length=1, max_length=128)
    refresh_token: Optional[str] = None

    @field_validator("newPassword")
    @classmethod
    def validate_new_password(cls, v: str) -> str:
        if not v:
            raise ValueError("New password is required.")
        return validate_password(v)


class ChangeUsernameRequest(BaseModel):
    """Payload for changing the primary owner's username."""

    currentPassword: str = Field(..., min_length=1, max_length=128)
    newUsername: str

    @field_validator("newUsername")
    @classmethod
    def validate_new_username(cls, v: str) -> str:
        return _clean_username(v)


class ChangeEmailRequest(BaseModel):
    """Payload for requesting an email change OTP."""

    currentPassword: str = Field(..., min_length=1, max_length=128)
    newEmail: EmailStr

    @field_validator("newEmail", mode="before")
    @classmethod
    def strip_email(cls, v: Any) -> Any:
        if isinstance(v, str):
            return v.strip()
        return v

    @field_validator("newEmail")
    @classmethod
    def normalize_new_email(cls, v: EmailStr) -> str:
        norm = normalize(str(v))
        if not norm:
            raise ValueError("Invalid email address.")
        return norm


class ConfirmEmailChangeRequest(BaseModel):
    """Payload for confirming an email change with an OTP."""

    otp: str = Field(..., min_length=1, max_length=20)
    otp_token: str = Field(..., min_length=1, max_length=256)

    @field_validator("otp", "otp_token")
    @classmethod
    def strip_non_empty(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Value must not be empty.")
        return cleaned
