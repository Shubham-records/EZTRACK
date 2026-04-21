import logging
from fastapi import Request
from jose import jwt
from core.config import settings
from core.security import JWT_AUDIENCE, JWT_ISSUER, decode_access_token

logger = logging.getLogger(__name__)

try:
    from slowapi import Limiter
    from slowapi.util import get_remote_address
    
    def get_gym_id_from_token(request: Request) -> str:
        """SEC-01/SEC-VULN-11: Rate-limit key from cookie-only JWT. Falls back to IP."""
        ip_addr = get_remote_address(request)
        token = request.cookies.get("access_token")
                
        if token:
            try:
                payload = decode_access_token(token)
                # DATA-04: support 'sub' or 'gymId'
                gymId = payload.get("sub") or payload.get("gymId")
                if gymId:
                    # SEC-VULN-11: Key purely on gymId for authenticated endpoints to prevent
                    # distributed IP attack bypassing the per-gym threshold.
                    return f"gym:{gymId}"
            except Exception:
                pass
                    
        return ip_addr

    limiter = Limiter(key_func=get_gym_id_from_token, default_limits=["100/minute"])
    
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
