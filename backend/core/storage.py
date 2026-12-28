"""
core/storage.py — Object Storage Abstraction
=============================================
Supports Supabase Storage (now) and Cloudflare R2 / AWS S3 (later).
Switching backends = only .env changes. Zero router code changes required.

All images are stored in a PRIVATE bucket.
Access is via short-lived signed URLs (configurable expiry, default 1 hour).

Setup
-----
Install:
    pip install boto3

.env (Supabase — current):
    STORAGE_BACKEND=supabase
    STORAGE_ENDPOINT_URL=https://<project-ref>.supabase.co/storage/v1/s3
    STORAGE_ACCESS_KEY=<supabase-s3-access-key>
    STORAGE_SECRET_KEY=<supabase-s3-secret-key>
    STORAGE_BUCKET=eztrack
    STORAGE_REGION=ap-south-1
    STORAGE_SIGNED_URL_EXPIRY=3600

    How to get Supabase S3 credentials:
    Dashboard → Project Settings → Storage → S3 Connection

.env (Cloudflare R2 — future swap):
    STORAGE_BACKEND=r2
    STORAGE_ENDPOINT_URL=https://<account-id>.r2.cloudflarestorage.com
    STORAGE_ACCESS_KEY=<r2-access-key-id>
    STORAGE_SECRET_KEY=<r2-secret-access-key>
    STORAGE_BUCKET=eztrack
    STORAGE_REGION=auto
    STORAGE_SIGNED_URL_EXPIRY=3600

.env (AWS S3 — alternative):
    STORAGE_BACKEND=s3
    STORAGE_ENDPOINT_URL=https://s3.ap-south-1.amazonaws.com
    STORAGE_ACCESS_KEY=<aws-access-key-id>
    STORAGE_SECRET_KEY=<aws-secret-access-key>
    STORAGE_BUCKET=eztrack-prod
    STORAGE_REGION=ap-south-1
    STORAGE_SIGNED_URL_EXPIRY=3600

Folder structure in bucket:
    members/<uuid>       — member profile photos
    proteins/<uuid>      — protein product images
    logos/<uuid>         — branch / gym logos
    receipts/<uuid>      — expense receipt images
    contacts/<uuid>      — external contact photos (optional)
"""

import os
import uuid
import logging
from typing import Optional

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from dotenv import load_dotenv
from fastapi import HTTPException

logger = logging.getLogger(__name__)

# Ensure .env / ../.env values are loaded into os.environ for local dev
for _env_candidate in (".env", "EZTRACK.env", "../.env"):
    if os.path.exists(_env_candidate):
        load_dotenv(_env_candidate, override=False)

# ─── Configuration ────────────────────────────────────────────────────────────

STORAGE_BACKEND      = os.getenv("STORAGE_BACKEND", "supabase")
STORAGE_ENDPOINT_URL = os.getenv("STORAGE_ENDPOINT_URL")
STORAGE_ACCESS_KEY   = os.getenv("STORAGE_ACCESS_KEY")
STORAGE_SECRET_KEY   = os.getenv("STORAGE_SECRET_KEY")
STORAGE_BUCKET       = os.getenv("STORAGE_BUCKET", "eztrack")
STORAGE_REGION       = os.getenv("STORAGE_REGION", "ap-south-1")
STORAGE_SIGNED_URL_EXPIRY = int(os.getenv("STORAGE_SIGNED_URL_EXPIRY", "3600"))  # seconds

# BN-7: Cache signed URLs for half their validity window — avoids an outbound HTTPS call
# on every image-serving request. Keyed by storage_key.
# TTL = expiry / 2 so URLs are always refreshed well before they expire.
from core.cache import LRUTTLCache
_url_cache: LRUTTLCache = LRUTTLCache(maxsize=20000, ttl=STORAGE_SIGNED_URL_EXPIRY // 2)  # MED-B-02: increased from 2000

# Allowed image MIME types
ALLOWED_IMAGE_TYPES = {"image/jpeg", "image/png", "image/webp"}
MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024  # 5 MB hard cap

# SEC-10: Magic byte signatures for each allowed image type
# These are the actual byte patterns at the start of valid image files.
# MIME headers are client-controlled and easily spoofed — these are not.
_MAGIC_SIGNATURES: dict[str, list[bytes]] = {
    "image/jpeg": [b"\xff\xd8\xff"],
    "image/png":  [b"\x89PNG\r\n\x1a\n"],
    "image/webp": [b"RIFF"],   # RIFF....WEBP (checked more thoroughly below)
}


def _validate_magic_bytes(data: bytes, mime_type: str) -> None:
    """
    SEC-10: Verify the file's actual magic bytes match the declared MIME type.
    Raises HTTPException 400 if they don't match.
    """
    signatures = _MAGIC_SIGNATURES.get(mime_type, [])
    if not any(data.startswith(sig) for sig in signatures):
        raise HTTPException(
            status_code=400,
            detail="File content does not match declared type. Upload a real JPEG, PNG, or WebP image.",
        )
    # Extra check for WebP: RIFF header must be followed by WEBP at offset 8
    if mime_type == "image/webp" and len(data) >= 12:
        if data[8:12] != b"WEBP":
            raise HTTPException(
                status_code=400,
                detail="File content does not match declared type (invalid WebP).",
            )


def _reencode_image(data: bytes, mime_type: str) -> tuple[bytes, str]:
    """
    SEC-10: Re-encode the image through Pillow to strip any embedded payloads,
    metadata (EXIF GPS data), or decompression bombs.
    Returns (clean_bytes, safe_mime_type).
    Falls back to original bytes if Pillow is not installed.
    """
    try:
        from PIL import Image, UnidentifiedImageError
        import io

        # Pillow has built-in decompression bomb protection (Image.MAX_IMAGE_PIXELS)
        # Additional dimension limit
        Image.MAX_IMAGE_PIXELS = 4000 * 4000  # 16 MP max

        with Image.open(io.BytesIO(data)) as img:
            # Convert RGBA to RGB for JPEG compatibility
            if img.mode in ("RGBA", "P") and mime_type == "image/jpeg":
                img = img.convert("RGB")

            output = io.BytesIO()
            fmt = {"image/jpeg": "JPEG", "image/png": "PNG", "image/webp": "WEBP"}.get(mime_type, "JPEG")
            img.save(output, format=fmt, optimize=True)
            return output.getvalue(), mime_type

    except ImportError:
        logger.warning("SEC-10: Pillow not installed — skipping image re-encoding. Run: pip install Pillow")
        return data, mime_type
    except Exception as exc:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid or corrupt image file: {type(exc).__name__}",
        )



# ─── S3 Client (shared across all backends) ───────────────────────────────────

_s3_client_instance = None

def _get_client():
    """
    P2-3: Globally caches the boto3 S3 client.
    Supabase Storage, Cloudflare R2, and AWS S3 all speak S3-compatible API.
    Caching this eliminates the massive N+1 connection creation latency when
    generating signed URLs for large tables (like the members list).
    """
    global _s3_client_instance
    if _s3_client_instance is not None:
        return _s3_client_instance

    if not STORAGE_ENDPOINT_URL:
        raise RuntimeError(
            "STORAGE_ENDPOINT_URL is not set. "
            "Configure object storage in your .env file."
        )
    
    _s3_client_instance = boto3.client(
        "s3",
        endpoint_url=STORAGE_ENDPOINT_URL,
        aws_access_key_id=STORAGE_ACCESS_KEY,
        aws_secret_access_key=STORAGE_SECRET_KEY,
        region_name=STORAGE_REGION,
        config=Config(signature_version="s3v4"),
    )
    return _s3_client_instance


# ─── Public API ───────────────────────────────────────────────────────────────

async def upload_image(
    data: bytes,
    folder: str,
    mime_type: str,
    filename_override: Optional[str] = None,
) -> str:
    """
    Upload image bytes to object storage.

    Issue-20: Changed to async. Pillow re-encode (CPU-bound) and boto3 put_object
    (blocking I/O) are both offloaded to a thread so the event loop is not blocked.

    Args:
        data:              Raw image bytes.
        folder:            Destination folder in bucket (e.g. 'members', 'logos').
        mime_type:         MIME type string (e.g. 'image/jpeg').
        filename_override: Optional custom filename. Defaults to a UUID.

    Returns:
        Storage key (e.g. 'members/abc-123').  NOT a URL.
        Use get_signed_url(key) to generate an access URL.

    Raises:
        HTTPException 400 — unsupported MIME type or file too large.
        HTTPException 500 — upload failed.
    """
    if mime_type not in ALLOWED_IMAGE_TYPES:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported file type '{mime_type}'. Allowed: jpeg, png, webp.",
        )
    if len(data) > MAX_IMAGE_SIZE_BYTES:
        raise HTTPException(
            status_code=400,
            detail=f"File too large ({len(data) // 1024} KB). Maximum allowed: 5 MB.",
        )

    # SEC-10: Validate actual file bytes (not just client-supplied MIME header)
    _validate_magic_bytes(data, mime_type)

    import asyncio

    # SEC-10: Re-encode through Pillow (CPU-bound) — run off the event loop.
    data, mime_type = await asyncio.to_thread(_reencode_image, data, mime_type)

    # Post-re-encode size check (re-encoding can increase size for some PNGs)
    if len(data) > MAX_IMAGE_SIZE_BYTES:
        raise HTTPException(
            status_code=400,
            detail="Image is too large after processing. Please compress before uploading.",
        )

    filename = filename_override or str(uuid.uuid4())
    key = f"{folder}/{filename}"

    def _put():
        _get_client().put_object(
            Bucket=STORAGE_BUCKET,
            Key=key,
            Body=data,
            ContentType=mime_type,
        )

    try:
        # boto3 put_object is blocking I/O — run off the event loop.
        await asyncio.to_thread(_put)
        logger.info("Uploaded %s bytes to %s/%s", len(data), STORAGE_BUCKET, key)
        return key
    except (BotoCoreError, ClientError, RuntimeError) as e:
        logger.error("Storage upload failed: %s", e)
        raise HTTPException(status_code=500, detail="Image storage is not available. Please try again.")


def get_signed_url(storage_key: str, expiry_seconds: int = STORAGE_SIGNED_URL_EXPIRY) -> str:
    """Generate a short-lived pre-signed URL for a private object.

    BN-7: Result is cached in _url_cache (TTL = expiry / 2) so repeated calls
    within a request burst do not hit the storage API multiple times.
    """
    cached = _url_cache.get(storage_key)
    if cached:
        return cached["url"]

    try:
        url = _get_client().generate_presigned_url(
            "get_object",
            Params={"Bucket": STORAGE_BUCKET, "Key": storage_key},
            ExpiresIn=expiry_seconds,
        )
        _url_cache.set(storage_key, {"url": url})
        return url
    except ClientError as e:
        error_code = e.response.get("Error", {}).get("Code", "")
        if error_code == "NoSuchKey":
            raise HTTPException(status_code=404, detail="Image not found in storage.")
        logger.error("Signed URL generation failed: %s", e)
        raise HTTPException(status_code=500, detail="Could not generate image URL.")


def delete_image(storage_key: str) -> None:
    """
    Delete an object from storage by its key.
    Silently succeeds if the object does not exist (idempotent).

    Args:
        storage_key: The key returned by upload_image.
    """
    if not storage_key:
        return
    _url_cache.pop(storage_key, None)  # BN-7: evict stale signed URL on delete
    try:
        _get_client().delete_object(Bucket=STORAGE_BUCKET, Key=storage_key)
        logger.info("Deleted %s from %s", storage_key, STORAGE_BUCKET)
    except ClientError as e:
        # Log but don't raise — a missing file during delete is not fatal
        logger.warning("Storage delete warning for key %s: %s", storage_key, e)


async def download_image(storage_key: str) -> tuple[bytes, str]:
    """Download image bytes from storage. Returns (bytes, content_type).

    LOW-SEC-12: Used by image endpoints to proxy-stream bytes instead of
    issuing a 302 to a signed URL (which leaks the URL into browser history).
    """
    import asyncio

    def _get():
        obj = _get_client().get_object(Bucket=STORAGE_BUCKET, Key=storage_key)
        body = obj["Body"].read()
        content_type = obj.get("ContentType", "image/jpeg")
        return body, content_type

    try:
        return await asyncio.to_thread(_get)
    except ClientError as e:
        error_code = e.response.get("Error", {}).get("Code", "")
        if error_code in ("NoSuchKey", "404"):
            raise HTTPException(status_code=404, detail="Image not found in storage.")
        logger.error("Storage download failed: %s", e)
        raise HTTPException(status_code=500, detail="Image download failed.")


def get_signed_url_or_none(storage_key: Optional[str]) -> Optional[str]:
    """Convenience wrapper — returns None if storage_key is empty/None."""
    if not storage_key:
        return None
    try:
        return get_signed_url(storage_key)
    except HTTPException:
        return None


async def async_get_signed_url(storage_key: str, expiry_seconds: int = STORAGE_SIGNED_URL_EXPIRY) -> str:
    """
    SCALE-8: Async version — wraps blocking boto3 HMAC signing in a thread executor.
    Use this from async route handlers to avoid blocking the event loop.
    Cache-hits short-circuit without hitting the executor.
    """
    cached = _url_cache.get(storage_key)
    if cached:
        return cached["url"]

    import asyncio
    loop = asyncio.get_event_loop()

    def _generate():
        client = _get_client()
        url = client.generate_presigned_url(
            "get_object",
            Params={"Bucket": STORAGE_BUCKET, "Key": storage_key},
            ExpiresIn=expiry_seconds,
        )
        _url_cache.set(storage_key, {"url": url})
        return url

    try:
        return await loop.run_in_executor(None, _generate)
    except ClientError as e:
        error_code = e.response.get("Error", {}).get("Code", "")
        if error_code == "NoSuchKey":
            raise HTTPException(status_code=404, detail="Image not found in storage.")
        logger.error("Async signed URL generation failed: %s", e)
        raise HTTPException(status_code=500, detail="Could not generate image URL.")


async def async_get_signed_url_or_none(storage_key: Optional[str]) -> Optional[str]:
    """Async convenience wrapper for list endpoints. Returns None if key is absent."""
    if not storage_key:
        return None
    try:
        return await async_get_signed_url(storage_key)
    except HTTPException:
        return None


# ─── Folder Constants (import these in routers) ───────────────────────────────

class StorageFolder:
    MEMBERS      = "members"
    PROTEINS     = "proteins"
    LOGOS        = "logos"
    RECEIPTS     = "receipts"
    CONTACTS     = "contacts"
    STAFF_PHOTOS = "staff_photos"
    STAFF_DOCS   = "staff_docs"


# ─── Document / PDF Support ───────────────────────────────────────────────────

ALLOWED_DOCUMENT_TYPES = {"application/pdf", "image/jpeg", "image/png", "image/webp"}
MAX_DOCUMENT_SIZE_BYTES = 10 * 1024 * 1024  # 10 MB limit for PDFs/Documents

async def upload_document(
    data: bytes,
    folder: str,
    mime_type: str,
    filename_override: Optional[str] = None,
) -> str:
    """
    Upload document bytes (PDF or Image) to object storage.
    Verifies MIME types and checks magic bytes signature for security.
    """
    if mime_type not in ALLOWED_DOCUMENT_TYPES:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported document type '{mime_type}'. Allowed: pdf, jpeg, png, webp.",
        )
    if len(data) > MAX_DOCUMENT_SIZE_BYTES:
        raise HTTPException(
            status_code=400,
            detail=f"File too large ({len(data) // (1024 * 1024)} MB). Maximum allowed: 10 MB.",
        )

    import asyncio

    # Magic byte verification
    if mime_type == "application/pdf":
        if not data.startswith(b"%PDF"):
            raise HTTPException(
                status_code=400,
                detail="File content does not match declared type. Upload a real PDF document.",
            )
    else:
        # Re-encode image through Pillow to strip payload/metadata (run in thread pool)
        _validate_magic_bytes(data, mime_type)
        data, mime_type = await asyncio.to_thread(_reencode_image, data, mime_type)

    filename = filename_override or str(uuid.uuid4())
    key = f"{folder}/{filename}"

    def _put():
        _get_client().put_object(
            Bucket=STORAGE_BUCKET,
            Key=key,
            Body=data,
            ContentType=mime_type,
        )

    try:
        await asyncio.to_thread(_put)
        logger.info("Uploaded document %s bytes to %s/%s", len(data), STORAGE_BUCKET, key)
        return key
    except ClientError as e:
        logger.error("Storage document upload failed: %s", e)
        raise HTTPException(status_code=500, detail="Document upload failed. Please try again.")

