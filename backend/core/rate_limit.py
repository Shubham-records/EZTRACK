import logging
from fastapi import Request
from jose import jwt
from core.config import settings
from core.security import JWT_AUDIENCE, JWT_ISSUER, decode_access_token

logger = logging.getLogger(__name__)

try:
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
    
except ImportError:
    limiter = None
    logger.warning(
        "SEC-HIGH-03: slowapi is not installed — ALL rate limits are DISABLED. "
        "Run: pip install slowapi"
    )

def rate_limit(limit_str: str):
    """
    Decorator for rate limiting endpoints using the central limiter.
    """
    if limiter:
        return limiter.limit(limit_str)
    # SEC-HIGH-03: limiter missing — log every decoration so it's visible in startup logs
    logger.warning("SEC-HIGH-03: rate_limit(%r) is a no-op — slowapi not installed.", limit_str)
    def _noop(fn):
        return fn
    return _noop
