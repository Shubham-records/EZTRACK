from schemas.base import AppBaseModel as BaseModel
from pydantic import field_validator
from core.validators import validate_password


class LoginRequest(BaseModel):
    username: str
    password: str


class LoginResponse(BaseModel):
    message: str
    session_indicator: str
    gym_id: str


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
        return validate_password(v)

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
        return validate_password(v)
