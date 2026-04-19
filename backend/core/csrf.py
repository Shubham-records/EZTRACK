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
  - /api/auth/login, /api/auth/signup, /api/auth/staff-login — no cookie
    exists yet at login time.
  - /api/auth/request_signup_otp, /api/auth/request_otp, /api/auth/verify_otp,
    /api/auth/reset_password — unauthenticated OTP flows.
  - GET, HEAD, OPTIONS — safe methods (read-only).
"""

import secrets
import logging
from starlette.middleware.base import BaseHTTPMiddleware
from fastapi import Request
from fastapi.responses import JSONResponse

logger = logging.getLogger(__name__)

# Paths that are exempt from CSRF validation (unauthenticated endpoints only).
# SEC-08: /api/auth/refresh is NOT exempt — CSRF token is available post-login.
CSRF_EXEMPT_PATHS = frozenset({
    "/api/auth/login",
    "/api/auth/login/",
    "/api/auth/signup",
    "/api/auth/signup/",
    "/api/auth/staff-login",
    "/api/auth/staff-login/",
    "/api/auth/request_signup_otp",
    "/api/auth/request_otp",
    "/api/auth/verify_otp",
    "/api/auth/reset_password",
    "/",
    "/health",
})

# Safe HTTP methods that don't require CSRF validation
SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


def generate_csrf_token() -> str:
    """Generate a cryptographically secure CSRF token."""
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

        # SEC-08: Normalize to lowercase to prevent bypass on case-insensitive hosts
        path = request.url.path.rstrip("/").lower()
        if path in CSRF_EXEMPT_PATHS or f"{path}/" in CSRF_EXEMPT_PATHS:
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

        # Constant-time comparison to prevent timing attacks
        if not secrets.compare_digest(cookie_token, header_token):
            logger.warning(
                "SEC-VULN-10: CSRF token mismatch on %s %s",
                request.method, request.url.path,
            )
            return JSONResponse(
                status_code=403,
                content={"detail": "CSRF token invalid. Please refresh the page and try again."},
            )

        return await call_next(request)
