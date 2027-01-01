"""Public Fast2SMS WhatsApp webhook endpoint."""

import hmac
import json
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
        return {"ok": True}

    if not isinstance(payload, dict):
        return {"ok": True}

    await apply_webhook_event(db, conn.id, payload)
    return {"ok": True}
