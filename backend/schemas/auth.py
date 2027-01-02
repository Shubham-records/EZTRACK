from typing import Any

from pydantic import Field, field_validator, model_validator

from core.identity import is_valid_username
from core.validators import validate_password
from schemas.base import AppBaseModel as BaseModel


def _alias_legacy_field(data: Any, target: str, legacy: str) -> Any:
    if isinstance(data, dict) and not data.get(target) and data.get(legacy) is not None:
        return {**data, target: data[legacy]}
    return data


def _validate_username_value(v: str) -> str:
    cleaned = v.strip()
    if not is_valid_username(cleaned):
        raise ValueError(
            "Username must be 3–50 characters and cannot contain '@' or spaces."
        )
    return cleaned


class LoginRequest(BaseModel):
    identifier: str
    password: str = Field(..., max_length=128)
    client: str | None = Field(default=None, max_length=16)

    @model_validator(mode="before")
    @classmethod
    def accept_legacy_username(cls, data: Any) -> Any:
        return _alias_legacy_field(data, "identifier", "username")


class LoginResponse(BaseModel):
    message: str
    access_token: str
    refresh_token: str
    csrf_token: str
    gym_id: str | None = None
    role: str | None = None
    user_id: str | None = None


class SignupRequest(BaseModel):
    username: str
    password: str
    GYMNAME: str
    EMAILID: str

    @field_validator("username")
    @classmethod
    def validate_username_format(cls, v: str) -> str:
        return _validate_username_value(v)

    @field_validator("password")
    @classmethod
    def validate_password_strength(cls, v: str) -> str:
        return validate_password(v)


class RefreshRequest(BaseModel):
    refresh_token: str


class RequestOTPRequest(BaseModel):
    identifier: str

    @model_validator(mode="before")
    @classmethod
    def accept_legacy_email(cls, data: Any) -> Any:
        return _alias_legacy_field(data, "identifier", "email")

    @field_validator("identifier")
    @classmethod
    def clean_identifier(cls, v: str) -> str:
        return v.strip().lower()


class VerifySignupRequest(BaseModel):
    username: str
    password: str
    GYMNAME: str
    EMAILID: str
    otp: str
    otp_token: str

    @field_validator("username")
    @classmethod
    def validate_username_format(cls, v: str) -> str:
        return _validate_username_value(v)

    @field_validator("otp")
    @classmethod
    def clean_otp(cls, v: str) -> str:
        return v.strip()

    @field_validator("EMAILID")
    @classmethod
    def clean_email(cls, v: str) -> str:
        return v.strip().lower()

    @field_validator("otp_token")
    @classmethod
    def clean_token(cls, v: str) -> str:
        return v.strip()

    @field_validator("password")
    @classmethod
    def validate_password_strength(cls, v: str) -> str:
        return validate_password(v)


class VerifyOTPRequest(BaseModel):
    email: str
    otp: str
    otp_token: str

    @model_validator(mode="before")
    @classmethod
    def accept_identifier_as_email(cls, data: Any) -> Any:
        return _alias_legacy_field(data, "email", "identifier")

    @field_validator("otp")
    @classmethod
    def clean_otp(cls, v: str) -> str:
        return v.strip()

    @field_validator("email")
    @classmethod
    def clean_email(cls, v: str) -> str:
        return v.strip().lower()

    @field_validator("otp_token")
    @classmethod
    def clean_token(cls, v: str) -> str:
        return v.strip()


class ResetPasswordRequest(BaseModel):
    identifier: str
    password: str
    reset_token: str

    @model_validator(mode="before")
    @classmethod
    def accept_legacy_email(cls, data: Any) -> Any:
        return _alias_legacy_field(data, "identifier", "email")

    @field_validator("identifier")
    @classmethod
    def clean_identifier(cls, v: str) -> str:
        return v.strip().lower()

    @field_validator("password")
    @classmethod
    def validate_password_strength(cls, v: str) -> str:
        return validate_password(v)
