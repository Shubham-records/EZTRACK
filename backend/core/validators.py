"""core/validators.py — Shared Pydantic field validators.

DUP-02: Single canonical password validator referenced by all schemas that
validate password strength (SignupRequest, VerifySignupRequest, ResetPasswordRequest,
UserCreate, UserUpdate). Keeps rules consistent across all entry points.
"""
import re


def validate_password(v: str) -> str:
    """
    Enforce password complexity. Safe to use on both required and optional
    password fields — returns the value unchanged if falsy (None / empty string).
    """
    if not v:
        return v
    if len(v) < 8:
        raise ValueError("Password must be at least 8 characters long")
    if not re.search(r"[A-Z]", v):
        raise ValueError("Password must contain at least one uppercase letter")
    if not re.search(r"\d", v):
        raise ValueError("Password must contain at least one digit")
    return v
