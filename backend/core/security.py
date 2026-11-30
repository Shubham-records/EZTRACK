"""
core/security.py
================
Password hashing and JWT token creation.

SEC-NEW-02: JWTs now include 'iss' (issuer) and 'aud' (audience) claims.
            jwt.decode() in core/dependencies.py validates these, ensuring
            that tokens from other services using the same secret key are rejected.
"""
from datetime import datetime, timedelta, timezone
from typing import Optional
from jose import jwt
from passlib.context import CryptContext
from passlib.exc import PasswordSizeError
from core.config import settings

pwd_context = CryptContext(schemes=["bcrypt"], deprecated="auto")

# SEC-NEW-02: Fixed issuer and audience for all tokens issued by this service.
JWT_ISSUER  = "eztrack-api"
JWT_AUDIENCE = "eztrack-client"

# SEC-V-05: Pre-computed bcrypt hash used for timing-safe login.
# When a gym or user is not found, run verify_password(input, DUMMY_HASH) to
# ensure the response time equals a real failed bcrypt comparison (~80-150ms).
# This prevents timing-based enumeration of valid usernames/gym IDs.
DUMMY_HASH = "$2b$12$EixZaYVK1fsbw1ZfbX3OXePaWxn96p36zLtKlIVVPdL.rXY66qIq2"


def verify_password(plain_password: str, hashed_password: str) -> bool:
    try:
        return pwd_context.verify(plain_password, hashed_password)
    except (PasswordSizeError, ValueError):
        return False


async def verify_password_async(plain_password: str, hashed_password: str) -> bool:
    """Issue-21: bcrypt is CPU-bound (~80-150 ms). Run off the event loop so
    concurrent requests are not blocked during login bursts."""
    import asyncio
    return await asyncio.to_thread(verify_password, plain_password, hashed_password)




def get_password_hash(password):
    return pwd_context.hash(password)


def create_access_token(data: dict, expires_delta: Optional[timedelta] = None):
    """
    Create a signed JWT access token.

    SEC-NEW-02: Injects 'iss' (issuer) and 'aud' (audience) claims so that
    tokens from this service cannot be accepted by a different service
    even if they share the same JWT_SECRET_KEY.
    """
    to_encode = data.copy()
    from datetime import datetime, timezone
    if expires_delta:
        expire = datetime.now(timezone.utc) + expires_delta
    else:
        expire = datetime.now(timezone.utc) + timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
    to_encode.update({
        "exp": expire,
        "iss": JWT_ISSUER,   # SEC-NEW-02: issuer claim
        "aud": JWT_AUDIENCE, # SEC-NEW-02: audience claim
    })
    encoded_jwt = jwt.encode(to_encode, settings.JWT_SECRET_KEY, algorithm=settings.ALGORITHM)
    return encoded_jwt


def decode_access_token(token: str) -> dict:
    """
    Decode a JWT access token. 
    SEC-V-06: Evaluates against JWT_SECRET_KEY first. If signature fails,
    tries JWT_SECRET_KEY_PREVIOUS to support key rotation without invalidating
    all active sessions simultaneously.
    """
    algorithms = [settings.ALGORITHM]
    
    try:
        return jwt.decode(token, settings.JWT_SECRET_KEY, algorithms=algorithms, audience=JWT_AUDIENCE, issuer=JWT_ISSUER)
    except jwt.JWTError as e:
        if settings.JWT_SECRET_KEY_PREVIOUS:
            from datetime import datetime
            
            # Check if an expiration deadline is configured for the old key
            if settings.PREVIOUS_KEY_EXPIRES_AT:
                try:
                    expires_at = datetime.fromisoformat(settings.PREVIOUS_KEY_EXPIRES_AT)
                    if expires_at.tzinfo is None:
                        expires_at = expires_at.replace(tzinfo=timezone.utc)
                    if datetime.now(timezone.utc) > expires_at:
                        raise e # The previous key has expired
                except ValueError:
                    pass # Keep using it if the string is malformed rather than crashing existing sessions
            
            try:
                return jwt.decode(token, settings.JWT_SECRET_KEY_PREVIOUS, algorithms=algorithms, audience=JWT_AUDIENCE, issuer=JWT_ISSUER)
            except jwt.JWTError:
                raise e
        raise e
