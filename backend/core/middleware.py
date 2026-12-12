import os
import uuid
import asyncio
import logging
from fastapi import Request
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware

logger = logging.getLogger(__name__)

# ─── Security Headers Middleware ──────────────────────────────────────────────

class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    """
    SEC-V-07: Ensure minimal security headers to protect against clickjacking, MIME-sniffing and caching sensitive API responses.
    """
    async def dispatch(self, request: Request, call_next):
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        
        # HIGH-AUDIT: Split cache policy for API JSON vs Image proxies
        path = request.url.path
        if path.endswith("/image") or path.endswith("/receipt") or path.endswith("/logo"):
            response.headers["Cache-Control"] = "private, max-age=300"
        else:
            response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
            
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; "
            "script-src 'self'; "
            "connect-src 'self'; "
            "img-src 'self' data: blob: https://*.supabase.co https://*.r2.dev; "
            "frame-ancestors 'none';"
        )
        response.headers["Permissions-Policy"] = (
            "camera=(), microphone=(), geolocation=(), usb=(), payment=()"
        )
        
        # SEC-NEW-10: Add Strict-Transport-Security header to all responses.
        response.headers["Strict-Transport-Security"] = "max-age=63072000; includeSubDomains; preload"
        
        return response


# ─── Request Body Size Limit Middleware ──────────────────────────────────────

MAX_REQUEST_BODY_SIZE = 10 * 1024 * 1024  # 10 MB

class ContentSizeLimitMiddleware(BaseHTTPMiddleware):
    """
    P0-7 / SEC-V-04: Reject any request body exceeding MAX_REQUEST_BODY_SIZE (10 MB).
    """
    async def dispatch(self, request: Request, call_next):
        content_length = request.headers.get("content-length")
        if content_length:
            try:
                size = int(content_length)
            except ValueError:
                size = 0
            if size > MAX_REQUEST_BODY_SIZE:
                return JSONResponse(
                    status_code=413,
                    content={"detail": "Request body too large. Maximum allowed size is 10 MB."},
                )

        if request.method in ("POST", "PUT", "PATCH"):
            receive = request.receive
            total_bytes = 0

            async def wrapped_receive():
                nonlocal total_bytes
                message = await receive()
                if message["type"] == "http.request":
                    total_bytes += len(message.get("body", b""))
                    if total_bytes > MAX_REQUEST_BODY_SIZE:
                        raise RuntimeError("Request body too large")
                return message

            request._receive = wrapped_receive

        try:
            return await call_next(request)
        except RuntimeError as e:
            if str(e) == "Request body too large":
                return JSONResponse(
                    status_code=413,
                    content={"detail": "Request body too large. Maximum allowed size is 10 MB."},
                )
            raise


# ─── Request IP Middleware ───────────────────────────────────────────────────

_trusted_proxies_raw = os.getenv("TRUSTED_PROXY_IPS", "")
TRUSTED_PROXY_IPS = {ip.strip() for ip in _trusted_proxies_raw.split(",") if ip.strip()}

_is_vercel = os.getenv("VERCEL") == "1" or os.getenv("VERCEL_ENV") is not None
_is_dev = os.getenv("VERCEL_ENV", "development").lower() == "development"

if not TRUSTED_PROXY_IPS and not _is_vercel and not _is_dev:
    raise RuntimeError(
        "SEC-10: TRUSTED_PROXY_IPS is not set and this is not a Vercel deployment. "
        "Audit logs would record proxy IPs instead of real client IPs. "
        "Set TRUSTED_PROXY_IPS=<proxy-ip1>,<proxy-ip2> in your environment."
    )

class RequestIPMiddleware(BaseHTTPMiddleware):
    """
    SEC-NEW-08 / SEC-MED-03: Capture originating IP address for audit logs.
    """
    async def dispatch(self, request: Request, call_next):
        from core.audit_utils import request_ip_var
        direct_ip = request.client.host if request.client else None

        vercel_ip = request.headers.get("x-vercel-forwarded-for")
        if vercel_ip:
            client_host = vercel_ip.split(",")[0].strip()
        elif direct_ip in TRUSTED_PROXY_IPS:
            forwarded_for = request.headers.get("x-forwarded-for")
            real_ip = request.headers.get("x-real-ip")
            if forwarded_for:
                ips = [ip.strip() for ip in forwarded_for.split(",")]
                client_host = ips[-1]
                for ip in reversed(ips):
                    client_host = ip
                    if ip not in TRUSTED_PROXY_IPS:
                        break
            elif real_ip:
                client_host = real_ip
            else:
                client_host = direct_ip
        else:
            client_host = direct_ip

        token = request_ip_var.set(client_host)
        try:
            response = await call_next(request)
            return response
        finally:
            request_ip_var.reset(token)


# ─── Request ID Middleware ───────────────────────────────────────────────────

class RequestIDMiddleware(BaseHTTPMiddleware):
    """
    P3-22: Ensure trace correlation by returning X-Request-ID
    """
    async def dispatch(self, request: Request, call_next):
        req_id = request.headers.get("X-Request-ID", str(uuid.uuid4()))
        response = await call_next(request)
        response.headers["X-Request-ID"] = req_id
        return response


# ─── Global Request Timeout Middleware ───────────────────────────────────────

class RequestTimeoutMiddleware(BaseHTTPMiddleware):
    """
    SW-05: Enforce a 60s hard timeout on every request.
    """
    async def dispatch(self, request: Request, call_next):
        try:
            return await asyncio.wait_for(call_next(request), timeout=60.0)
        except asyncio.TimeoutError:
            logger.error("Request %s timed out after 60s", request.url.path)
            return JSONResponse(
                status_code=504,
                content={"detail": "Request timed out after 60s. Please retry or contact support if the issue persists."},
            )


# ─── Gym Read-Only Access Middleware ─────────────────────────────────────────

_READ_ONLY_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
_READ_ONLY_EXEMPT_PREFIXES = ("/api/auth", "/api/superadmin", "/api/public", "/api/subscription")


class GymReadOnlyMiddleware(BaseHTTPMiddleware):
    """Block authenticated gym write requests with HTTP 423 when the gym is read-only."""

    async def dispatch(self, request: Request, call_next):
        if request.method not in _READ_ONLY_METHODS:
            return await call_next(request)

        path = request.url.path
        while "//" in path:
            path = path.replace("//", "/")
        for prefix in _READ_ONLY_EXEMPT_PREFIXES:
            if path == prefix or path.startswith(f"{prefix}/"):
                return await call_next(request)

        token = request.cookies.get("access_token")
        if not token:
            auth_header = request.headers.get("Authorization")
            if auth_header and auth_header.startswith("Bearer "):
                token = auth_header.split(" ", 1)[1].strip()
        if not token:
            return await call_next(request)

        from jose import JWTError
        from core.security import decode_access_token

        try:
            payload = decode_access_token(token)
        except JWTError:
            return await call_next(request)

        if not isinstance(payload, dict):
            return await call_next(request)
        if payload.get("ui_only") or payload.get("scope") == "superadmin":
            return await call_next(request)

        gym_id = payload.get("sub") or payload.get("gymId")
        if not gym_id:
            return await call_next(request)
        try:
            uuid.UUID(str(gym_id))
        except (ValueError, TypeError):
            return await call_next(request)

        import core.database as core_database
        from core.gym_access import get_cached_gym_access_state, get_gym_access_state

        access_state = get_cached_gym_access_state(gym_id)
        if access_state is None:
            async with core_database.AsyncSessionLocal() as db:
                access_state = await get_gym_access_state(db, gym_id)

        if access_state.get("readOnly"):
            return JSONResponse(
                status_code=423,
                content={
                    "detail": access_state.get("message") or "Account is in read-only mode.",
                    "code": "READ_ONLY",
                    "reason": access_state.get("reason"),
                },
            )

        return await call_next(request)
