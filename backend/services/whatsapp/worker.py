"""Background worker for WhatsApp sends, template sync, and message report recovery."""

import asyncio
from datetime import datetime, timedelta, timezone
import logging
from typing import Any, Callable, Optional
from uuid import UUID

from sqlalchemy import func, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

import core.database as core_database
from core.gym_access import get_gym_access_state
from core.platform_settings import (
    WHATSAPP_JOB_KEY_PREFIX,
    get_setting,
    invalidate_platform_setting_cache,
)
from core.secret_crypto import SecretDecryptionError, decrypt_secret
from models import (
    Gym,
    GymSettings,
    Invoice,
    PlatformSetting,
    WhatsAppApiTemplate,
    WhatsAppConnection,
    WhatsAppMessage,
    WhatsAppStandardTemplate,
)
from services.whatsapp.provider import (
    ProviderError,
    ProviderErrorKind,
    get_provider,
)
from services.whatsapp.sample_image import create_sample_bill_png
from services.whatsapp.service import (
    apply_status_update,
    friendly_provider_error,
    is_wallet_error,
    needs_first_recharge,
    WALLET_FIRST_RECHARGE_TEXT,
    refresh_connection_templates,
)
from services.whatsapp.template_rules import build_send_components

logger = logging.getLogger(__name__)

POLL_INTERVAL_SECONDS = 5
BATCH_LIMIT = 10
STALE_SENDING_MINUTES = 5
RETRY_DELAYS_MINUTES = (1, 5, 30, 120)

PENDING_TEMPLATE_INTERVAL_SECONDS = 10 * 60
STALE_MESSAGE_CHECK_INTERVAL_SECONDS = 60 * 60
ALL_TEMPLATE_INTERVAL_SECONDS = 24 * 60 * 60
JOB_CHECK_SECONDS = 60

# A bill that waits longer than this is not sent.
BILL_MAX_WAIT = timedelta(hours=48)
# After these errors the provider can have accepted the message.
AMBIGUOUS_ERROR_CODES = frozenset(
    {"TIMEOUT", "NETWORK_ERROR", "PROCESSING", "WORKER_ERROR", "STALE_SENDING"}
)


def _is_ambiguous(code: Optional[str]) -> bool:
    text = code or ""
    return text in AMBIGUOUS_ERROR_CODES or (
        len(text) == 3 and text.isdigit() and text.startswith("5")
    )


def _maybe_sent(msg: WhatsAppMessage) -> bool:
    """True when an earlier try of this message can have reached the provider."""
    return bool((msg.params or {}).get("_maybeSent")) or _is_ambiguous(msg.errorCode)


def _get_session_factory(session_factory: Optional[Callable[[], Any]] = None):
    return session_factory or core_database.AsyncSessionLocal


async def is_sending_stopped(db: AsyncSession) -> bool:
    """Return True when superadmin paused WhatsApp sending."""
    # Read the row each time. The other worker process does not clear this cache.
    invalidate_platform_setting_cache("whatsapp_sending")
    val = await get_setting(db, "whatsapp_sending")
    return bool(isinstance(val, dict) and val.get("stopped"))


async def bill_stop_reason(
    db: AsyncSession,
    msg: WhatsAppMessage,
    conn: Optional[WhatsAppConnection],
    now: datetime,
    prepared: bool = True,
) -> Optional[tuple[str, str]]:
    """Check a bill message again just before the send.

    None means that it can go. Else the result is (status, reason text).
    """
    mode = (
        await db.execute(
            select(GymSettings.whatsappSendMode).where(GymSettings.gymId == msg.gymId)
        )
    ).scalar()
    if mode != "AUTO":
        return "CANCELLED", "WhatsApp send mode is Manual."
    gym = (await db.execute(select(Gym.isDeleted).where(Gym.id == msg.gymId))).first()
    if gym is None or gym[0]:
        return "CANCELLED", "The gym account is deleted."
    if (await get_gym_access_state(db, msg.gymId)).get("readOnly"):
        return "CANCELLED", "The account is read-only."
    if msg.createdAt is not None and msg.createdAt < now - BILL_MAX_WAIT:
        return "CANCELLED", "This bill waited more than 48 hours. Share it from the phone."
    deleted = None
    if msg.invoiceId is not None:
        deleted = (
            await db.execute(select(Invoice.isDeleted).where(Invoice.id == msg.invoiceId))
        ).first()
    if deleted is None or deleted[0]:
        return "CANCELLED", "The bill is deleted."
    if not prepared:
        return None  # The preparation checks the connection and the template.
    row = None
    if msg.apiTemplateId is not None:
        row = (
            await db.execute(
                select(
                    WhatsAppApiTemplate.status,
                    WhatsAppApiTemplate.category,
                    WhatsAppStandardTemplate.category,
                )
                .join(
                    WhatsAppStandardTemplate,
                    WhatsAppStandardTemplate.id == WhatsAppApiTemplate.standardTemplateId,
                )
                .where(WhatsAppApiTemplate.id == msg.apiTemplateId)
            )
        ).first()
    if row is None or row[0] != "APPROVED":
        return "CANCELLED", "Template is not approved."
    if row[1] == "MARKETING" and row[2] != "MARKETING":
        return "CANCELLED", "Meta changed this template to Marketing."
    if conn is not None and needs_first_recharge(conn):
        return "FAILED", WALLET_FIRST_RECHARGE_TEXT
    if conn is not None and is_wallet_error(conn):
        return "FAILED", "Recharge at Fast2SMS"
    if conn is None or conn.status != "CONNECTED":
        return "CANCELLED", "WhatsApp is not connected."
    return None


async def requeue_stale_sending(
    db: AsyncSession,
    now: Optional[datetime] = None,
) -> int:
    """Move messages stuck in SENDING for over 5 minutes back to QUEUED."""
    ref_now = now or datetime.now(timezone.utc)
    cutoff = ref_now - timedelta(minutes=STALE_SENDING_MINUTES)
    stale = (
        WhatsAppMessage.status == "SENDING",
        or_(
            WhatsAppMessage.nextAttemptAt.is_(None),
            WhatsAppMessage.nextAttemptAt < cutoff,
        ),
    )
    # Give up on a row that stops the worker again and again.
    await db.execute(
        update(WhatsAppMessage)
        .where(*stale, WhatsAppMessage.attempts > len(RETRY_DELAYS_MINUTES))
        .values(status="UNKNOWN", errorMessage="Send result is not known.")
    )
    # A bill that stopped during a send can already be at the provider.
    await db.execute(
        update(WhatsAppMessage)
        .where(
            *stale,
            WhatsAppMessage.kind == "BILL",
            WhatsAppMessage.apiTemplateId.is_not(None),  # Else no send was made.
        )
        .values(errorCode="STALE_SENDING")
    )
    res = await db.execute(
        update(WhatsAppMessage)
        .where(*stale)
        .values(status="QUEUED", nextAttemptAt=ref_now)
    )
    count = int(res.rowcount or 0)
    await db.commit()
    return count


async def claim_due_messages(
    db: AsyncSession,
    limit: int = BATCH_LIMIT,
    now: Optional[datetime] = None,
) -> list[UUID]:
    """Claim up to `limit` due QUEUED messages using FOR UPDATE SKIP LOCKED."""
    ref_now = now or datetime.now(timezone.utc)
    stmt = (
        select(WhatsAppMessage.id)
        .where(
            WhatsAppMessage.status == "QUEUED",
            or_(
                WhatsAppMessage.nextAttemptAt.is_(None),
                WhatsAppMessage.nextAttemptAt <= ref_now,
            ),
        )
        .order_by(
            WhatsAppMessage.nextAttemptAt.asc().nullsfirst(),
            WhatsAppMessage.createdAt.asc(),
        )
        .limit(limit)
        .with_for_update(skip_locked=True)
    )
    msg_ids = list((await db.execute(stmt)).scalars().all())
    if not msg_ids:
        return []

    await db.execute(
        update(WhatsAppMessage)
        .where(WhatsAppMessage.id.in_(msg_ids))
        .values(
            status="SENDING",
            attempts=WhatsAppMessage.attempts + 1,
            nextAttemptAt=ref_now,
        )
    )
    await db.commit()
    return msg_ids


async def _prepare_server_bill(
    msg_id: UUID,
    factory: Callable[[], Any],
    ref_now: datetime,
) -> Optional[str]:
    """Make and upload the image of an offline bill.

    None means that the row is ready to send. Else it is the new status.
    """
    # These modules use this module, so import them here.
    from services.whatsapp import bills

    async with factory() as db:
        msg = (
            await db.execute(select(WhatsAppMessage).where(WhatsAppMessage.id == msg_id))
        ).scalars().first()
        if msg is None or msg.status != "SENDING":
            return "SKIPPED"
        gym_id, invoice_id, attempts = msg.gymId, msg.invoiceId, msg.attempts
        image_tries = int((msg.params or {}).get("_imageTries", 0))

    ready = None
    error: Optional[bills.BillNotSent] = None
    image_failed = False
    async with factory() as db:
        try:
            gym = (await db.execute(select(Gym).where(Gym.id == gym_id))).scalars().first()
            invoice = await bills.get_gym_invoice(db, gym_id, invoice_id)
            get_media = bills.server_image(factory, gym_id, invoice_id)
            ready = await bills.prepare_bill(db, gym, invoice, get_media, own_id=msg_id)
        except bills.BillNotSent as exc:
            error = exc
        except Exception as exc:
            # No personal data in the log: the error text can contain bill values.
            logger.error("Bill image failed for message %s: %s", msg_id, type(exc).__name__)
            image_failed = True

        # prepare_bill holds the lock on success, so write in the same transaction.
        if ready is None:
            await db.rollback()
        msg = (
            await db.execute(
                select(WhatsAppMessage)
                .where(WhatsAppMessage.id == msg_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
        ).scalars().first()
        if msg is None or msg.status != "SENDING":
            await db.commit()
            return "SKIPPED"

        if ready is not None:
            msg.connectionId = ready.conn_id
            msg.apiTemplateId = ready.api_tpl_id
            msg.memberId = ready.member_id
            msg.phone = ready.phone
            msg.costEstimate = ready.cost
            msg.params = {**ready.values, "_mediaId": ready.media_id, "imageSource": "SERVER"}
            msg.errorCode = None
            msg.errorMessage = None
            msg.attempts = 1  # The send has its own retries.
            await db.commit()
            return None

        retry_minutes = None
        if image_failed:
            image_tries += 1
            msg.params = {**(msg.params or {}), "_imageTries": image_tries}
            code, text = "IMAGE_FAILED", "The bill image could not be made. Share it from the phone."
            if image_tries <= 2:
                retry_minutes = RETRY_DELAYS_MINUTES[image_tries - 1]
        else:
            code, text = error.reason, error.message
            if code == "LOW_CREDITS":
                text = "Balance is too low. Recharge at Fast2SMS."
            if code == "SENDING_STOPPED":
                retry_minutes = 1
                msg.attempts = max(0, attempts - 1)
            elif code in ("BALANCE_UNKNOWN", "UPLOAD_FAILED") and attempts <= len(RETRY_DELAYS_MINUTES):
                retry_minutes = RETRY_DELAYS_MINUTES[attempts - 1]

        msg.errorCode = code
        msg.errorMessage = text
        if retry_minutes is None:
            msg.status = "FAILED"
            msg.failedAt = ref_now
        else:
            msg.status = "QUEUED"
            msg.nextAttemptAt = ref_now + timedelta(minutes=retry_minutes)
        await db.commit()
        return msg.status


async def process_claimed_message(
    msg_id: UUID,
    session_factory: Optional[Callable[[], Any]] = None,
    now: Optional[datetime] = None,
) -> str:
    """Send one claimed message outside any DB transaction and save the result."""
    factory = _get_session_factory(session_factory)
    ref_now = now or datetime.now(timezone.utc)

    # Phase 1: Read state in a short session and release the DB connection before HTTP calls.
    async with factory() as db:
        msg = (
            await db.execute(
                select(WhatsAppMessage).where(WhatsAppMessage.id == msg_id)
            )
        ).scalars().first()
        if msg is None or msg.status != "SENDING":
            return "SKIPPED"

        if await is_sending_stopped(db):
            msg.status = "QUEUED"
            msg.attempts = max(0, (msg.attempts or 1) - 1)
            msg.nextAttemptAt = ref_now + timedelta(minutes=1)
            await db.commit()
            return "PAUSED"

        conn = None
        if msg.connectionId is not None:
            conn = (
                await db.execute(
                    select(WhatsAppConnection).where(
                        WhatsAppConnection.id == msg.connectionId
                    )
                )
            ).scalars().first()

        needs_image = False
        if msg.kind == "BILL":
            params = msg.params or {}
            needs_image = params.get("imageSource") == "SERVER" and not params.get("_mediaId")
            stop = await bill_stop_reason(db, msg, conn, ref_now, prepared=not needs_image)
            if stop:
                status, reason = stop
                if _maybe_sent(msg):
                    status = "UNKNOWN"
                    reason = f"The send result is not known. {reason}"
                msg.status = status
                msg.errorMessage = reason
                if status == "FAILED":
                    msg.failedAt = ref_now
                await db.commit()
                return status

        if not needs_image and conn is None:
            msg.status = "FAILED"
            msg.failedAt = ref_now
            msg.errorMessage = "WhatsApp connection not found."
            await db.commit()
            return "FAILED"

        if not needs_image and conn.status != "CONNECTED":
            if msg.kind == "TEST":
                msg.status = "FAILED"
                msg.failedAt = ref_now
                msg.errorMessage = conn.lastError or "WhatsApp connection has an error."
            else:
                msg.status = "QUEUED"
                msg.nextAttemptAt = ref_now + timedelta(minutes=15)
            await db.commit()
            return msg.status

        send_ctx = None
        if not needs_image:
            api_tpl = None
            std_tpl = None
            if msg.apiTemplateId is not None:
                row = (
                    await db.execute(
                        select(WhatsAppApiTemplate, WhatsAppStandardTemplate)
                        .join(
                            WhatsAppStandardTemplate,
                            WhatsAppStandardTemplate.id == WhatsAppApiTemplate.standardTemplateId,
                        )
                        .where(WhatsAppApiTemplate.id == msg.apiTemplateId)
                    )
                ).first()
                if row:
                    api_tpl, std_tpl = row

            if api_tpl is None or std_tpl is None or api_tpl.status != "APPROVED":
                msg.status = "FAILED"
                msg.failedAt = ref_now
                msg.errorMessage = "Template is not approved."
                await db.commit()
                return "FAILED"

            try:
                api_key = decrypt_secret(conn.apiKeyEncrypted)
            except SecretDecryptionError:
                conn.status = "ERROR"
                conn.lastError = "Saved API key cannot be read. Enter your API key again."
                msg.status = "FAILED"
                msg.failedAt = ref_now
                msg.errorMessage = conn.lastError
                await db.commit()
                return "FAILED"

            params = dict(msg.params or {})
            send_ctx = {
                "provider_name": conn.provider,
                "api_key": api_key,
                "phone_number_id": conn.phoneNumberId,
                "to_phone": msg.phone,
                "template_name": std_tpl.name,
                "language": std_tpl.language,
                "header_type": std_tpl.headerType,
                "variables": list(std_tpl.variables or []),
                "params": params,
                "duplicate_key": str(msg.id),
                "connection_id": conn.id,
                "attempts": msg.attempts,
                "kind": msg.kind,
            }

    if send_ctx is None:
        result = await _prepare_server_bill(msg_id, factory, ref_now)
        if result is not None:
            return result
        # The row now has its image. Do all the normal checks again and send it.
        return await process_claimed_message(msg_id, session_factory=factory, now=ref_now)

    # Phase 2: Call provider outside any open transaction.
    provider_err: Optional[ProviderError] = None
    send_res = None
    try:
        provider = get_provider(send_ctx["provider_name"], send_ctx["api_key"])
        media_id: Optional[str] = None
        if send_ctx["header_type"] == "IMAGE":
            # A retry must send the same request, so keep the first media ID.
            media_id = send_ctx["params"].get("_mediaId")
        if send_ctx["header_type"] == "IMAGE" and not media_id:
            png_bytes = create_sample_bill_png()
            media_id = await provider.upload_media(
                send_ctx["phone_number_id"],
                png_bytes,
                "sample_bill.png",
            )
            async with factory() as db:
                await db.execute(
                    update(WhatsAppMessage)
                    .where(WhatsAppMessage.id == msg_id)
                    .values(params={**send_ctx["params"], "_mediaId": media_id})
                )
                await db.commit()
        components = build_send_components(
            send_ctx["variables"],
            send_ctx["params"],
            media_id=media_id,
        )
        send_res = await provider.send_template_message(
            phone_number_id=send_ctx["phone_number_id"],
            to_phone=send_ctx["to_phone"].lstrip("+"),
            template_name=send_ctx["template_name"],
            language=send_ctx["language"],
            components=components,
            duplicate_key=send_ctx["duplicate_key"],
        )
    except ProviderError as exc:
        provider_err = exc
    except Exception as exc:
        logger.exception("Unexpected WhatsApp send failure for message %s", msg_id)
        provider_err = ProviderError(
            "WORKER_ERROR",
            f"Unexpected send error ({type(exc).__name__}).",
            ProviderErrorKind.TEMPORARY,
        )

    # Phase 3: Save outcome in a new short transaction.
    async with factory() as db:
        msg = (
            await db.execute(
                select(WhatsAppMessage)
                .where(WhatsAppMessage.id == msg_id)
                .with_for_update()
            )
        ).scalars().first()
        if msg is None:
            return "MISSING"
        # Another worker can change the row during the send. Do not undo that.
        if send_res is None and msg.status != "SENDING":
            return msg.status
        if send_res is not None and msg.status in ("SENT", "DELIVERED", "READ"):
            return msg.status

        if send_res is not None:
            msg.status = send_res.status or "ACCEPTED"
            msg.requestId = send_res.request_id
            msg.wamid = send_res.wamid
            msg.errorCode = None
            msg.errorMessage = None
            if msg.status == "SENT" and msg.sentAt is None:
                msg.sentAt = ref_now
            await db.commit()
            return msg.status

        assert provider_err is not None
        kind = provider_err.kind
        maybe_sent = False
        if msg.kind == "BILL":
            maybe_sent = _maybe_sent(msg) or _is_ambiguous(provider_err.code)
            if maybe_sent:
                msg.params = {**(msg.params or {}), "_maybeSent": True}
        if kind == ProviderErrorKind.TEMPORARY:
            attempts = send_ctx["attempts"]
            if attempts <= len(RETRY_DELAYS_MINUTES):
                delay_min = RETRY_DELAYS_MINUTES[attempts - 1]
                msg.status = "QUEUED"
                msg.nextAttemptAt = ref_now + timedelta(minutes=delay_min)
                msg.errorCode = provider_err.code
                msg.errorMessage = provider_err.message
            else:
                msg.status = "FAILED"
                msg.failedAt = ref_now
                msg.errorCode = provider_err.code
                msg.errorMessage = provider_err.message
        elif kind in (
            ProviderErrorKind.AUTH,
            ProviderErrorKind.PERMISSION,
            ProviderErrorKind.BALANCE,
        ):
            friendly = friendly_provider_error(provider_err)
            conn = (
                await db.execute(
                    select(WhatsAppConnection).where(
                        WhatsAppConnection.id == send_ctx["connection_id"]
                    )
                )
            ).scalars().first()
            if conn is not None:
                conn.status = "ERROR"
                conn.lastError = friendly
                conn.lastCheckedAt = ref_now

            if send_ctx["kind"] in ("TEST", "BILL"):
                msg.status = "FAILED"
                msg.failedAt = ref_now
                msg.errorCode = provider_err.code
                msg.errorMessage = friendly
            else:
                msg.status = "QUEUED"
                msg.nextAttemptAt = ref_now + timedelta(minutes=15)
                msg.errorCode = provider_err.code
                msg.errorMessage = friendly
        elif kind == ProviderErrorKind.UNKNOWN:
            msg.status = "UNKNOWN"
            msg.errorCode = provider_err.code
            msg.errorMessage = provider_err.message
        else:
            msg.status = "FAILED"
            msg.failedAt = ref_now
            msg.errorCode = provider_err.code
            msg.errorMessage = provider_err.message

        # A FAILED bill can be sent again. Do not permit that when it can be at the provider.
        if maybe_sent and msg.status == "FAILED":
            msg.status = "UNKNOWN"
            msg.failedAt = None

        await db.commit()
        return msg.status


async def run_send_batch(
    session_factory: Optional[Callable[[], Any]] = None,
    *,
    now: Optional[datetime] = None,
    check_stale: bool = True,
) -> int:
    """Claim and send up to 10 due messages. One failure never stops others."""
    factory = _get_session_factory(session_factory)
    if check_stale:
        async with factory() as db:
            await requeue_stale_sending(db, now=now)

    # Claim one row at a time. A row that waits in SENDING for other rows
    # could look stale to the other worker, which then sends it too.
    processed = 0
    for _ in range(BATCH_LIMIT):
        async with factory() as db:
            if await is_sending_stopped(db):
                break
            msg_ids = await claim_due_messages(db, limit=1, now=now)
        if not msg_ids:
            break
        try:
            await process_claimed_message(msg_ids[0], session_factory=factory, now=now)
            processed += 1
        except Exception:
            logger.exception("Error processing WhatsAppMessage %s", msg_ids[0])
    return processed


async def refresh_pending_templates_job(
    session_factory: Optional[Callable[[], Any]] = None,
) -> int:
    """Refresh connections that have PENDING templates."""
    factory = _get_session_factory(session_factory)
    async with factory() as db:
        conn_ids = list(
            (
                await db.execute(
                    select(WhatsAppConnection.id)
                    .join(
                        WhatsAppApiTemplate,
                        WhatsAppApiTemplate.connectionId == WhatsAppConnection.id,
                    )
                    .where(
                        WhatsAppConnection.status == "CONNECTED",
                        WhatsAppApiTemplate.status == "PENDING",
                    )
                    .distinct()
                )
            )
            .scalars()
            .all()
        )

    updated = 0
    for cid in conn_ids:
        try:
            async with factory() as db:
                conn = (
                    await db.execute(
                        select(WhatsAppConnection).where(WhatsAppConnection.id == cid)
                    )
                ).scalars().first()
                if conn is not None:
                    updated += await refresh_connection_templates(db, conn)
        except Exception:
            logger.exception("Pending template refresh failed for connection %s", cid)
    return updated


async def refresh_all_templates_job(
    session_factory: Optional[Callable[[], Any]] = None,
) -> int:
    """Refresh all template statuses across connected accounts once per day."""
    factory = _get_session_factory(session_factory)
    async with factory() as db:
        conn_ids = list(
            (
                await db.execute(
                    select(WhatsAppConnection.id)
                    .join(
                        WhatsAppApiTemplate,
                        WhatsAppApiTemplate.connectionId == WhatsAppConnection.id,
                    )
                    .where(WhatsAppConnection.status == "CONNECTED")
                    .distinct()
                )
            )
            .scalars()
            .all()
        )

    updated = 0
    for cid in conn_ids:
        try:
            async with factory() as db:
                conn = (
                    await db.execute(
                        select(WhatsAppConnection).where(WhatsAppConnection.id == cid)
                    )
                ).scalars().first()
                if conn is not None:
                    updated += await refresh_connection_templates(db, conn)
        except Exception:
            logger.exception("Daily template refresh failed for connection %s", cid)
    return updated


async def check_stale_messages_job(
    session_factory: Optional[Callable[[], Any]] = None,
    now: Optional[datetime] = None,
) -> int:
    """Check ACCEPTED/SENT messages 1h to 48h old via provider report."""
    factory = _get_session_factory(session_factory)
    ref_now = now or datetime.now(timezone.utc)
    older_than = ref_now - timedelta(hours=1)
    newer_than = ref_now - timedelta(hours=48)

    async with factory() as db:
        rows = (
            await db.execute(
                select(WhatsAppMessage.id, WhatsAppMessage.connectionId)
                .where(
                    WhatsAppMessage.status.in_(("ACCEPTED", "SENT")),
                    WhatsAppMessage.requestId.is_not(None),
                    WhatsAppMessage.connectionId.is_not(None),
                    WhatsAppMessage.createdAt <= older_than,
                    WhatsAppMessage.createdAt >= newer_than,
                )
                .limit(200)
            )
        ).all()

    by_conn: dict[UUID, list[UUID]] = {}
    for msg_id, conn_id in rows:
        by_conn.setdefault(conn_id, []).append(msg_id)

    updated = 0
    for conn_id, msg_ids in by_conn.items():
        try:
            async with factory() as db:
                conn = (
                    await db.execute(
                        select(WhatsAppConnection).where(WhatsAppConnection.id == conn_id)
                    )
                ).scalars().first()
                if conn is None or conn.status != "CONNECTED":
                    continue
                provider = get_provider(conn.provider, decrypt_secret(conn.apiKeyEncrypted))
                pending = (
                    await db.execute(
                        select(WhatsAppMessage.id, WhatsAppMessage.requestId).where(
                            WhatsAppMessage.id.in_(msg_ids)
                        )
                    )
                ).all()

            # No database connection is in use during the provider calls.
            for msg_id, request_id in pending:
                try:
                    report = await provider.get_message_report(request_id)
                except ProviderError as err:
                    if err.kind in (ProviderErrorKind.INVALID, ProviderErrorKind.UNKNOWN):
                        continue
                    break  # The account or the network fails. Try the next account.
                async with factory() as db:
                    msg = (
                        await db.execute(
                            select(WhatsAppMessage)
                            .where(WhatsAppMessage.id == msg_id)
                            .with_for_update()
                        )
                    ).scalars().first()
                    if msg is None:
                        continue
                    changed = apply_status_update(
                        msg,
                        report.status if report.status != "UNKNOWN" else None,
                        wamid=report.wamid,
                        error_code=report.error_code,
                        error_message=report.error_message,
                        cost_actual=report.cost_actual,
                        now=ref_now,
                    )
                    if changed:
                        updated += 1
                        await db.commit()
        except Exception:
            logger.exception("Stale message report check failed for connection %s", conn_id)
    return updated


async def claim_job(db: AsyncSession, name: str, interval_seconds: int) -> bool:
    """Claim one periodic job with one atomic statement.

    The database runs behind a transaction pooler, so a session lock is not safe.
    """
    stmt = (
        pg_insert(PlatformSetting)
        .values(key=WHATSAPP_JOB_KEY_PREFIX + name, value={}, updatedAt=func.now())
        .on_conflict_do_update(
            index_elements=[PlatformSetting.key],
            set_={"updatedAt": func.now()},
            where=PlatformSetting.updatedAt < func.now() - timedelta(seconds=interval_seconds),
        )
        .returning(PlatformSetting.key)
    )
    claimed = (await db.execute(stmt)).scalar() is not None
    await db.commit()
    return claimed


async def run_periodic_job(
    name: str,
    interval_seconds: int,
    coro_fn: Callable[[], Any],
    session_factory: Optional[Callable[[], Any]] = None,
) -> bool:
    """Run `coro_fn` if no process ran this job in the last interval."""
    factory = _get_session_factory(session_factory)
    async with factory() as db:
        if not await claim_job(db, name, interval_seconds):
            return False
    await coro_fn()
    return True


async def whatsapp_worker_loop() -> None:
    """Background loop for sending queued messages and running periodic syncs."""
    jobs = (
        ("pending_templates", PENDING_TEMPLATE_INTERVAL_SECONDS, refresh_pending_templates_job),
        ("message_reports", STALE_MESSAGE_CHECK_INTERVAL_SECONDS, check_stale_messages_job),
        ("all_templates", ALL_TEMPLATE_INTERVAL_SECONDS, refresh_all_templates_job),
    )
    next_stale_check = 0.0
    next_job_check = 0.0
    loop = asyncio.get_running_loop()

    while True:
        try:
            now_mono = loop.time()
            check_stale = now_mono >= next_stale_check
            if check_stale:
                next_stale_check = now_mono + 60.0

            await run_send_batch(check_stale=check_stale)

            if now_mono >= next_job_check:
                next_job_check = now_mono + JOB_CHECK_SECONDS
                for name, interval, job in jobs:
                    await run_periodic_job(name, interval, job)
        except asyncio.CancelledError:
            break
        except Exception as exc:
            logger.error("WhatsApp worker iteration failed (non-fatal): %s", type(exc).__name__)

        try:
            await asyncio.sleep(POLL_INTERVAL_SECONDS)
        except asyncio.CancelledError:
            break
