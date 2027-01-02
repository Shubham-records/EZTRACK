import logging
from fastapi import Request
from jose import jwt
from core.config import settings
from core.security import JWT_AUDIENCE, JWT_ISSUER, decode_access_token

logger = logging.getLogger(__name__)

from slowapi import Limiter
from slowapi.util import get_remote_address

def get_rate_limit_key(request: Request) -> str:
    """
    SEC-01: Per-user rate-limit key derived from cookie JWT. Falls back to gymId,
    then to IP. Keying on userId prevents a single staff member from exhausting
    the shared gym bucket (old gymId keying allowed any one user to lock out
    the entire gym).
    """
    ip_addr = get_remote_address(request)
    token = request.cookies.get("access_token")

    if token:
        try:
            payload = decode_access_token(token)
            if payload.get("scope") == "superadmin" and payload.get("sa"):
                return f"sa:{payload['sa']}"
            # Staff tokens carry userId — use it for per-user isolation.
            userId = payload.get("userId")
            if userId:
                return f"user:{userId}"
            # Gym-owner token: no userId, key on gymId.
            gymId = payload.get("sub") or payload.get("gymId")
            if gymId:
                return f"gym:{gymId}"
        except Exception:
            pass

    return ip_addr

# SEC-MEDIUM: 30/min default prevents list-endpoint abuse (pagination at 500 rows
# uncached would saturate the per-gym DB pool at 100/min). Write endpoints
# override this with lower per-endpoint decorators (@rate_limit("10/minute")).
limiter = Limiter(key_func=get_rate_limit_key, default_limits=["30/minute"])

def rate_limit(limit_str: str):
    """
    Decorator for rate limiting endpoints using the central limiter.
    """
    return limiter.limit(limit_str)

import time
from collections import defaultdict
from fastapi import HTTPException

_login_attempts = defaultdict(list)

def check_login_rate_limit(request: Request, username: str):
    """
    SEC-10: Custom rate limiter for login. IP-fallback shares rate limits across
    tenants. This uses a composite key of IP + username to prevent a brute-force
    on one tenant from locking out another tenant on the same NAT.
    """
    ip_addr = get_remote_address(request)
    key = f"{ip_addr}:{username}"
    now = time.time()
    
    # Prune old attempts (> 60 seconds)
    _login_attempts[key] = [t for t in _login_attempts.get(key, []) if now - t < 60]
    
    if len(_login_attempts[key]) >= 10:
        raise HTTPException(status_code=429, detail="Too Many Requests")
        
    _login_attempts[key].append(now)
