"""Public Fast2SMS WhatsApp webhook endpoint."""

import hmac
import json
import logging
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core.database import get_async_db
from core.rate_limit import rate_limit
from models import WhatsAppConnection
from services.whatsapp.service import apply_webhook_event

router = APIRouter()
logger = logging.getLogger(__name__)

MAX_WEBHOOK_BODY_BYTES = 64 * 1024


@router.post("/fast2sms/{connection_id}")
@rate_limit("600/minute")
async def fast2sms_webhook(
    connection_id: str,
    request: Request,
    db: AsyncSession = Depends(get_async_db),
):
    """Verify per-connection secret and update message delivery status."""
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            if int(content_length) > MAX_WEBHOOK_BODY_BYTES:
                return JSONResponse(
                    status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                    content={"detail": "Webhook body too large."},
                )
        except ValueError:
            pass

    try:
        conn_uuid = UUID(str(connection_id))
    except (ValueError, TypeError):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")

    conn = (
        await db.execute(
            select(WhatsAppConnection).where(WhatsAppConnection.id == conn_uuid)
        )
    ).scalars().first()
    if conn is None or not conn.webhookSecret:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")

    supplied_secret = request.headers.get("X-Eztrack-Webhook-Secret") or ""
    if not hmac.compare_digest(
        supplied_secret.encode("utf-8"),
        conn.webhookSecret.encode("utf-8"),
    ):
        logger.warning(
            "WhatsApp webhook refused (connection=%s): the secret header is %s.",
            conn.id, "wrong" if supplied_secret else "missing",
        )
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")

    raw_body = await request.body()
    if len(raw_body) > MAX_WEBHOOK_BODY_BYTES:
        return JSONResponse(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            content={"detail": "Webhook body too large."},
        )

    try:
        payload = json.loads(raw_body.decode("utf-8")) if raw_body else {}
    except (UnicodeDecodeError, json.JSONDecodeError):
        logger.warning("WhatsApp webhook (connection=%s): the body is not JSON.", conn.id)
        return {"ok": True}

    if not isinstance(payload, dict):
        return {"ok": True}

    changed = await apply_webhook_event(db, conn.id, payload)
    # Log no phone number, text or secret. The field names show a changed data format.
    logger.warning(
        "WhatsApp webhook (connection=%s): type=%r status=%r changed=%s fields=%s",
        conn.id,
        str(payload.get("webhook_type"))[:40],
        str(payload.get("status"))[:40],
        changed,
        sorted(str(key)[:40] for key in payload)[:30],
    )
    return {"ok": True}
