"""Business operations for WhatsApp connections, templates, test sends, and webhooks."""

import asyncio
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
import logging
import os
import re
import secrets
from typing import Any, Optional
from uuid import UUID, uuid4

from fastapi import HTTPException, status as http_status
from sqlalchemy import delete, func, or_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core.config import settings
from core.secret_crypto import SecretDecryptionError, decrypt_secret, encrypt_secret
from models import (
    Gym,
    GymSettings,
    WhatsAppApiTemplate,
    WhatsAppConnection,
    WhatsAppMessage,
    WhatsAppRate,
    WhatsAppStandardTemplate,
)
from services.whatsapp.provider import (
    ProviderError,
    ProviderErrorKind,
    get_provider,
)
from services.whatsapp.sample_image import create_sample_bill_png
from services.whatsapp.template_rules import TEMPLATE_USES, build_meta_components

logger = logging.getLogger(__name__)

_FORWARD_STATUS_RANK = {
    "QUEUED": 0,
    "SENDING": 0,
    "ACCEPTED": 1,
    "SENT": 2,
    "DELIVERED": 3,
    "READ": 4,
}


def normalize_indian_phone(raw_phone: str) -> str:
    """Normalize an Indian mobile number to +91XXXXXXXXXX or raise ValueError."""
    if raw_phone is None or isinstance(raw_phone, bool):
        raise ValueError("Enter a valid 10-digit Indian mobile number.")
    raw = str(raw_phone).strip()
    if not raw or not re.fullmatch(r"[\d\s+\-().]+", raw):
        raise ValueError("Enter a valid 10-digit Indian mobile number.")

    cleaned = re.sub(r"[\s\-().]", "", raw)
    if not cleaned or "+" in cleaned[1:]:
        raise ValueError("Enter a valid 10-digit Indian mobile number.")

    if cleaned.startswith("+"):
        if cleaned.startswith("+91") and len(cleaned) == 13 and cleaned[3] in "6789":
            return cleaned
        raise ValueError("Enter a valid 10-digit Indian mobile number.")

    if len(cleaned) == 10 and cleaned[0] in "6789":
        return "+91" + cleaned

    if len(cleaned) == 12 and cleaned.startswith("91") and cleaned[2] in "6789":
        return "+" + cleaned

    raise ValueError("Enter a valid 10-digit Indian mobile number.")


def mask_phone(phone: Optional[str]) -> str:
    """Mask all characters except the last 4 digits."""
    if not phone:
        return "****"
    digits = re.sub(r"\D", "", phone)
    if len(digits) <= 4:
        return "*" * len(digits)
    return ("*" * (len(digits) - 4)) + digits[-4:]


WALLET_EMPTY_TEXT = "Fast2SMS wallet is empty. Recharge at Fast2SMS."
WALLET_FIRST_RECHARGE_TEXT = (
    "Fast2SMS needs one recharge of Rs 100 or more before it can send. Recharge, then try again."
)


def is_wallet_error(conn: WhatsAppConnection) -> bool:
    """True when the connection is in ERROR only because the wallet is empty (416 or 999)."""
    return conn.status == "ERROR" and conn.lastError in (
        WALLET_EMPTY_TEXT,
        WALLET_FIRST_RECHARGE_TEXT,
    )


def needs_first_recharge(conn: WhatsAppConnection) -> bool:
    """True after error 999. A balance that covers the message is not enough to send."""
    return conn.status == "ERROR" and conn.lastError == WALLET_FIRST_RECHARGE_TEXT


def friendly_provider_error(err: ProviderError) -> str:
    """Convert a ProviderError into a short message in simple English."""
    if err.kind == ProviderErrorKind.AUTH:
        return "Wrong API key. Check your key in Fast2SMS."
    if err.kind == ProviderErrorKind.PERMISSION:
        return "API key needs WhatsApp, Webhooks, and Wallet access."
    if err.kind == ProviderErrorKind.BALANCE:
        if err.code == "999":
            return WALLET_FIRST_RECHARGE_TEXT
        return WALLET_EMPTY_TEXT
    if err.kind == ProviderErrorKind.TEMPORARY:
        return "Could not reach Fast2SMS. Try again."
    if err.kind == ProviderErrorKind.UNKNOWN:
        return "Fast2SMS gave an unknown answer. Try again."
    return err.message or "Fast2SMS rejected the request."


def _webhook_base_url() -> str:
    public_url = (getattr(settings, "PUBLIC_API_URL", None) or "").strip().rstrip("/")
    if public_url:
        return public_url
    return (os.getenv("RENDER_EXTERNAL_URL") or "").strip().rstrip("/")


async def check_provider_account(api_key: str, provider_name: str = "FAST2SMS") -> dict[str, Any]:
    """Verify an API key with the provider and return balance and numbers without saving."""
    clean_key = (api_key or "").strip()
    if not clean_key:
        raise HTTPException(
            status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="API key is required.",
        )

    provider = get_provider(provider_name, clean_key)
    try:
        bal = await provider.get_balance()
        numbers = await provider.list_numbers()
    except ProviderError as err:
        code = (
            http_status.HTTP_502_BAD_GATEWAY
            if err.kind in (ProviderErrorKind.TEMPORARY, ProviderErrorKind.UNKNOWN)
            else http_status.HTTP_400_BAD_REQUEST
        )
        raise HTTPException(status_code=code, detail=friendly_provider_error(err)) from err

    if not numbers:
        raise HTTPException(
            status_code=http_status.HTTP_400_BAD_REQUEST,
            detail="No WhatsApp number was found in this Fast2SMS account.",
        )

    return {
        "balance": float(bal.balance),
        "currency": bal.currency,
        "numbers": [
            {
                "phoneNumberId": n.phone_number_id,
                "wabaId": n.waba_id,
                "displayNumber": n.display_number,
                "displayName": n.display_name,
                "qualityRating": n.quality_rating,
                "messagingLimit": n.messaging_limit,
            }
            for n in numbers
        ],
    }


async def _set_manual_send_mode(db: AsyncSession, gym_id: UUID) -> None:
    """Automatic bills stop when the account is removed or replaced."""
    await db.execute(
        update(GymSettings)
        .where(GymSettings.gymId == gym_id)
        .values(whatsappSendMode="MANUAL")
    )


async def connect_gym_whatsapp(
    db: AsyncSession,
    gym_id: UUID,
    api_key: str,
    phone_number_id: str,
    provider_name: str = "FAST2SMS",
) -> WhatsAppConnection:
    """Validate key and number with provider, encrypt key, save connection, and create webhook."""
    clean_key = (api_key or "").strip()
    clean_pn_id = (phone_number_id or "").strip()
    if not clean_key or not clean_pn_id:
        raise HTTPException(
            status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="API key and phoneNumberId are required.",
        )

    provider = get_provider(provider_name, clean_key)
    await db.commit()  # Do not hold a database connection during provider calls.
    try:
        bal = await provider.get_balance()
        numbers = await provider.list_numbers()
    except ProviderError as err:
        code = (
            http_status.HTTP_502_BAD_GATEWAY
            if err.kind in (ProviderErrorKind.TEMPORARY, ProviderErrorKind.UNKNOWN)
            else http_status.HTTP_400_BAD_REQUEST
        )
        raise HTTPException(status_code=code, detail=friendly_provider_error(err)) from err

    chosen = next((n for n in numbers if n.phone_number_id == clean_pn_id), None)
    if chosen is None:
        raise HTTPException(
            status_code=http_status.HTTP_400_BAD_REQUEST,
            detail="Selected number was not found in this Fast2SMS account.",
        )

    other = (
        await db.execute(
            select(WhatsAppConnection).where(
                WhatsAppConnection.phoneNumberId == chosen.phone_number_id,
                or_(WhatsAppConnection.gymId != gym_id, WhatsAppConnection.gymId.is_(None)),
            )
        )
    ).scalars().first()
    if other is not None:
        raise HTTPException(
            status_code=http_status.HTTP_409_CONFLICT,
            detail="This WhatsApp number is already connected to another gym.",
        )

    now = datetime.now(timezone.utc)
    encrypted = encrypt_secret(clean_key)
    last4 = clean_key[-4:] if len(clean_key) >= 4 else clean_key

    conn = (
        await db.execute(
            select(WhatsAppConnection)
            .where(WhatsAppConnection.gymId == gym_id)
            .with_for_update()
        )
    ).scalars().first()

    old_webhook_id: Optional[str] = None
    if conn is None:
        conn = WhatsAppConnection(
            gymId=gym_id,
            provider=provider_name.upper(),
            apiKeyEncrypted=encrypted,
            apiKeyLast4=last4,
            phoneNumberId=chosen.phone_number_id,
            wabaId=chosen.waba_id,
            displayNumber=chosen.display_number,
            displayName=chosen.display_name,
            qualityRating=chosen.quality_rating,
            messagingLimit=chosen.messaging_limit,
            status="CONNECTED",
            lastError=None,
            lastCheckedAt=now,
            balance=bal.balance,
        )
        db.add(conn)
    else:
        if conn.wabaId != chosen.waba_id or conn.phoneNumberId != chosen.phone_number_id:
            await _set_manual_send_mode(db, gym_id)
        if conn.wabaId and conn.wabaId != chosen.waba_id:
            await db.execute(
                delete(WhatsAppApiTemplate).where(WhatsAppApiTemplate.connectionId == conn.id)
            )
        if conn.webhookId:
            old_webhook_id = conn.webhookId
        conn.provider = provider_name.upper()
        conn.apiKeyEncrypted = encrypted
        conn.apiKeyLast4 = last4
        conn.phoneNumberId = chosen.phone_number_id
        conn.wabaId = chosen.waba_id
        conn.displayNumber = chosen.display_number
        conn.displayName = chosen.display_name
        conn.qualityRating = chosen.quality_rating
        conn.messagingLimit = chosen.messaging_limit
        conn.status = "CONNECTED"
        conn.lastError = None
        conn.lastCheckedAt = now
        conn.balance = bal.balance
        conn.webhookId = None
        conn.webhookSecret = None

    # Save the secret first. Then a webhook event is accepted also when the
    # answer of the create call has an unknown shape.
    base_url = _webhook_base_url()
    secret = secrets.token_urlsafe(32) if base_url else None
    conn.webhookSecret = secret

    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=http_status.HTTP_409_CONFLICT,
            detail="This WhatsApp number is already connected to another gym.",
        ) from exc

    if old_webhook_id:
        try:
            await provider.delete_webhook(old_webhook_id)
        except Exception:
            pass

    if base_url:
        wh_url = f"{base_url}/api/public/whatsapp/fast2sms/{conn.id}"
        try:
            wh = await provider.create_webhook(
                phone_number_id=conn.phoneNumberId,
                url=wh_url,
                secret=secret,
            )
            conn.webhookId = wh.webhook_id
        except ProviderError as err:
            conn.lastError = f"Webhook setup failed: {friendly_provider_error(err)}"
        except Exception:
            conn.lastError = "Webhook setup failed. Check your webhooks in Fast2SMS."
        await db.commit()

    await db.refresh(conn)
    return conn


async def refresh_connection_status(
    db: AsyncSession,
    conn: WhatsAppConnection,
) -> WhatsAppConnection:
    """Refresh wallet balance and number metadata for a connection."""
    try:
        api_key = decrypt_secret(conn.apiKeyEncrypted)
    except SecretDecryptionError as err:
        conn.status = "ERROR"
        conn.lastError = "Saved API key cannot be read. Enter your API key again."
        conn.lastCheckedAt = datetime.now(timezone.utc)
        await db.commit()
        raise HTTPException(
            status_code=http_status.HTTP_400_BAD_REQUEST,
            detail=conn.lastError,
        ) from err

    provider = get_provider(conn.provider, api_key)
    now = datetime.now(timezone.utc)
    await db.commit()  # Do not hold a database connection during provider calls.
    try:
        bal = await provider.get_balance()
        numbers = await provider.list_numbers()
    except ProviderError as err:
        conn.lastCheckedAt = now
        msg = friendly_provider_error(err)
        conn.lastError = msg
        if err.kind in (
            ProviderErrorKind.AUTH,
            ProviderErrorKind.PERMISSION,
            ProviderErrorKind.BALANCE,
        ):
            conn.status = "ERROR"
        await db.commit()
        await db.refresh(conn)
        return conn

    match = next((n for n in numbers if n.phone_number_id == conn.phoneNumberId), None)
    conn.balance = bal.balance
    conn.lastCheckedAt = now
    if match is None:
        conn.status = "ERROR"
        conn.lastError = "WhatsApp number was not found in this Fast2SMS account."
    else:
        conn.displayNumber = match.display_number
        conn.displayName = match.display_name
        conn.qualityRating = match.quality_rating
        conn.messagingLimit = match.messaging_limit
        conn.status = "CONNECTED"
        conn.lastError = None

    await db.commit()
    await db.refresh(conn)
    return conn


async def disconnect_gym_whatsapp(db: AsyncSession, gym_id: UUID) -> None:
    """Cancel queued messages, try deleting webhook, and remove connection row."""
    conn = (
        await db.execute(
            select(WhatsAppConnection).where(WhatsAppConnection.gymId == gym_id)
        )
    ).scalars().first()
    if conn is None:
        raise HTTPException(
            status_code=http_status.HTTP_404_NOT_FOUND,
            detail="No WhatsApp connection found.",
        )

    await db.execute(
        update(WhatsAppMessage)
        .where(
            WhatsAppMessage.connectionId == conn.id,
            WhatsAppMessage.status == "QUEUED",
        )
        .values(status="CANCELLED")
    )
    await _set_manual_send_mode(db, gym_id)

    webhook_id = conn.webhookId
    provider_name, encrypted = conn.provider, conn.apiKeyEncrypted
    await db.delete(conn)
    await db.commit()

    if webhook_id:
        try:
            provider = get_provider(provider_name, decrypt_secret(encrypted))
            await provider.delete_webhook(webhook_id)
        except Exception:
            pass


async def get_newest_published_templates(db: AsyncSession) -> list[WhatsAppStandardTemplate]:
    """Return the newest published template for each active use, in use order."""
    rows = (
        await db.execute(
            select(WhatsAppStandardTemplate)
            .where(
                WhatsAppStandardTemplate.isPublished == True,
                WhatsAppStandardTemplate.use.in_(TEMPLATE_USES),
            )
            .order_by(
                WhatsAppStandardTemplate.use.asc(),
                WhatsAppStandardTemplate.version.desc(),
            )
        )
    ).scalars().all()

    newest_by_use: dict[str, WhatsAppStandardTemplate] = {}
    for tpl in rows:
        if tpl.use not in newest_by_use:
            newest_by_use[tpl.use] = tpl
    return [newest_by_use[use] for use in TEMPLATE_USES if use in newest_by_use]


async def submit_templates_for_connection(
    db: AsyncSession,
    conn: WhatsAppConnection,
) -> list[dict[str, Any]]:
    """Submit unsent, rejected, or missing newest published templates to provider."""
    try:
        api_key = decrypt_secret(conn.apiKeyEncrypted)
    except SecretDecryptionError as err:
        conn.status = "ERROR"
        conn.lastError = "Saved API key cannot be read. Enter your API key again."
        await db.commit()
        raise HTTPException(status_code=400, detail=conn.lastError) from err

    if not conn.wabaId:
        raise HTTPException(status_code=400, detail="Missing WABA ID on connection.")

    provider = get_provider(conn.provider, api_key)
    newest_templates = await get_newest_published_templates(db)
    if not newest_templates:
        return []

    std_ids = [t.id for t in newest_templates]
    existing_rows = (
        await db.execute(
            select(WhatsAppApiTemplate).where(
                WhatsAppApiTemplate.connectionId == conn.id,
                WhatsAppApiTemplate.standardTemplateId.in_(std_ids),
            )
        )
    ).scalars().all()
    existing_by_std = {row.standardTemplateId: row for row in existing_rows}

    to_submit = []
    for std in newest_templates:
        api_row = existing_by_std.get(std.id)
        if api_row is None or api_row.status in ("REJECTED", "MISSING"):
            to_submit.append(std)

    await db.commit()  # Do not hold a database connection during provider calls.

    sample_handle: Optional[str] = None
    handle_error: Optional[str] = None
    if any(t.headerType == "IMAGE" for t in to_submit):
        try:
            png_bytes = create_sample_bill_png()
            sample_handle = await provider.create_media_handle(
                conn.phoneNumberId,
                png_bytes,
                "sample_bill.png",
            )
        except ProviderError as err:
            handle_error = friendly_provider_error(err)

    # Part A: make only create_template calls, at most 4 at the same time.
    waba_id = conn.wabaId
    sem = asyncio.Semaphore(4)
    abort_error: Optional[ProviderError] = None
    fatal_kinds = (
        ProviderErrorKind.AUTH,
        ProviderErrorKind.PERMISSION,
        ProviderErrorKind.BALANCE,
    )

    async def _submit_one(std: WhatsAppStandardTemplate) -> Any:
        nonlocal abort_error
        if std.headerType == "IMAGE" and not sample_handle:
            return None
        async with sem:
            if abort_error is not None:
                return abort_error
            try:
                components = build_meta_components(
                    std.body,
                    std.samples or {},
                    header_type=std.headerType,
                    header_handle=sample_handle if std.headerType == "IMAGE" else None,
                )
                return await provider.create_template(
                    waba_id=waba_id,
                    name=std.name,
                    language=std.language,
                    category=std.category,
                    components=components,
                )
            except ProviderError as err:
                if err.kind in fatal_kinds and abort_error is None:
                    abort_error = err
                return err
            except Exception as exc:
                return exc

    outcomes = await asyncio.gather(*(_submit_one(std) for std in to_submit))

    # Part B: save database rows and build results in to_submit order.
    cached_provider_list: Optional[dict[str, Any]] = None
    list_attempted = False
    list_err_msg: Optional[str] = None
    unexpected_error: Optional[Exception] = None
    results: list[dict[str, Any]] = []
    now = datetime.now(timezone.utc)

    for std, outcome in zip(to_submit, outcomes):
        if std.headerType == "IMAGE" and not sample_handle:
            results.append(
                {
                    "standardTemplateId": str(std.id),
                    "use": std.use,
                    "version": std.version,
                    "name": std.name,
                    "ok": False,
                    "status": existing_by_std[std.id].status if std.id in existing_by_std else "NOT_SENT",
                    "error": handle_error or "Could not upload sample image.",
                }
            )
            continue

        info = None
        err_msg: Optional[str] = None
        if isinstance(outcome, ProviderError):
            already_exists = (
                "already exists" in (outcome.message or "").lower()
                or outcome.code in ("2388024", "2388023")
            )
            if already_exists:
                if not list_attempted:
                    list_attempted = True
                    try:
                        listed = await provider.list_templates(waba_id)
                        cached_provider_list = {item.name: item for item in listed}
                    except ProviderError as list_err:
                        list_err_msg = friendly_provider_error(list_err)
                    except Exception as list_exc:
                        if unexpected_error is None:
                            unexpected_error = list_exc
                        continue
                if list_err_msg is not None:
                    err_msg = list_err_msg
                elif cached_provider_list is not None:
                    info = cached_provider_list.get(std.name)
                    if info is None:
                        err_msg = friendly_provider_error(outcome)
                else:
                    # list_templates raised an unexpected exception on an earlier item.
                    continue
            else:
                err_msg = friendly_provider_error(outcome)
                if outcome.kind in fatal_kinds:
                    conn.status = "ERROR"
                    conn.lastError = err_msg
        elif isinstance(outcome, Exception):
            if unexpected_error is None:
                unexpected_error = outcome
            continue
        else:
            info = outcome

        if info is not None:
            api_row = existing_by_std.get(std.id)
            if api_row is None:
                api_row = WhatsAppApiTemplate(
                    connectionId=conn.id,
                    standardTemplateId=std.id,
                    providerTemplateId=info.provider_template_id,
                    status=info.status,
                    category=info.category or std.category,
                    rejectReason=info.reject_reason,
                    submittedAt=now,
                    lastCheckedAt=now,
                )
                db.add(api_row)
                existing_by_std[std.id] = api_row
            else:
                api_row.providerTemplateId = info.provider_template_id or api_row.providerTemplateId
                api_row.status = info.status
                api_row.category = info.category or api_row.category
                api_row.rejectReason = info.reject_reason
                api_row.submittedAt = now
                api_row.lastCheckedAt = now

            results.append(
                {
                    "standardTemplateId": str(std.id),
                    "use": std.use,
                    "version": std.version,
                    "name": std.name,
                    "ok": True,
                    "status": info.status,
                    "error": None,
                }
            )
        else:
            results.append(
                {
                    "standardTemplateId": str(std.id),
                    "use": std.use,
                    "version": std.version,
                    "name": std.name,
                    "ok": False,
                    "status": existing_by_std[std.id].status if std.id in existing_by_std else "NOT_SENT",
                    "error": err_msg or "Submission failed.",
                }
            )

    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=http_status.HTTP_409_CONFLICT,
            detail="Another request changed the templates. Refresh and try again.",
        ) from exc

    if unexpected_error is not None:
        raise unexpected_error
    return results


async def refresh_connection_templates(
    db: AsyncSession,
    conn: WhatsAppConnection,
) -> int:
    """Sync template statuses from provider for one connection. Returns updated count."""
    if not conn.wabaId:
        return 0

    api_key = decrypt_secret(conn.apiKeyEncrypted)
    provider = get_provider(conn.provider, api_key)
    await db.commit()  # Do not hold a database connection during provider calls.
    listed = await provider.list_templates(conn.wabaId)
    by_name = {item.name: item for item in listed}

    rows = (
        await db.execute(
            select(WhatsAppApiTemplate, WhatsAppStandardTemplate)
            .join(
                WhatsAppStandardTemplate,
                WhatsAppStandardTemplate.id == WhatsAppApiTemplate.standardTemplateId,
            )
            .where(WhatsAppApiTemplate.connectionId == conn.id)
        )
    ).all()

    now = datetime.now(timezone.utc)
    updated = 0
    for api_tpl, std_tpl in rows:
        match = by_name.get(std_tpl.name)
        if match is None:
            api_tpl.status = "MISSING"
            api_tpl.lastCheckedAt = now
        else:
            api_tpl.providerTemplateId = match.provider_template_id or api_tpl.providerTemplateId
            api_tpl.status = match.status
            api_tpl.category = match.category or api_tpl.category
            api_tpl.rejectReason = match.reject_reason
            api_tpl.lastCheckedAt = now
        updated += 1

    await db.commit()
    return updated


async def queue_test_message(
    db: AsyncSession,
    conn: WhatsAppConnection,
    gym: Gym,
    standard_template_id: UUID,
    phone_raw: str,
    created_by: Optional[str],
) -> WhatsAppMessage:
    """Validate rate limit, phone, and approval, then queue one test message."""
    try:
        phone = normalize_indian_phone(phone_raw)
    except ValueError as exc:
        raise HTTPException(
            status_code=http_status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        ) from exc

    if conn.status != "CONNECTED":
        raise HTTPException(
            status_code=http_status.HTTP_400_BAD_REQUEST,
            detail=conn.lastError or "WhatsApp connection has an error. Check your connection first.",
        )

    one_hour_ago = datetime.now(timezone.utc) - timedelta(hours=1)
    recent_count = int(
        (
            await db.execute(
                select(func.count(WhatsAppMessage.id)).where(
                    WhatsAppMessage.gymId == gym.id,
                    WhatsAppMessage.kind == "TEST",
                    WhatsAppMessage.createdAt >= one_hour_ago,
                )
            )
        ).scalar()
        or 0
    )
    if recent_count >= 10:
        raise HTTPException(
            status_code=http_status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Test message limit reached (10 per hour). Try again later.",
        )

    std_tpl = (
        await db.execute(
            select(WhatsAppStandardTemplate).where(
                WhatsAppStandardTemplate.id == standard_template_id,
                WhatsAppStandardTemplate.isPublished == True,
                WhatsAppStandardTemplate.use.in_(TEMPLATE_USES),
            )
        )
    ).scalars().first()
    if std_tpl is None:
        raise HTTPException(
            status_code=http_status.HTTP_404_NOT_FOUND,
            detail="Published template not found.",
        )

    api_tpl = (
        await db.execute(
            select(WhatsAppApiTemplate).where(
                WhatsAppApiTemplate.connectionId == conn.id,
                WhatsAppApiTemplate.standardTemplateId == std_tpl.id,
            )
        )
    ).scalars().first()
    if api_tpl is None or api_tpl.status != "APPROVED":
        raise HTTPException(
            status_code=http_status.HTTP_400_BAD_REQUEST,
            detail="Template must be approved before sending a test message.",
        )

    effective_category = api_tpl.category or std_tpl.category
    rate = (
        await db.execute(
            select(WhatsAppRate).where(
                WhatsAppRate.provider == conn.provider,
                WhatsAppRate.category == effective_category,
            )
        )
    ).scalars().first()

    params = dict(std_tpl.samples or {})
    if "gymName" in (std_tpl.variables or []) and gym.gymname:
        params["gymName"] = gym.gymname

    now = datetime.now(timezone.utc)
    msg = WhatsAppMessage(
        id=uuid4(),
        connectionId=conn.id,
        gymId=gym.id,
        apiTemplateId=api_tpl.id,
        kind="TEST",
        phone=phone,
        params=params,
        status="QUEUED",
        dedupeKey=f"test:{gym.id}:{uuid4()}",
        attempts=0,
        nextAttemptAt=now,
        costEstimate=rate.cost if rate else None,
        createdBy=created_by,
    )
    db.add(msg)
    await db.commit()
    await db.refresh(msg)
    return msg


def _parse_cost(value: Any) -> Optional[Decimal]:
    if value is None or isinstance(value, bool):
        return None
    text = str(value).strip()
    if not text or text.startswith("@{{"):
        return None
    try:
        dec = Decimal(text)
    except (InvalidOperation, ValueError):
        return None
    return dec if dec.is_finite() else None


def _normalize_webhook_status(raw: Any) -> Optional[str]:
    if raw is None:
        return None
    val = str(raw).strip().upper()
    if not val or val.startswith("@{{"):
        return None
    if val in ("ACCEPTED", "QUEUED", "PENDING", "SUBMITTED"):
        return "ACCEPTED"
    if val == "SENT":
        return "SENT"
    if val == "DELIVERED":
        return "DELIVERED"
    if val == "READ":
        return "READ"
    if val in ("FAILED", "UNDELIVERED", "ERROR"):
        return "FAILED"
    return None


def apply_status_update(
    msg: WhatsAppMessage,
    new_status: Optional[str],
    *,
    wamid: Optional[str] = None,
    error_code: Optional[str] = None,
    error_message: Optional[str] = None,
    cost_actual: Optional[Decimal] = None,
    now: Optional[datetime] = None,
) -> bool:
    """Apply a forward-only status update to a WhatsAppMessage. Returns True if changed."""
    ref_now = now or datetime.now(timezone.utc)
    changed = False

    if wamid and not msg.wamid:
        msg.wamid = wamid
        changed = True

    if cost_actual is not None and msg.costActual != cost_actual:
        msg.costActual = cost_actual
        changed = True

    if new_status is None:
        return changed

    if new_status == "FAILED":
        if msg.status not in ("DELIVERED", "READ", "CANCELLED", "FAILED"):
            msg.status = "FAILED"
            if msg.failedAt is None:
                msg.failedAt = ref_now
            if error_code:
                msg.errorCode = error_code
            if error_message:
                msg.errorMessage = error_message
            changed = True
        return changed

    new_rank = _FORWARD_STATUS_RANK.get(new_status)
    cur_rank = _FORWARD_STATUS_RANK.get(msg.status)
    if new_rank is None or cur_rank is None:
        return changed
    if msg.status in ("FAILED", "CANCELLED", "UNKNOWN"):
        return changed

    if new_rank > cur_rank:
        msg.status = new_status
        if new_status == "SENT" and msg.sentAt is None:
            msg.sentAt = ref_now
        elif new_status == "DELIVERED":
            if msg.sentAt is None:
                msg.sentAt = ref_now
            if msg.deliveredAt is None:
                msg.deliveredAt = ref_now
        elif new_status == "READ":
            if msg.sentAt is None:
                msg.sentAt = ref_now
            if msg.deliveredAt is None:
                msg.deliveredAt = ref_now
            if msg.readAt is None:
                msg.readAt = ref_now
        changed = True

    return changed


async def apply_webhook_event(
    db: AsyncSession,
    connection_id: UUID,
    payload: dict[str, Any],
) -> bool:
    """Process one Fast2SMS webhook payload scoped strictly to connection_id."""
    webhook_type = str(payload.get("webhook_type") or "").strip().lower()
    if webhook_type == "incoming_message":
        return False

    request_id = payload.get("request_id")
    if isinstance(request_id, str) and (not request_id.strip() or request_id.strip().startswith("@{{")):
        request_id = None
    elif request_id is not None:
        request_id = str(request_id).strip()

    wamid = payload.get("message_id") or payload.get("wamid")
    if isinstance(wamid, str) and (not wamid.strip() or wamid.strip().startswith("@{{")):
        wamid = None
    elif wamid is not None:
        wamid = str(wamid).strip()

    if not request_id and not wamid:
        return False

    match_clauses = []
    if request_id:
        match_clauses.append(WhatsAppMessage.requestId == request_id)
        # In some Fast2SMS data "request_id" holds the wamid.
        match_clauses.append(WhatsAppMessage.wamid == request_id)
    if wamid:
        match_clauses.append(WhatsAppMessage.wamid == wamid)

    msg = (
        await db.execute(
            select(WhatsAppMessage)
            .where(
                WhatsAppMessage.connectionId == connection_id,
                or_(*match_clauses),
            )
            .with_for_update()  # Two events must not overwrite each other.
        )
    ).scalars().first()
    if msg is None:
        return False

    raw_err = payload.get("error_message") or payload.get("status_description")
    err_text: Optional[str] = None
    if raw_err is not None:
        s_err = str(raw_err).strip()
        if s_err and not s_err.startswith("@{{"):
            err_text = s_err[:500]

    new_status = _normalize_webhook_status(payload.get("status"))
    cost_actual = _parse_cost(payload.get("amount_debited"))

    changed = apply_status_update(
        msg,
        new_status,
        wamid=wamid,
        error_message=err_text,
        cost_actual=cost_actual,
    )
    if changed:
        await db.commit()
    return changed
