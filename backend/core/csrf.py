"""
core/csrf.py — Double-Submit Cookie CSRF Protection
=====================================================
SEC-VULN-10: Prevents cross-site state-changing attacks when using HttpOnly
cookie-based authentication.

Strategy (Double-Submit Cookie):
  1. On login/refresh, the backend sets a non-HttpOnly cookie `csrf_token`
     containing a random token. (Non-HttpOnly so JavaScript can read it.)
  2. The frontend reads `csrf_token` from `document.cookie` and sends it
     as an `X-CSRF-Token` header on every state-changing request.
  3. This middleware validates that the header matches the cookie on every
     POST/PUT/PATCH/DELETE request.

Why this works:
  - A cross-site attacker can trigger the browser to send cookies (including
    the csrf_token cookie) automatically, but they CANNOT read the cookie
    value (due to SameSite + origin isolation) and therefore cannot set the
    matching X-CSRF-Token header.

Exempt paths:
  - /api/auth/login, /api/auth/signup — no cookie
    exists yet at login time.
  - /api/auth/request_signup_otp, /api/auth/request_otp, /api/auth/verify_otp,
    /api/auth/reset_password — unauthenticated OTP flows.
  - /api/auth/refresh — SEC-08 REVISED: exempt because:
      (a) The access_token is EXPIRED at refresh time, so HMAC-based
          validation is impossible. The double-submit fallback also requires
          the csrf_token cookie, which may be absent in cross-origin
          deployments where the cookie is set on the backend domain.
      (b) Real security comes from the HttpOnly refresh_token cookie. A
          cross-site request can trigger the browser to SEND it, but that
          only rotates the attacker's own session — no sensitive state
          change or data exfiltration occurs. Same reasoning as /api/auth/logout.
  - /api/auth/logout — HttpOnly refresh_token is proof enough; no destructive
    data change occurs.
  - GET, HEAD, OPTIONS — safe methods (read-only).
"""

import hashlib
import hmac
import secrets
import logging
from starlette.middleware.base import BaseHTTPMiddleware
from fastapi import Request
from fastapi.responses import JSONResponse

logger = logging.getLogger(__name__)

# Paths that are exempt from CSRF validation (unauthenticated endpoints only).
# SEC-08 REVISED: /api/auth/refresh is now exempt — see module docstring above.
CSRF_EXEMPT_PATHS = frozenset({
    "/api/auth/login",
    "/api/auth/login/",
    "/api/auth/signup",
    "/api/auth/signup/",
    "/api/auth/refresh",
    "/api/auth/refresh/",
    "/api/auth/request_signup_otp",
    "/api/auth/request_otp",
    "/api/auth/verify_otp",
    "/api/auth/reset_password",
    "/api/auth/reset_password/",
    "/api/auth/logout",
    "/api/auth/logout/",
    # Legacy 410 shim: old mobile builds must receive the "Use /api/auth/login" hint, not a CSRF 403.
    # Remove together with the shim route in rollout step 4.
    "/api/auth/staff-login",
    "/api/auth/staff-login/",
    "/api/superadmin/login",
    "/api/superadmin/login/",
    "/",
    "/health",
    "/health/",
})

# Safe HTTP methods that don't require CSRF validation
SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


def generate_csrf_token(access_token: str | None = None) -> str:
    """
    Generate a CSRF token bound to the current access token.
    VULN-7: HMAC(JWT_SECRET, access_token) binds the CSRF token to the session.
    A stolen CSRF token becomes invalid once the access token rotates.
    Falls back to a random token when no access_token is available.
    """
    if access_token:
        from core.config import settings
        return hmac.new(
            settings.JWT_SECRET_KEY.encode(),
            access_token.encode(),
            hashlib.sha256,
        ).hexdigest()
    return secrets.token_urlsafe(32)


class CSRFMiddleware(BaseHTTPMiddleware):
    """
    SEC-VULN-10: Double-submit cookie CSRF protection.
    Validates X-CSRF-Token header against csrf_token cookie for
    all state-changing requests (POST, PUT, PATCH, DELETE).
    """

    async def dispatch(self, request: Request, call_next):
        # Skip safe methods
        if request.method in SAFE_METHODS:
            return await call_next(request)

        # Use exact match — ASGI paths are case-sensitive; .lower() was wrong
        # and would incorrectly exempt mixed-case paths from CSRF checks.
        # Clean up any duplicate slashes (e.g. "//api/auth/logout" -> "/api/auth/logout")
        path = request.url.path
        while "//" in path:
            path = path.replace("//", "/")
        path = path.rstrip("/")
        if path in CSRF_EXEMPT_PATHS or f"{path}/" in CSRF_EXEMPT_PATHS:
            return await call_next(request)

        # Public Fast2SMS webhook verifies a per-connection secret header.
        if path.startswith("/api/public/whatsapp/fast2sms/"):
            return await call_next(request)

        # Superadmin endpoints never use cookies; require a non-empty Bearer token
        # on state-changing paths and skip cookie-based CSRF validation.
        if path == "/api/superadmin" or path.startswith("/api/superadmin/"):
            auth_header = request.headers.get("Authorization", "")
            bearer_parts = auth_header.split(" ", 1)
            has_bearer = (
                len(bearer_parts) == 2
                and bearer_parts[0] == "Bearer"
                and bool(bearer_parts[1].strip())
            )
            if not has_bearer:
                return JSONResponse(
                    status_code=401,
                    content={"detail": "Missing superadmin bearer token."},
                )
            return await call_next(request)

        # Mobile / pure-Bearer requests with no auth cookies are immune to browser
        # CSRF; skip validation only when neither access_token nor refresh_token
        # cookie is present. Cookie-authenticated requests must always pass CSRF.
        auth_header = request.headers.get("Authorization", "")
        bearer_parts = auth_header.split(" ", 1)
        has_bearer = (
            len(bearer_parts) == 2
            and bearer_parts[0] == "Bearer"
            and bool(bearer_parts[1].strip())
        )
        has_auth_cookies = bool(
            request.cookies.get("access_token") or request.cookies.get("refresh_token")
        )
        if has_bearer and not has_auth_cookies:
            return await call_next(request)

        # Validate CSRF token
        cookie_token = request.cookies.get("csrf_token")
        header_token = request.headers.get("X-CSRF-Token")

        if not cookie_token or not header_token:
            logger.warning(
                "SEC-VULN-10: CSRF token missing on %s %s (cookie=%s, header=%s)",
                request.method, request.url.path,
                "present" if cookie_token else "missing",
                "present" if header_token else "missing",
            )
            return JSONResponse(
                status_code=403,
                content={"detail": "CSRF token missing. Please refresh the page and try again."},
            )

        # VULN-7: Validate against HMAC-derived expected value using the access token.
        # This binds the CSRF token to the session — rotating the access token invalidates old CSRF tokens.
        # If no access token is present and the path is not exempt, reject the request.
        access_token = request.cookies.get("access_token")
        if not access_token:
            auth_header = request.headers.get("Authorization")
            if auth_header and auth_header.startswith("Bearer "):
                access_token = auth_header.split(" ")[1]

        if access_token:
            expected = generate_csrf_token(access_token)
            valid = secrets.compare_digest(expected, header_token)
        else:
            # SEC-CRIT-2: No access token and path is not exempt — reject.
            # An attacker could bypass CSRF by stripping the access_token and
            # sending their own matched CSRF tokens without this guard.
            valid = False

        if not valid:
            logger.warning(
                "SEC-VULN-10: CSRF token mismatch on %s %s",
                request.method, request.url.path,
            )
            return JSONResponse(
                status_code=403,
                content={"detail": "CSRF token invalid. Please refresh the page and try again."},
            )

        return await call_next(request)
