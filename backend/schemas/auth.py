import re
from schemas.base import AppBaseModel as BaseModel
from pydantic import field_validator


class LoginRequest(BaseModel):
    username: str
    password: str


class LoginResponse(BaseModel):
    message: str
    eztracker_jwt_access_control_token: str
    eztracker_jwt_databaseName_control_token: str
    refresh_token: str


class SignupRequest(BaseModel):
    username: str
    password: str
    GYMNAME: str
    EMAILID: str

    @field_validator('password')
    @classmethod
    def validate_password_strength(cls, v: str) -> str:
        """AUDIT-FIX (AUTH-04): Enforce password complexity."""
        if len(v) < 8:
            raise ValueError('Password must be at least 8 characters long')
        if not re.search(r'[A-Z]', v):
            raise ValueError('Password must contain at least one uppercase letter')
        if not re.search(r'\d', v):
            raise ValueError('Password must contain at least one digit')
        return v


class TokenData(BaseModel):
    gymId: str | None = None
    username: str | None = None


class RefreshRequest(BaseModel):
    refresh_token: str


class StaffLoginRequest(BaseModel):
    """Staff login credentials."""
    gym_id: str
    username: str
    password: str

class RequestOTPRequest(BaseModel):
    email: str

class VerifySignupRequest(BaseModel):
    username: str
    password: str
    GYMNAME: str
    EMAILID: str
    otp: str
    otp_token: str

    @field_validator('password')
    @classmethod
    def validate_password_strength(cls, v: str) -> str:
        """AUDIT-FIX (AUTH-04): Enforce password complexity."""
        if len(v) < 8:
            raise ValueError('Password must be at least 8 characters long')
        if not re.search(r'[A-Z]', v):
            raise ValueError('Password must contain at least one uppercase letter')
        if not re.search(r'\d', v):
            raise ValueError('Password must contain at least one digit')
        return v

class VerifyOTPRequest(BaseModel):
    email: str
    otp: str
    otp_token: str

class ResetPasswordRequest(BaseModel):
    email: str
    password: str
    reset_token: str

    @field_validator('password')
    @classmethod
    def validate_password_strength(cls, v: str) -> str:
        """AUDIT-FIX (AUTH-04): Enforce password complexity."""
        if len(v) < 8:
            raise ValueError('Password must be at least 8 characters long')
        if not re.search(r'[A-Z]', v):
            raise ValueError('Password must contain at least one uppercase letter')
        if not re.search(r'\d', v):
            raise ValueError('Password must contain at least one digit')
        return v
