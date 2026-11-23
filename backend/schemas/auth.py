import re
from schemas.base import AppBaseModel as BaseModel
from pydantic import field_validator
from core.validators import validate_password

SLUG_RE = re.compile(r'^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$')


class LoginRequest(BaseModel):
    username: str
    password: str


class LoginResponse(BaseModel):
    message: str
    access_token: str
    refresh_token: str
    csrf_token: str
    gym_id: str | None = None
    role: str | None = None


class SignupRequest(BaseModel):
    username: str
    password: str
    GYMNAME: str
    EMAILID: str

    @field_validator('password')
    @classmethod
    def validate_password_strength(cls, v: str) -> str:
        return validate_password(v)


class RefreshRequest(BaseModel):
    refresh_token: str


class StaffLoginRequest(BaseModel):
    """Staff login credentials — uses human-readable gym slug, not UUID."""
    gym_slug: str
    username: str
    password: str

class RequestOTPRequest(BaseModel):
    email: str

    @field_validator('email')
    @classmethod
    def clean_email(cls, v: str) -> str:
        return v.strip().lower()

class VerifySignupRequest(BaseModel):
    username: str
    password: str
    GYMNAME: str
    EMAILID: str
    slug: str
    otp: str
    otp_token: str

    @field_validator('otp')
    @classmethod
    def clean_otp(cls, v: str) -> str:
        return v.strip()

    @field_validator('EMAILID')
    @classmethod
    def clean_email(cls, v: str) -> str:
        return v.strip().lower()

    @field_validator('otp_token')
    @classmethod
    def clean_token(cls, v: str) -> str:
        return v.strip()

    @field_validator('password')
    @classmethod
    def validate_password_strength(cls, v: str) -> str:
        return validate_password(v)

    @field_validator('slug')
    @classmethod
    def validate_slug_format(cls, v: str) -> str:
        v = v.strip().lower()
        if not SLUG_RE.match(v):
            raise ValueError(
                'Slug must be 3–50 characters, lowercase letters, numbers and hyphens only, '
                'and cannot start or end with a hyphen.'
            )
        return v

class VerifyOTPRequest(BaseModel):
    email: str
    otp: str
    otp_token: str

    @field_validator('otp')
    @classmethod
    def clean_otp(cls, v: str) -> str:
        return v.strip()

    @field_validator('email')
    @classmethod
    def clean_email(cls, v: str) -> str:
        return v.strip().lower()

    @field_validator('otp_token')
    @classmethod
    def clean_token(cls, v: str) -> str:
        return v.strip()

class ResetPasswordRequest(BaseModel):
    email: str
    password: str
    reset_token: str

    @field_validator('password')
    @classmethod
    def validate_password_strength(cls, v: str) -> str:
        return validate_password(v)
