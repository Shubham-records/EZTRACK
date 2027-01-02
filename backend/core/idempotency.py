"""Idempotency support for offline mobile write replay.

Uses a FastAPI APIRoute subclass (`IdempotentRoute`) rather than a global
BaseHTTPMiddleware so streaming endpoints and routes without `Idempotency-Key`
never have their request bodies buffered or touched.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Callable

from fastapi import Request, Response
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from jose import JWTError
from sqlalchemy import delete, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.exceptions import HTTPException as StarletteHTTPException

import core.database as core_database
from core.security import decode_access_token
from models import Gym, User
from models.idempotency import IdempotencyKey

logger = logging.getLogger(__name__)

IDEMPOTENT_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
IDEMPOTENCY_HEADER = "Idempotency-Key"
REPLAY_HEADER = "Idempotent-Replay"
MAX_KEY_LENGTH = 100
DEFAULT_RETENTION_DAYS = 7
IN_PROGRESS_STALE_SECONDS = 120

STATUS_IN_PROGRESS = "in_progress"
STATUS_COMPLETED = "completed"
STATUS_FAILED_UNKNOWN = "failed_unknown"

CACHEABLE_ERROR_STATUS_CODES = frozenset({400, 409, 422})


def _extract_auth_ids(request: Request) -> tuple[uuid.UUID, uuid.UUID | None] | None:
    """Return (gym_uuid, user_uuid_or_none) from a valid JWT, or None if unauthenticated."""
    token = request.cookies.get("access_token")
    if not token:
        auth_header = request.headers.get("Authorization")
        if auth_header and auth_header.startswith("Bearer "):
            token = auth_header[7:].strip()

    if not token:
        return None

    try:
        payload = decode_access_token(token)
    except JWTError:
        return None

    if payload.get("ui_only"):
        return None

    gym_id_raw = payload.get("sub") or payload.get("gymId")
    if not gym_id_raw:
        return None

    try:
        gym_uuid = uuid.UUID(str(gym_id_raw))
    except (ValueError, TypeError):
        return None

    user_uuid: uuid.UUID | None = None
    user_id_raw = payload.get("userId")
    if user_id_raw:
        try:
            user_uuid = uuid.UUID(str(user_id_raw))
        except (ValueError, TypeError):
            return None

    return gym_uuid, user_uuid


def _normalize_path(path: str) -> str:
    return path.rstrip("/") or "/"


def compute_request_hash(query: str, body_bytes: bytes) -> str:
    """Hash URL query string and request body together so query changes conflict."""
    hasher = hashlib.sha256()
    hasher.update(query.encode("utf-8"))
    hasher.update(b"\x00")
    hasher.update(body_bytes)
    return hasher.hexdigest()


def _is_cacheable_status(status_code: int) -> bool:
    """Only cache 2xx and deterministic 400/409/422 responses."""
    return (200 <= status_code < 300) or (status_code in CACHEABLE_ERROR_STATUS_CODES)


def _is_json_media_type(media_type: str | None) -> bool:
    if not media_type:
        return True
    normalized = media_type.split(";")[0].strip().lower()
    if not normalized:
        return True
    return normalized == "application/json" or normalized.endswith("+json")


def _build_replay_response(row: IdempotencyKey) -> Response:
    if row.statusCode == 204 or row.responseBody is None:
        return Response(
            status_code=row.statusCode,
            headers={REPLAY_HEADER: "true"},
        )
    return Response(
        content=row.responseBody,
        status_code=row.statusCode,
        media_type="application/json",
        headers={REPLAY_HEADER: "true"},
    )


async def _verify_active_caller(
    db: AsyncSession, gym_uuid: uuid.UUID, user_uuid: uuid.UUID | None
) -> JSONResponse | None:
    """Ensure the gym is not deleted and (if staff) the user is still active before replay."""
    gym_res = await db.execute(
        select(Gym.id).where(Gym.id == gym_uuid, Gym.isDeleted == False)
    )
    if gym_res.scalar_one_or_none() is None:
        return JSONResponse(
            status_code=401,
            content={"detail": "Could not validate credentials"},
            headers={"WWW-Authenticate": "Bearer"},
        )

    if user_uuid is not None:
        user_res = await db.execute(
            select(User.id).where(
                User.id == user_uuid,
                User.gymId == gym_uuid,
                User.isActive == True,
            )
        )
        if user_res.scalar_one_or_none() is None:
            return JSONResponse(
                status_code=401,
                content={"detail": "Could not validate credentials — account inactive or not found."},
                headers={"WWW-Authenticate": "Bearer"},
            )

    return None


async def _release_idempotency_claim(record_id: uuid.UUID, gym_uuid: uuid.UUID) -> None:
    """Release an in-progress claim when the response is non-cacheable (401/403/404/408/425/429/5xx or non-JSON)."""
    try:
        async with core_database.AsyncSessionLocal() as idem_db:
            await idem_db.execute(
                delete(IdempotencyKey).where(
                    IdempotencyKey.id == record_id,
                    IdempotencyKey.gymId == gym_uuid,
                    IdempotencyKey.status == STATUS_IN_PROGRESS,
                )
            )
            await idem_db.commit()
    except Exception as exc:
        logger.warning("Failed to release IdempotencyKey %s: %s", record_id, exc)


async def _mark_failed_unknown(record_id: uuid.UUID, gym_uuid: uuid.UUID) -> None:
    """Mark a claimed row failed_unknown so retries never re-execute blindly."""
    try:
        async with core_database.AsyncSessionLocal() as idem_db:
            await idem_db.execute(
                update(IdempotencyKey)
                .where(
                    IdempotencyKey.id == record_id,
                    IdempotencyKey.gymId == gym_uuid,
                )
                .values(status=STATUS_FAILED_UNKNOWN, statusCode=None, responseBody=None)
            )
            await idem_db.commit()
    except BaseException as exc:
        logger.warning("Failed to mark IdempotencyKey %s failed_unknown: %s", record_id, exc)


async def _finalize_idempotency_record(
    record_id: uuid.UUID,
    gym_uuid: uuid.UUID,
    status_code: int,
    response_body: str | None,
) -> None:
    """Persist the terminal cacheable status and JSON body for future replays."""
    try:
        async with core_database.AsyncSessionLocal() as idem_db:
            await idem_db.execute(
                update(IdempotencyKey)
                .where(
                    IdempotencyKey.id == record_id,
                    IdempotencyKey.gymId == gym_uuid,
                )
                .values(
                    status=STATUS_COMPLETED,
                    statusCode=status_code,
                    responseBody=response_body,
                )
            )
            await idem_db.commit()
    except Exception as exc:
        logger.warning("Failed to finalize IdempotencyKey %s: %s", record_id, exc)
        await _mark_failed_unknown(record_id, gym_uuid)


async def cleanup_expired_idempotency_keys(
    db: AsyncSession, retention_days: int = DEFAULT_RETENTION_DAYS
) -> int:
    """Delete IdempotencyKey rows older than `retention_days` days."""
    cutoff = datetime.now(timezone.utc) - timedelta(days=retention_days)
    result = await db.execute(
        delete(IdempotencyKey).where(IdempotencyKey.createdAt < cutoff)
    )
    return int(result.rowcount or 0)


class IdempotentRoute(APIRoute):
    """APIRoute subclass enforcing Idempotency-Key replay semantics per gym."""

    def get_route_handler(self) -> Callable:
        original_route_handler = super().get_route_handler()

        async def custom_route_handler(request: Request) -> Response:
            if request.method not in IDEMPOTENT_METHODS:
                return await original_route_handler(request)

            raw_key = request.headers.get(IDEMPOTENCY_HEADER)
            if not raw_key or not raw_key.strip():
                return await original_route_handler(request)

            # Skip multipart/form-data and non-JSON requests before buffering body.
            content_type = request.headers.get("content-type", "").split(";")[0].strip().lower()
            if content_type:
                if content_type != "application/json" and not content_type.endswith("+json"):
                    return await original_route_handler(request)
            else:
                cl_raw = request.headers.get("content-length")
                if cl_raw:
                    try:
                        if int(cl_raw) > 0:
                            return await original_route_handler(request)
                    except ValueError:
                        return await original_route_handler(request)

            key = raw_key.strip()
            if len(key) > MAX_KEY_LENGTH:
                return JSONResponse(
                    status_code=422,
                    content={"detail": f"Idempotency-Key must be at most {MAX_KEY_LENGTH} characters"},
                )

            auth_ids = _extract_auth_ids(request)
            if auth_ids is None:
                return await original_route_handler(request)

            body_bytes = await request.body()
            if not content_type and body_bytes:
                return await original_route_handler(request)

            gym_uuid, user_uuid = auth_ids
            request_hash = compute_request_hash(request.url.query, body_bytes)
            method = request.method.upper()
            path = request.url.path

            record_id = uuid.uuid4()
            claimed = False
            existing_row: IdempotencyKey | None = None
            caller_error: JSONResponse | None = None

            now = datetime.now(timezone.utc)
            stale_cutoff = now - timedelta(seconds=IN_PROGRESS_STALE_SECONDS)

            # Two attempts handle the rare race where a released in-progress row
            # disappears between ON CONFLICT and our follow-up SELECT.
            for _ in range(2):
                async with core_database.AsyncSessionLocal() as idem_db:
                    try:
                        insert_stmt = (
                            pg_insert(IdempotencyKey)
                            .values(
                                id=record_id,
                                key=key,
                                gymId=gym_uuid,
                                userId=user_uuid,
                                method=method,
                                path=path,
                                requestHash=request_hash,
                                status=STATUS_IN_PROGRESS,
                                statusCode=None,
                                responseBody=None,
                                createdAt=now,
                            )
                            .on_conflict_do_update(
                                index_elements=["gymId", "key"],
                                set_={
                                    "id": record_id,
                                    "userId": user_uuid,
                                    "method": method,
                                    "path": path,
                                    "requestHash": request_hash,
                                    "status": STATUS_IN_PROGRESS,
                                    "statusCode": None,
                                    "responseBody": None,
                                    "createdAt": now,
                                },
                                where=(
                                    (IdempotencyKey.statusCode.is_(None))
                                    & (IdempotencyKey.status == STATUS_IN_PROGRESS)
                                    & (IdempotencyKey.createdAt < stale_cutoff)
                                ),
                            )
                            .returning(IdempotencyKey.id)
                        )
                        res = await idem_db.execute(insert_stmt)
                        inserted_id = res.scalar_one_or_none()
                        if inserted_id is not None:
                            await idem_db.commit()
                            claimed = True
                            break

                        await idem_db.rollback()
                        existing_res = await idem_db.execute(
                            select(IdempotencyKey).where(
                                IdempotencyKey.gymId == gym_uuid,
                                IdempotencyKey.key == key,
                            )
                        )
                        existing_row = existing_res.scalars().first()
                        if existing_row is not None:
                            caller_error = await _verify_active_caller(idem_db, gym_uuid, user_uuid)
                            break
                    except IntegrityError:
                        # FK violation (e.g. non-existent gymId or userId in JWT);
                        # let the normal route handler reject with 401/403.
                        await idem_db.rollback()
                        return await original_route_handler(request)

            if not claimed:
                if caller_error is not None:
                    return caller_error

                if existing_row is None:
                    return JSONResponse(
                        status_code=409,
                        content={"detail": "Request with this Idempotency-Key is already in progress"},
                    )

                if (
                    existing_row.userId != user_uuid
                    or existing_row.requestHash != request_hash
                    or existing_row.method != method
                    or _normalize_path(existing_row.path) != _normalize_path(path)
                ):
                    return JSONResponse(
                        status_code=422,
                        content={"detail": "Idempotency-Key reused with different request"},
                    )

                if existing_row.status == STATUS_FAILED_UNKNOWN:
                    return JSONResponse(
                        status_code=409,
                        content={
                            "detail": "Previous request with this Idempotency-Key failed after starting; retry with a new key"
                        },
                    )

                if existing_row.statusCode is None:
                    return JSONResponse(
                        status_code=409,
                        content={"detail": "Request with this Idempotency-Key is already in progress"},
                    )

                # A bill from the phone outbox can still need its WhatsApp message.
                if request.headers.get("x-ez-offline-bill") == "1":
                    from services.whatsapp.bills import add_offline_bill_for_replay

                    await add_offline_bill_for_replay(
                        request.headers, gym_uuid, path, existing_row.responseBody
                    )
                return _build_replay_response(existing_row)

            try:
                response = await original_route_handler(request)
            except StarletteHTTPException as exc:
                if _is_cacheable_status(exc.status_code):
                    try:
                        payload_json = json.dumps({"detail": exc.detail}, default=str)
                    except Exception:
                        payload_json = None
                    if payload_json is not None:
                        await _finalize_idempotency_record(
                            record_id, gym_uuid, exc.status_code, payload_json
                        )
                    else:
                        await _release_idempotency_claim(record_id, gym_uuid)
                else:
                    await _release_idempotency_claim(record_id, gym_uuid)
                raise
            except RequestValidationError as exc:
                try:
                    payload_json = json.dumps(
                        {"detail": jsonable_encoder(exc.errors())}, default=str
                    )
                except Exception:
                    payload_json = None
                if payload_json is not None:
                    await _finalize_idempotency_record(
                        record_id, gym_uuid, 422, payload_json
                    )
                else:
                    await _release_idempotency_claim(record_id, gym_uuid)
                raise
            except BaseException:
                # Never delete a claimed row on unexpected exception or client disconnect:
                # the handler may have already committed its business write.
                try:
                    await asyncio.shield(_mark_failed_unknown(record_id, gym_uuid))
                except BaseException:
                    pass
                raise

            status_code = response.status_code
            if not _is_cacheable_status(status_code):
                await _release_idempotency_claim(record_id, gym_uuid)
                return response

            if status_code == 204:
                await _finalize_idempotency_record(record_id, gym_uuid, status_code, None)
                return response

            response_media_type = getattr(response, "media_type", None) or response.headers.get(
                "content-type"
            )
            if not hasattr(response, "body") or not _is_json_media_type(response_media_type):
                await _release_idempotency_claim(record_id, gym_uuid)
                return response

            try:
                raw_body = response.body
                if not raw_body:
                    await _release_idempotency_claim(record_id, gym_uuid)
                    return response
                if isinstance(raw_body, (bytes, bytearray, memoryview)):
                    body_text = bytes(raw_body).decode("utf-8")
                elif isinstance(raw_body, str):
                    body_text = raw_body
                else:
                    await _release_idempotency_claim(record_id, gym_uuid)
                    return response
                json.loads(body_text)
            except (UnicodeDecodeError, ValueError, TypeError) as exc:
                logger.warning(
                    "Skipping idempotency cache for non-UTF8/non-JSON response on %s %s: %s",
                    method,
                    path,
                    exc,
                )
                await _release_idempotency_claim(record_id, gym_uuid)
                return response

            await _finalize_idempotency_record(record_id, gym_uuid, status_code, body_text)
            return response

        return custom_route_handler
