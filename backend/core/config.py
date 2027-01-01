from pydantic_settings import BaseSettings, SettingsConfigDict
import os
from pydantic import field_validator

class Settings(BaseSettings):
    DATABASE_URL: str
    JWT_SECRET_KEY: str
    JWT_SECRET_KEY_PREVIOUS: str | None = None
    PREVIOUS_KEY_EXPIRES_AT: str | None = None
    ENCRYPTION_KEY: str
    ALGORITHM: str = "HS256"
    SECURE_COOKIES: bool = True
    # SEC-03: Reduced from 720 (12 hours) → 30 minutes.
    # Short-lived tokens limit exposure of stolen tokens.
    # TODO Sprint 2: implement refresh tokens (SEC-03) so frontend can silently renew.
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 30
    SMTP_USERNAME: str | None = None
    SMTP_PASSWORD: str | None = None
    RESEND_API_KEY: str | None = None
    RESEND_FROM_EMAIL: str = "onboarding@resend.dev"
    DB_POOL_SIZE: int = 3
    DB_MAX_OVERFLOW: int = 7
    DB_POOL_THRESHOLD: int = 60
    SUPERADMIN_USERNAME: str | None = None
    SUPERADMIN_PASSWORD_HASH: str | None = None
    WHATSAPP_PROVIDER_MODE: str | None = None
    # Old ENCRYPTION_KEY. Set it only during a key change.
    ENCRYPTION_KEY_PREVIOUS: str | None = None
    PUBLIC_API_URL: str | None = None

    @field_validator("ENCRYPTION_KEY")
    @classmethod
    def validate_encryption_key(cls, v: str) -> str:
        if len(v) != 64:
            raise ValueError("ENCRYPTION_KEY must be exactly 64 characters long.")
        try:
            bytes.fromhex(v)
        except ValueError:
            raise ValueError("ENCRYPTION_KEY must be a valid hex string.")
        return v

    @property
    def is_vercel(self) -> bool:
        return os.getenv("VERCEL") == "1" or os.getenv("VERCEL_ENV") is not None

    model_config = SettingsConfigDict(
        env_file=(".env", "EZTRACK.env", "../.env"),
        env_file_encoding="utf-8",
        extra="ignore"
    )

settings = Settings()
