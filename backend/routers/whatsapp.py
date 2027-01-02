"""Gym routes for WhatsApp provider connection, templates, test send, and messages."""

from typing import Any, Optional
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Query, Request, UploadFile, status
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import func
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from starlette.formparsers import MultiPartException, MultiPartParser

from core.audit_utils import log_audit
from core.database import get_async_db
from core.gym_settings_defaults import effective_setting
from core.dependencies import (
    get_caller_role,
    get_current_gym,
    require_owner,
    require_owner_or_manager,
)
from core.rate_limit import rate_limit
from core.secret_crypto import SecretDecryptionError
from models import (
    Gym,
    GymSettings,
    Invoice,
    Member,
    WhatsAppApiTemplate,
    WhatsAppConnection,
    WhatsAppMessage,
    WhatsAppRate,
    WhatsAppStandardTemplate,
)
from services.whatsapp.bills import (
    MAX_IMAGE_BYTES,
    auto_status,
    bill_status,
    detect_image_type,
    get_gym_invoice,
    queue_bill_message,
    uploaded_image,
)
from services.whatsapp.provider import ProviderError
from services.whatsapp.service import (
    check_provider_account,
    connect_gym_whatsapp,
    disconnect_gym_whatsapp,
    friendly_provider_error,
    get_newest_published_templates,
    mask_phone,
    queue_test_message,
    refresh_connection_status,
    refresh_connection_templates,
    submit_templates_for_connection,
)
from services.whatsapp.template_rules import render_preview

router = APIRouter()


class CheckConnectionRequest(BaseModel):
    apiKey: str = Field(..., min_length=1, max_length=512)

    @field_validator("apiKey")
    @classmethod
    def _check_api_key(cls, value: str) -> str:
        # The key goes into an HTTP header. Other characters break the request.
        value = value.strip()
        if not value or not all("!" <= ch <= "~" for ch in value):
            raise ValueError("API key has a space or a character that is not allowed.")
        return value


class ConnectWhatsAppRequest(CheckConnectionRequest):
    phoneNumberId: str = Field(..., min_length=1, max_length=128)


class TestMessageRequest(BaseModel):
    standardTemplateId: str = Field(..., min_length=1, max_length=64)
    phone: str = Field(..., min_length=1, max_length=32)


def _parse_uuid(raw_id: str, label: str = "Record") -> UUID:
    try:
        return UUID(str(raw_id))
    except (ValueError, TypeError):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"{label} not found.",
        )


async def _get_rates_for_provider(db: AsyncSession, provider: str) -> list[dict[str, Any]]:
    rows = (
        await db.execute(
            select(WhatsAppRate)
            .where(WhatsAppRate.provider == provider)
            .order_by(WhatsAppRate.category.asc())
        )
    ).scalars().all()
    return [
        {
            "provider": r.provider,
            "category": r.category,
            "unit": r.unit,
            "cost": float(r.cost),
        }
        for r in rows
    ]


async def _serialize_connection(db: AsyncSession, conn: Optional[WhatsAppConnection]) -> dict[str, Any]:
    provider = conn.provider if conn else "FAST2SMS"
    rates = await _get_rates_for_provider(db, provider)
    if conn is None:
        return {
            "connected": False,
            "dailyLimit": 200,
            "rates": rates,
        }
    return {
        "connected": True,
        "id": str(conn.id),
        "provider": conn.provider,
        "apiKeyLast4": conn.apiKeyLast4,
        "phoneNumberId": conn.phoneNumberId,
        "wabaId": conn.wabaId,
        "displayNumber": conn.displayNumber,
        "displayName": conn.displayName,
        "qualityRating": conn.qualityRating,
        "messagingLimit": conn.messagingLimit,
        "status": conn.status,
        "lastError": conn.lastError,
        "lastCheckedAt": conn.lastCheckedAt.isoformat() if conn.lastCheckedAt else None,
        "balance": float(conn.balance) if conn.balance is not None else None,
        "webhookConnected": bool(conn.webhookId),
        "dailyLimit": conn.dailyLimit,
        "paidBy": conn.paidBy,
        "rates": rates,
    }


async def _get_gym_connection(db: AsyncSession, gym_id: UUID) -> Optional[WhatsAppConnection]:
    return (
        await db.execute(
            select(WhatsAppConnection).where(WhatsAppConnection.gymId == gym_id)
        )
    ).scalars().first()


async def _build_gym_templates_view(
    db: AsyncSession,
    conn: Optional[WhatsAppConnection],
) -> list[dict[str, Any]]:
    newest_list = await get_newest_published_templates(db)
    provider = conn.provider if conn else "FAST2SMS"
    rates = await _get_rates_for_provider(db, provider)
    cost_by_cat = {r["category"]: r["cost"] for r in rates}

    api_by_std: dict[UUID, WhatsAppApiTemplate] = {}
    approved_version_by_use: dict[str, int] = {}

    if conn is not None:
        api_rows = (
            await db.execute(
                select(WhatsAppApiTemplate, WhatsAppStandardTemplate)
                .join(
                    WhatsAppStandardTemplate,
                    WhatsAppStandardTemplate.id == WhatsAppApiTemplate.standardTemplateId,
                )
                .where(
                    WhatsAppApiTemplate.connectionId == conn.id,
                    WhatsAppStandardTemplate.isPublished == True,
                )
            )
        ).all()
        for api_tpl, std_tpl in api_rows:
            api_by_std[std_tpl.id] = api_tpl
            if api_tpl.status == "APPROVED":
                prev_v = approved_version_by_use.get(std_tpl.use)
                if prev_v is None or std_tpl.version > prev_v:
                    approved_version_by_use[std_tpl.use] = std_tpl.version

    items: list[dict[str, Any]] = []
    for std in newest_list:
        api_tpl = api_by_std.get(std.id)
        tpl_status = api_tpl.status if api_tpl else "NOT_SENT"
        eff_cat = (api_tpl.category if api_tpl and api_tpl.category else std.category)
        approved_ver = approved_version_by_use.get(std.use)
        new_version_available = bool(
            approved_ver is not None and approved_ver < std.version and tpl_status != "APPROVED"
        )
        items.append(
            {
                "id": str(std.id),
                "use": std.use,
                "version": std.version,
                "name": std.name,
                "language": std.language,
                "category": eff_cat,
                "headerType": std.headerType,
                "body": std.body,
                "preview": render_preview(std.body, std.samples or {}),
                "cost": cost_by_cat.get(eff_cat),
                "status": tpl_status,
                "rejectReason": api_tpl.rejectReason if api_tpl else None,
                "newVersionAvailable": new_version_available,
                "approvedVersion": approved_ver,
            }
        )
    return items


@router.get("/connection")
@router.get("/connection/", include_in_schema=False)
@rate_limit("30/minute")
async def get_connection(
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """Return the gym's WhatsApp connection summary and provider rates."""
    conn = await _get_gym_connection(db, current_gym.id)
    return await _serialize_connection(db, conn)


@router.post("/connection/check")
@router.post("/connection/check/", include_in_schema=False)
@rate_limit("10/minute")
async def check_connection(
    request: Request,
    body: CheckConnectionRequest,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner),
):
    """Check a Fast2SMS API key and return balance and available numbers."""
    await db.commit()  # Do not hold a database connection during provider calls.
    return await check_provider_account(body.apiKey)


@router.put("/connection")
@router.put("/connection/", include_in_schema=False)
@rate_limit("10/minute")
async def put_connection(
    request: Request,
    body: ConnectWhatsAppRequest,
    background_tasks: BackgroundTasks,
    current_gym: Gym = Depends(get_current_gym),
    caller: tuple[str, str, str | None] = Depends(get_caller_role),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner),
):
    """Save a gym's WhatsApp connection after checking the key on the server."""
    conn = await connect_gym_whatsapp(
        db=db,
        gym_id=current_gym.id,
        api_key=body.apiKey,
        phone_number_id=body.phoneNumberId,
    )
    _role, username, _uid = caller
    log_audit(
        db,
        str(current_gym.id),
        "WhatsAppConnection",
        str(conn.id),
        "UPDATE",
        {"provider": conn.provider, "phoneNumberId": conn.phoneNumberId, "status": conn.status},
        username,
        background_tasks=background_tasks,
    )
    return await _serialize_connection(db, conn)


@router.post("/connection/refresh")
@router.post("/connection/refresh/", include_in_schema=False)
@rate_limit("10/minute")
async def refresh_connection(
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """Refresh balance and number status from the provider."""
    conn = await _get_gym_connection(db, current_gym.id)
    if conn is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No WhatsApp connection found.",
        )
    conn = await refresh_connection_status(db, conn)
    return await _serialize_connection(db, conn)


@router.delete("/connection")
@router.delete("/connection/", include_in_schema=False)
@rate_limit("10/minute")
async def delete_connection(
    request: Request,
    background_tasks: BackgroundTasks,
    current_gym: Gym = Depends(get_current_gym),
    caller: tuple[str, str, str | None] = Depends(get_caller_role),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner),
):
    """Disconnect the gym's WhatsApp account while keeping message history."""
    await disconnect_gym_whatsapp(db, current_gym.id)
    _role, username, _uid = caller
    log_audit(
        db,
        str(current_gym.id),
        "WhatsAppConnection",
        str(current_gym.id),
        "DELETE",
        {"disconnected": True},
        username,
        background_tasks=background_tasks,
    )
    return {"ok": True}


@router.get("/templates")
@router.get("/templates/", include_in_schema=False)
@rate_limit("30/minute")
async def list_gym_templates(
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """List the newest published template for each use with gym verification status."""
    conn = await _get_gym_connection(db, current_gym.id)
    return await _build_gym_templates_view(db, conn)


@router.post("/templates/submit")
@router.post("/templates/submit/", include_in_schema=False)
@rate_limit("10/minute")
async def submit_gym_templates(
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner),
):
    """Submit all unsent, rejected, or missing published templates for verification."""
    conn = await _get_gym_connection(db, current_gym.id)
    if conn is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Connect your WhatsApp account first.",
        )
    results = await submit_templates_for_connection(db, conn)
    return {"results": results}


@router.post("/templates/refresh")
@router.post("/templates/refresh/", include_in_schema=False)
@rate_limit("10/minute")
async def refresh_gym_templates(
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """Refresh template verification statuses from the provider."""
    conn = await _get_gym_connection(db, current_gym.id)
    if conn is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No WhatsApp connection found.",
        )
    try:
        updated = await refresh_connection_templates(db, conn)
    except SecretDecryptionError as err:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Saved API key cannot be read. Enter your API key again.",
        ) from err
    except ProviderError as err:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=friendly_provider_error(err),
        ) from err

    return {
        "updated": updated,
        "templates": await _build_gym_templates_view(db, conn),
    }


@router.post("/test")
@router.post("/test/", include_in_schema=False)
@rate_limit("10/minute")
async def send_test_message(
    request: Request,
    body: TestMessageRequest,
    current_gym: Gym = Depends(get_current_gym),
    caller: tuple[str, str, str | None] = Depends(get_caller_role),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """Queue one test message for an approved template."""
    conn = await _get_gym_connection(db, current_gym.id)
    if conn is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Connect your WhatsApp account first.",
        )
    std_id = _parse_uuid(body.standardTemplateId, "Template")
    _role, username, _uid = caller
    msg = await queue_test_message(
        db=db,
        conn=conn,
        gym=current_gym,
        standard_template_id=std_id,
        phone_raw=body.phone,
        created_by=username,
    )
    return {
        "id": str(msg.id),
        "messageId": str(msg.id),
        "status": msg.status,
    }


async def _message_templates(
    db: AsyncSession, msgs: list[WhatsAppMessage]
) -> dict[UUID, tuple[str, str]]:
    """Map apiTemplateId to (use, name). Retired uses are included for old messages."""
    ids = {m.apiTemplateId for m in msgs if m.apiTemplateId is not None}
    if not ids:
        return {}
    rows = (
        await db.execute(
            select(
                WhatsAppApiTemplate.id,
                WhatsAppStandardTemplate.use,
                WhatsAppStandardTemplate.name,
            )
            .join(
                WhatsAppStandardTemplate,
                WhatsAppStandardTemplate.id == WhatsAppApiTemplate.standardTemplateId,
            )
            .where(WhatsAppApiTemplate.id.in_(ids))
        )
    ).all()
    return {row.id: (row.use, row.name) for row in rows}


def _serialize_message(
    msg: WhatsAppMessage,
    templates: dict[UUID, tuple[str, str]],
    bills: dict[UUID, tuple[Optional[str], Optional[str]]],
    mask: bool = True,
) -> dict[str, Any]:
    use, name = templates.get(msg.apiTemplateId, (None, None))
    number, customer = bills.get(msg.id, (None, None))
    return {
        "id": str(msg.id),
        "kind": msg.kind,
        "invoiceNumber": number,
        "customerName": customer,
        "reason": msg.errorMessage,
        "templateUse": use,
        "templateName": name,
        "phone": mask_phone(msg.phone) if mask else msg.phone,
        "status": msg.status,
        "errorCode": msg.errorCode,
        "errorMessage": msg.errorMessage,
        "attempts": msg.attempts,
        "costEstimate": float(msg.costEstimate) if msg.costEstimate is not None else None,
        "costActual": float(msg.costActual) if msg.costActual is not None else None,
        "createdBy": msg.createdBy,
        "createdAt": msg.createdAt.isoformat() if msg.createdAt else None,
        "sentAt": msg.sentAt.isoformat() if msg.sentAt else None,
        "deliveredAt": msg.deliveredAt.isoformat() if msg.deliveredAt else None,
        "readAt": msg.readAt.isoformat() if msg.readAt else None,
        "failedAt": msg.failedAt.isoformat() if msg.failedAt else None,
    }


async def _message_bills(
    db: AsyncSession, gym_id: UUID, messages: list[WhatsAppMessage]
) -> dict[UUID, tuple[Optional[str], Optional[str]]]:
    """Message ID -> (bill number, customer name). Three queries for any number of messages."""
    invoice_ids = {m.invoiceId for m in messages if m.invoiceId}
    member_ids = {m.memberId for m in messages if m.memberId}
    invoices, members, prefix = {}, {}, ""
    if invoice_ids:
        rows = await db.execute(
            select(Invoice.id, Invoice.memberId, Invoice.customerName).where(
                Invoice.gymId == gym_id, Invoice.id.in_(invoice_ids)
            )
        )
        invoices = {row.id: row for row in rows}
        member_ids |= {row.memberId for row in invoices.values() if row.memberId}
        settings = (
            await db.execute(select(GymSettings).where(GymSettings.gymId == gym_id))
        ).scalars().first()
        prefix = effective_setting(settings, "invoicePrefix")
    if member_ids:
        rows = await db.execute(
            select(Member.id, Member.Name).where(Member.gymId == gym_id, Member.id.in_(member_ids))
        )
        members = {row.id: row.Name for row in rows}

    result = {}
    for msg in messages:
        invoice = invoices.get(msg.invoiceId)
        number = f"{prefix}{str(invoice.id)[:8].upper()}" if invoice else None
        name = members.get(msg.memberId or (invoice.memberId if invoice else None))
        result[msg.id] = (number, name or (invoice.customerName if invoice else None))
    return result


@router.get("/messages")
@router.get("/messages/", include_in_schema=False)
@rate_limit("30/minute")
async def list_messages(
    request: Request,
    page: int = Query(default=1, ge=1),
    limit: int = Query(default=20, ge=1, le=100),
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """List WhatsApp messages for this gym with masked phone numbers."""
    total = int(
        (
            await db.execute(
                select(func.count(WhatsAppMessage.id)).where(
                    WhatsAppMessage.gymId == current_gym.id
                )
            )
        ).scalar()
        or 0
    )

    rows = (
        await db.execute(
            select(WhatsAppMessage)
            .where(WhatsAppMessage.gymId == current_gym.id)
            .order_by(WhatsAppMessage.createdAt.desc())
            .offset((page - 1) * limit)
            .limit(limit)
        )
    ).scalars().all()

    templates = await _message_templates(db, rows)
    bills = await _message_bills(db, current_gym.id, rows)
    return {
        "items": [_serialize_message(m, templates, bills, mask=True) for m in rows],
        "total": total,
        "page": page,
        "limit": limit,
    }


@router.get("/messages/{msg_id}")
@router.get("/messages/{msg_id}/", include_in_schema=False)
@rate_limit("30/minute")
async def get_message(
    request: Request,
    msg_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """Return one WhatsApp message belonging to this gym."""
    parsed_id = _parse_uuid(msg_id, "Message")
    msg = (
        await db.execute(
            select(WhatsAppMessage).where(
                WhatsAppMessage.id == parsed_id,
                WhatsAppMessage.gymId == current_gym.id,
            )
        )
    ).scalars().first()
    if msg is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Message not found.",
        )
    templates = await _message_templates(db, [msg])
    bills = await _message_bills(db, current_gym.id, [msg])
    return _serialize_message(msg, templates, bills, mask=True)


# ─── Automatic bills ─────────────────────────────────────────────────────────
# All roles can use these routes. get_caller_role refuses a staff user that is not active.


@router.get("/auto-status")
@router.get("/auto-status/", include_in_schema=False)
@rate_limit("60/minute")
async def get_auto_status(
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    caller: tuple[str, str, str | None] = Depends(get_caller_role),
    db: AsyncSession = Depends(get_async_db),
):
    """Send mode, readiness and saved balance. No provider call."""
    return await auto_status(db, current_gym.id)


# The image plus the multipart boundary and part headers.
_MAX_BILL_BODY = MAX_IMAGE_BYTES + 64 * 1024


class _BillUploadRoute(APIRoute):
    """Refuse a large body before it is read. Keep the image in memory, not in a file."""

    def get_route_handler(self):
        handler = super().get_route_handler()

        async def checked(request: Request):
            length = request.headers.get("content-length", "")
            if not length.isdigit():
                return JSONResponse(status_code=411, content={"detail": "Content-Length is required."})
            if int(length) > _MAX_BILL_BODY:
                return JSONResponse(
                    status_code=413, content={"detail": "The bill image is larger than 5 MB."}
                )
            if request.headers.get("content-type", "").startswith("multipart/form-data"):
                parser = MultiPartParser(request.headers, request.stream(), max_files=1, max_fields=1)
                parser.spool_max_size = _MAX_BILL_BODY
                try:
                    request._form = await parser.parse()  # request.form() returns this value.
                except MultiPartException as err:
                    return JSONResponse(status_code=400, content={"detail": err.message})
            return await handler(request)

        return checked


@rate_limit("30/minute")
async def send_bill(
    request: Request,
    invoice_id: str,
    image: UploadFile = File(...),
    current_gym: Gym = Depends(get_current_gym),
    caller: tuple[str, str, str | None] = Depends(get_caller_role),
    db: AsyncSession = Depends(get_async_db),
):
    """Queue the approved bill template with the bill image. The image is not stored."""
    invoice = await get_gym_invoice(db, current_gym.id, _parse_uuid(invoice_id, "Bill"))
    if invoice is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Bill not found.")
    data = await image.read(MAX_IMAGE_BYTES + 1)
    if len(data) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=422, detail="The bill image is larger than 5 MB.")
    image_type = detect_image_type(data)
    if image_type is None:
        raise HTTPException(status_code=422, detail="The bill image must be a PNG or JPEG file.")
    _role, username, _uid = caller
    media = uploaded_image(data, image_type)
    return await queue_bill_message(db, current_gym, invoice, media, username)


for _path, _in_schema in (("/bills/{invoice_id}/send", True), ("/bills/{invoice_id}/send/", False)):
    router.add_api_route(
        _path,
        send_bill,
        methods=["POST"],
        include_in_schema=_in_schema,
        route_class_override=_BillUploadRoute,
    )


@router.get("/bills/{invoice_id}/status")
@router.get("/bills/{invoice_id}/status/", include_in_schema=False)
@rate_limit("60/minute")
async def get_bill_status(
    request: Request,
    invoice_id: str,
    current_gym: Gym = Depends(get_current_gym),
    caller: tuple[str, str, str | None] = Depends(get_caller_role),
    db: AsyncSession = Depends(get_async_db),
):
    """Status of the newest WhatsApp message of one bill."""
    parsed_id = _parse_uuid(invoice_id, "Bill")
    if await get_gym_invoice(db, current_gym.id, parsed_id) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Bill not found.")
    return await bill_status(db, current_gym.id, parsed_id)
