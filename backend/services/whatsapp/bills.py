"""Automatic WhatsApp bills: readiness, checks before a send, queue and status.

The save of a bill never calls this module. The app makes the bill image after the
save and posts it. The server stores no image file.
"""

import asyncio
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
import re
from functools import partial
import json
import logging
from typing import Any, Awaitable, Callable, Mapping, Optional
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

from sqlalchemy import and_, func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.orm import selectinload

import core.database as core_database
from core.bill_gst import detect_invoice_type
from core.gym_settings_defaults import effective_setting
from core.secret_crypto import SecretDecryptionError, decrypt_secret
from models import (
    Branch,
    Gym,
    GymSettings,
    Invoice,
    Member,
    PaymentEvent,
    WhatsAppApiTemplate,
    WhatsAppConnection,
    WhatsAppMessage,
    WhatsAppRate,
    WhatsAppStandardTemplate,
)
from services.whatsapp.provider import ProviderError, WhatsAppProvider, get_provider
from services.whatsapp.service import (
    friendly_provider_error,
    is_wallet_error,
    needs_first_recharge,
    WALLET_FIRST_RECHARGE_TEXT,
    normalize_indian_phone,
)
from services.whatsapp.template_rules import clean_param_value
from services.whatsapp.worker import is_sending_stopped

logger = logging.getLogger(__name__)

MAX_IMAGE_BYTES = 5 * 1024 * 1024
BALANCE_TIMEOUT_SECONDS = 8
# An older bill is not sent. An offline bill gets its createdAt at the sync.
MAX_BILL_AGE = timedelta(hours=72)

BILL_USES = ("ADMISSION", "RE_ADMISSION", "RENEWAL", "PROTEIN")
_USE_BY_INVOICE_TYPE = {
    "Admission": "ADMISSION",
    "Re-Admission": "RE_ADMISSION",
    "Renewal": "RENEWAL",
    "Protein": "PROTEIN",
}
# A new send is permitted only after a message with one of these statuses.
_RESEND_STATUSES = ("FAILED", "CANCELLED")
# Used only when the superadmin rate table has no row. Same values as migration 019.
_FALLBACK_COST = {"UTILITY": Decimal("0.25"), "MARKETING": Decimal("0.95")}

REASONS = {
    "RECHARGE_NEEDED": WALLET_FIRST_RECHARGE_TEXT,
    "OLD_BILL": "This bill is old. Share it from the phone.",
    "MODE_MANUAL": "WhatsApp send mode is Manual. Share the bill from your phone.",
    "NOT_CONNECTED": "WhatsApp is not connected. Check Settings > WhatsApp.",
    "TEMPLATE_NOT_APPROVED": "The WhatsApp template for this bill type is not approved.",
    "NO_PHONE": "This customer has no valid Indian mobile number.",
    "LOW_CREDITS": "WhatsApp credits are low. Recharge at Fast2SMS.",
    "BALANCE_UNKNOWN": "Could not check the WhatsApp balance. Share the bill from your phone.",
    "DAILY_LIMIT": "The daily WhatsApp limit is reached. Share the bill from your phone.",
    "SENDING_STOPPED": "WhatsApp sending is stopped for now. Share the bill from your phone.",
    "UPLOAD_FAILED": "Could not upload the bill image. Try again.",
    "MARKETING_TEMPLATE": "Meta changed this template to Marketing. It is not sent automatically.",
}

_STATUS_TEXT = {
    "QUEUED": "WhatsApp: sending.",
    "SENDING": "WhatsApp: sending.",
    "ACCEPTED": "WhatsApp: sending.",
    "SENT": "WhatsApp: sent.",
    "DELIVERED": "WhatsApp: delivered.",
    "READ": "WhatsApp: read.",
    "FAILED": "WhatsApp: failed.",
    "CANCELLED": "WhatsApp: not sent.",
    "UNKNOWN": "WhatsApp: the result is not known. Check the chat before you send again.",
}


def detect_image_type(data: bytes) -> Optional[tuple[str, str]]:
    """Return (mime type, file name) from the file bytes, or None."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png", "bill.png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg", "bill.jpg"
    return None


def is_marketing_change(api_tpl: WhatsAppApiTemplate, std_tpl: WhatsAppStandardTemplate) -> bool:
    """True when the provider moved a Utility template to Marketing."""
    return (api_tpl.category or "").upper() == "MARKETING" and std_tpl.category != "MARKETING"


async def _get_settings(db: AsyncSession, gym_id: UUID) -> Optional[GymSettings]:
    return (
        await db.execute(
            select(GymSettings)
            .where(GymSettings.gymId == gym_id)
            .execution_options(populate_existing=True)
        )
    ).scalars().first()


async def _get_connection(
    db: AsyncSession, gym_id: UUID, lock: bool = False
) -> Optional[WhatsAppConnection]:
    stmt = (
        select(WhatsAppConnection)
        .where(WhatsAppConnection.gymId == gym_id)
        .execution_options(populate_existing=True)
    )
    if lock:
        stmt = stmt.with_for_update(key_share=True)
    return (await db.execute(stmt)).scalars().first()


async def _approved_templates(db: AsyncSession, connection_id: UUID) -> list[tuple]:
    """Approved image bill templates of one connection, newest version first."""
    return list(
        (
            await db.execute(
                select(WhatsAppApiTemplate, WhatsAppStandardTemplate)
                .join(
                    WhatsAppStandardTemplate,
                    WhatsAppStandardTemplate.id == WhatsAppApiTemplate.standardTemplateId,
                )
                .where(
                    WhatsAppApiTemplate.connectionId == connection_id,
                    WhatsAppApiTemplate.status == "APPROVED",
                    WhatsAppStandardTemplate.isPublished == True,
                    WhatsAppStandardTemplate.headerType == "IMAGE",
                    WhatsAppStandardTemplate.use.in_(BILL_USES),
                )
                .order_by(WhatsAppStandardTemplate.version.desc())
            )
        ).all()
    )


async def auto_readiness(
    db: AsyncSession, gym_id: UUID
) -> tuple[Optional[WhatsAppConnection], list[str], list[str]]:
    """Return (connection, missing texts, approved bill uses) for the Automatic mode."""
    conn = await _get_connection(db, gym_id)
    missing: list[str] = []
    uses: list[str] = []
    if conn is None:
        missing.append("Connect your WhatsApp account in Settings > WhatsApp.")
    else:
        # An empty wallet (416) is not a setup problem. It shows as a low balance.
        if needs_first_recharge(conn):
            missing.append(WALLET_FIRST_RECHARGE_TEXT)
        elif conn.status != "CONNECTED" and not is_wallet_error(conn):
            missing.append("Your WhatsApp connection has an error. Check it in Settings > WhatsApp.")
        approved = await _approved_templates(db, conn.id)
        usable = {std.use for api, std in approved if not is_marketing_change(api, std)}
        uses = [use for use in BILL_USES if use in usable]
        if approved and not uses:
            missing.append(
                "Meta changed your bill templates to Marketing. They are not sent automatically."
            )
            return conn, missing, uses
    if not uses:
        missing.append(
            "Get at least one bill template approved (admission, re-admission, renewal or protein)."
        )
    return conn, missing, uses


async def _pending_rows(
    db: AsyncSession, connection_id: UUID, since: Optional[datetime] = None
) -> dict[UUID, Decimal]:
    """Cost estimate of each message that is not sent yet.

    With ``since``, also the messages queued after that time: the balance can miss them.
    """
    condition = WhatsAppMessage.status.in_(("QUEUED", "SENDING"))
    if since is not None:
        condition = or_(
            condition,
            and_(
                WhatsAppMessage.createdAt >= since,
                WhatsAppMessage.status.not_in(_RESEND_STATUSES),
            ),
        )
    rows = await db.execute(
        select(WhatsAppMessage.id, WhatsAppMessage.costEstimate).where(
            WhatsAppMessage.connectionId == connection_id, condition
        )
    )
    return {row.id: Decimal(str(row.costEstimate or 0)) for row in rows}


async def _category_cost(db: AsyncSession, provider: str, category: str) -> Decimal:
    cost = (
        await db.execute(
            select(WhatsAppRate.cost).where(
                WhatsAppRate.provider == provider,
                WhatsAppRate.category == category,
            )
        )
    ).scalar()
    if cost is None:
        cost = _FALLBACK_COST.get(category, _FALLBACK_COST["MARKETING"])
    return cost


async def _daily_limit_reached(
    db: AsyncSession, conn: WhatsAppConnection, own_id: Optional[UUID] = None
) -> bool:
    since = datetime.now(timezone.utc) - timedelta(hours=24)
    count = (
        await db.execute(
            select(func.count(WhatsAppMessage.id)).where(
                WhatsAppMessage.connectionId == conn.id,
                WhatsAppMessage.createdAt >= since,
                WhatsAppMessage.status.not_in(_RESEND_STATUSES),
                # An offline bill that the server did not prepare yet does not count.
                ~and_(
                    WhatsAppMessage.apiTemplateId.is_(None),
                    WhatsAppMessage.status.in_(("QUEUED", "SENDING")),
                ),
                WhatsAppMessage.id.is_distinct_from(own_id),
            )
        )
    ).scalar()
    return int(count or 0) >= int(conn.dailyLimit or 0)


def _low_limit(settings: Optional[GymSettings]) -> Decimal:
    return Decimal(str(effective_setting(settings, "whatsappLowBalance")))


async def balance_view(
    db: AsyncSession, gym_id: UUID, conn: Optional[WhatsAppConnection] = None
) -> dict[str, Any]:
    """Saved balance and low balance flag. No provider call."""
    if conn is None:
        conn = await _get_connection(db, gym_id)
    limit = _low_limit(await _get_settings(db, gym_id))
    balance = conn.balance if conn is not None else None
    low = conn is not None and is_wallet_error(conn)
    if not low and balance is not None:
        low = balance - sum((await _pending_rows(db, conn.id)).values()) <= limit
    return {
        "balance": float(balance) if balance is not None else None,
        "lowBalance": low,
        "lowBalanceLimit": float(limit),
    }


async def auto_status(db: AsyncSession, gym_id: UUID) -> dict[str, Any]:
    conn, missing, uses = await auto_readiness(db, gym_id)
    if await is_sending_stopped(db):
        missing.append("WhatsApp sending is stopped by EZTRACK for now.")
    settings = await _get_settings(db, gym_id)
    return {
        "mode": effective_setting(settings, "whatsappSendMode"),
        "ready": not missing,
        "missing": missing,
        "approvedUses": uses,
        **await balance_view(db, gym_id, conn),
    }


async def get_gym_invoice(db: AsyncSession, gym_id: UUID, invoice_id: UUID) -> Optional[Invoice]:
    return (
        await db.execute(
            select(Invoice)
            .options(selectinload(Invoice.lineItems))
            .where(
                Invoice.id == invoice_id,
                Invoice.gymId == gym_id,
                Invoice.isDeleted.isnot(True),
            )
        )
    ).scalars().first()


async def _bill_messages(db: AsyncSession, gym_id: UUID, invoice_id: UUID) -> list[WhatsAppMessage]:
    """Messages of one bill, newest first."""
    return list(
        (
            await db.execute(
                select(WhatsAppMessage)
                .where(
                    WhatsAppMessage.gymId == gym_id,
                    WhatsAppMessage.invoiceId == invoice_id,
                    WhatsAppMessage.kind == "BILL",
                )
                .order_by(WhatsAppMessage.createdAt.desc())
                .execution_options(populate_existing=True)
            )
        ).scalars().all()
    )


def _active_message(messages: list[WhatsAppMessage]) -> Optional[WhatsAppMessage]:
    return next((m for m in messages if m.status not in _RESEND_STATUSES), None)


# ─── Template values ─────────────────────────────────────────────────────────
# The meaning of each value is the same as in the manual share of the web app
# (frontend/src/webapp/utils/whatsappShare.js, renderTemplate).


def _money(value: Decimal) -> str:
    text = format(value.quantize(Decimal("0.01")), "f")
    return text.rstrip("0").rstrip(".")


def _date_text(value: Optional[date]) -> str:
    return value.strftime("%d/%m/%Y") if value else ""


def _today(timezone_name: str) -> date:
    try:
        zone = ZoneInfo(timezone_name)
    except Exception:
        # No time zone data, or a wrong name: use India time.
        zone = timezone(timedelta(hours=5, minutes=30))
    return datetime.now(zone).date()


async def _bill_values(
    db: AsyncSession,
    gym: Gym,
    invoice: Invoice,
    member: Optional[Member],
    settings: Optional[GymSettings],
) -> dict[str, str]:
    branch = None
    branch_query = select(Branch).where(Branch.gymId == gym.id, Branch.isDeleted.isnot(True))
    if invoice.branchId:
        branch = (
            await db.execute(branch_query.where(Branch.id == invoice.branchId))
        ).scalars().first()
    if branch is None:
        branch = (
            await db.execute(
                branch_query.order_by(Branch.isDefault.desc(), Branch.createdAt.asc()).limit(1)
            )
        ).scalars().first()

    branch_name = (branch.displayName or branch.name) if branch else ""
    gym_name = branch_name or gym.gymname or "Gym"
    gym_phone = ""
    if branch:
        gym_phone = (branch.phone or "").strip() or (branch.whatsapp or "").strip()

    total = Decimal(str(invoice.total or 0))
    paid = Decimal(str(invoice.paidAmount or 0))
    today = _today(effective_setting(settings, "timezone"))

    expiry = None
    if member is not None:
        expiry = member.NextDuedate
    days_left = str(max(0, (expiry - today).days)) if expiry else ""

    values = {
        "customerName": invoice.customerName or (member.Name if member else "") or "Member",
        # Title case, as in the web share.
        "gymName": re.sub(r"\b\w", lambda m: m.group(0).upper(), gym_name, flags=re.ASCII),
        "receiptNumber": effective_setting(settings, "invoicePrefix") + str(invoice.id)[:8].upper(),
        "total": _money(total),
        "paidAmount": _money(paid),
        "balance": _money(max(total - paid, Decimal("0"))),
        "expiryDate": _date_text(expiry),
        "daysLeft": days_left,
        "gymPhone": gym_phone or "the gym",
        "planType": member.PlanType if member else "",
        "planPeriod": member.PlanPeriod if member else "",
        "date": _date_text(invoice.invoiceDate or today),
        "paymentMode": invoice.paymentMode or "CASH",
        "branchName": branch_name or gym_name,
    }
    return {key: clean_param_value(value) for key, value in values.items()}


def _bill_phone(invoice: Invoice, member: Optional[Member]) -> Optional[str]:
    if invoice.memberId:
        candidates = (member.Whatsapp, member.Mobile) if member else ()
    else:
        candidates = (invoice.customerPhone,)
    for raw in candidates:
        try:
            return normalize_indian_phone(raw)
        except ValueError:
            continue
    return None


# ─── Send ────────────────────────────────────────────────────────────────────


def _result(
    status: str,
    balance: dict[str, Any],
    *,
    reason: Optional[str] = None,
    message: Optional[str] = None,
    message_id: Optional[UUID] = None,
) -> dict[str, Any]:
    return {
        "status": status,
        "reasonCode": reason,
        "message": message or (REASONS[reason] if reason else _STATUS_TEXT["QUEUED"]),
        "messageId": str(message_id) if message_id else None,
        **balance,
    }


def _already_sent(balance: dict[str, Any], msg: WhatsAppMessage) -> dict[str, Any]:
    return _result(
        "ALREADY_SENT",
        balance,
        message="This bill is already sent or is in the queue.",
        message_id=msg.id,
    )


async def _is_old_bill(db: AsyncSession, invoice: Invoice) -> bool:
    """True for a bill older than 72 hours, or a bill from the bulk invoice import.

    An unpaid import row with its own invoiceType has no mark, so only its age counts.
    """
    if invoice.createdAt and invoice.createdAt < datetime.now(timezone.utc) - MAX_BILL_AGE:
        return True
    if (invoice.editReason or "").strip() == "Bulk Import":
        return True
    imported = await db.execute(
        select(PaymentEvent.id)
        .where(PaymentEvent.invoiceId == invoice.id, PaymentEvent.notes == "Bulk import")
        .limit(1)
    )
    return imported.first() is not None


# ─── Bill image ──────────────────────────────────────────────────────────────
# The checks and the queue only need a function that gives the media ID.

MediaSource = Callable[[WhatsAppProvider, str], Awaitable[str]]


async def _upload_image(
    image: bytes,
    image_type: tuple[str, str],
    provider: WhatsAppProvider,
    phone_number_id: str,
) -> str:
    mime_type, file_name = image_type
    return await provider.upload_media(phone_number_id, image, file_name, mime_type)


def uploaded_image(image: bytes, image_type: tuple[str, str]) -> MediaSource:
    """Media source for an image that the app made."""
    return partial(_upload_image, image, image_type)


class BillImageError(Exception):
    """The server could not make the bill image."""


def server_image(factory: Callable[[], Any], gym_id: UUID, invoice_id: UUID) -> MediaSource:
    """Media source for an offline bill: the server makes the image and uploads it."""

    async def get_media(provider: WhatsAppProvider, phone_number_id: str) -> str:
        from services.bill_image import (
            fetch_bill_images,
            load_bill_image_data,
            render_bill_png,
        )

        async with factory() as db:
            data = await load_bill_image_data(db, gym_id, invoice_id)
        if data is None:
            raise BillImageError("No bill data.")
        data = await fetch_bill_images(data)
        image = await asyncio.to_thread(render_bill_png, data)
        image_type = detect_image_type(image)
        if image_type is None or len(image) > MAX_IMAGE_BYTES:
            raise BillImageError("Bad bill image.")
        return await _upload_image(image, image_type, provider, phone_number_id)

    return get_media


# ─── Checks and queue ────────────────────────────────────────────────────────


class BillNotSent(Exception):
    """A check refused the send. The reason is a key of REASONS."""

    def __init__(self, reason: str, message: Optional[str] = None):
        self.reason = reason
        self.message = message or REASONS[reason]
        super().__init__(self.message)


@dataclass
class ReadyBill:
    """All values of a bill message that passed the checks."""

    conn_id: UUID
    api_tpl_id: UUID
    member_id: Optional[UUID]
    phone: str
    values: dict[str, str]
    cost: Decimal
    media_id: str
    balance: Decimal
    available: Decimal


async def prepare_bill(
    db: AsyncSession,
    gym: Gym,
    invoice: Invoice,
    get_media: MediaSource,
    own_id: Optional[UUID] = None,
) -> ReadyBill:
    """Do all checks and get the media ID. The app route and the worker use this.

    Raises BillNotSent. On success the lock on the connection row is held: the
    caller writes the message row and commits. No database transaction stays open
    during a provider call. ``own_id`` is a queued row of this bill.
    """
    gym_id = gym.id

    # Cheap checks first.
    settings = await _get_settings(db, gym_id)
    if effective_setting(settings, "whatsappSendMode") != "AUTO":
        raise BillNotSent("MODE_MANUAL")
    if await is_sending_stopped(db):
        raise BillNotSent("SENDING_STOPPED")
    conn = await _get_connection(db, gym_id)
    if conn is None:
        raise BillNotSent("NOT_CONNECTED")
    # With an empty wallet, the fresh balance call below shows a recharge.
    if conn.status != "CONNECTED" and not is_wallet_error(conn):
        detail = f"{conn.lastError} " if conn.lastError else ""
        raise BillNotSent(
            "NOT_CONNECTED",
            f"WhatsApp is not connected. {detail}Select Check again in Settings > WhatsApp.",
        )

    first_item = invoice.lineItems[0].description if invoice.lineItems else None
    invoice_type = detect_invoice_type(
        invoice.editReason,
        first_item,
        has_protein_stock=any(li.proteinStockId for li in invoice.lineItems),
    )
    use = _USE_BY_INVOICE_TYPE.get(invoice_type)
    approved = [row for row in await _approved_templates(db, conn.id) if row[1].use == use]
    if not approved:
        raise BillNotSent("TEMPLATE_NOT_APPROVED")
    chosen = next((row for row in approved if not is_marketing_change(*row)), None)
    if chosen is None:
        raise BillNotSent("MARKETING_TEMPLATE")
    api_tpl, std_tpl = chosen

    member = None
    if invoice.memberId:
        member = (
            await db.execute(
                select(Member).where(Member.id == invoice.memberId, Member.gymId == gym_id)
            )
        ).scalars().first()
    phone = _bill_phone(invoice, member)
    if phone is None:
        raise BillNotSent("NO_PHONE")
    if await _daily_limit_reached(db, conn, own_id):
        raise BillNotSent("DAILY_LIMIT")

    cost = await _category_cost(db, conn.provider, api_tpl.category or std_tpl.category)
    values = await _bill_values(db, gym, invoice, member, settings)

    # Plain values for use after the commit.
    member_id = member.id if member else None
    api_tpl_id = api_tpl.id
    conn_id, provider_name, phone_number_id = conn.id, conn.provider, conn.phoneNumberId
    try:
        api_key = decrypt_secret(conn.apiKeyEncrypted)
    except SecretDecryptionError:
        raise BillNotSent(
            "NOT_CONNECTED", "Saved API key cannot be read. Enter your API key again."
        )
    # Read the pending messages before the balance call. The worker can send one during it.
    started = (await db.execute(select(func.now()))).scalar()
    before = await _pending_rows(db, conn_id)
    recharge_needed = needs_first_recharge(conn)
    await db.commit()  # Do not hold a database connection during provider calls.

    try:
        provider = get_provider(provider_name, api_key)
        fresh = await asyncio.wait_for(provider.get_balance(), BALANCE_TIMEOUT_SECONDS)
    except (ProviderError, asyncio.TimeoutError):
        raise BillNotSent("RECHARGE_NEEDED" if recharge_needed else "BALANCE_UNKNOWN")

    async def available_now() -> Decimal:
        pending = {**before, **await _pending_rows(db, conn_id, started)}
        pending.pop(own_id, None)
        return fresh.balance - sum(pending.values())

    conn = await _get_connection(db, gym_id)
    if conn is None or conn.id != conn_id:
        raise BillNotSent("NOT_CONNECTED")
    if needs_first_recharge(conn):
        # The saved balance stays as it was at the error. Only a higher balance shows a recharge.
        if conn.balance is None or fresh.balance <= conn.balance:
            conn.balance = fresh.balance if conn.balance is None else conn.balance
            await db.commit()
            raise BillNotSent("RECHARGE_NEEDED")
        conn.status = "CONNECTED"
        conn.lastError = None
    conn.balance = fresh.balance
    available = await available_now()
    if available >= cost and is_wallet_error(conn):
        conn.status = "CONNECTED"
        conn.lastError = None
    connected = conn.status == "CONNECTED" or is_wallet_error(conn)
    await db.commit()
    if not connected:
        raise BillNotSent("NOT_CONNECTED")
    if available < cost:
        raise BillNotSent("LOW_CREDITS")

    try:
        media_id = await get_media(provider, phone_number_id)
    except ProviderError as err:
        raise BillNotSent(
            "UPLOAD_FAILED", f"{REASONS['UPLOAD_FAILED']} {friendly_provider_error(err)}"
        )

    # The lock on the connection row puts two requests of one gym in a sequence.
    conn = await _get_connection(db, gym_id, lock=True)
    if conn is None or conn.id != conn_id or conn.phoneNumberId != phone_number_id:
        await db.commit()
        raise BillNotSent("NOT_CONNECTED")
    available = await available_now()
    limit_reached = await _daily_limit_reached(db, conn, own_id)
    if available < cost or limit_reached:
        await db.commit()
        raise BillNotSent("DAILY_LIMIT" if limit_reached else "LOW_CREDITS")

    return ReadyBill(
        conn_id=conn_id,
        api_tpl_id=api_tpl_id,
        member_id=member_id,
        phone=phone,
        values=values,
        cost=cost,
        media_id=media_id,
        balance=fresh.balance,
        available=available,
    )


async def queue_bill_message(
    db: AsyncSession,
    gym: Gym,
    invoice: Invoice,
    get_media: MediaSource,
    created_by: Optional[str],
) -> dict[str, Any]:
    """Queue one bill message for the app route."""
    gym_id, invoice_id = gym.id, invoice.id

    async def not_sent(error: BillNotSent) -> dict[str, Any]:
        view = await balance_view(db, gym_id)
        if error.reason == "LOW_CREDITS":
            view["lowBalance"] = True
        return _result("NOT_SENT", view, reason=error.reason, message=error.message)

    messages = await _bill_messages(db, gym_id, invoice_id)
    existing = _active_message(messages)
    if existing is not None:
        view = await balance_view(db, gym_id)
        if (existing.params or {}).get("imageSource") != "SERVER":
            return _already_sent(view, existing)
        # The server handles an offline bill. The app does not send it a second time.
        # A failed or cancelled server row does not block the app.
        return _result(
            "ALREADY_SENT",
            view,
            message="The server sends this bill. See Settings > WhatsApp > Messages.",
            message_id=existing.id,
        )

    try:
        if await _is_old_bill(db, invoice):
            raise BillNotSent("OLD_BILL")
        ready = await prepare_bill(db, gym, invoice, get_media)
    except BillNotSent as error:
        return await not_sent(error)

    messages = await _bill_messages(db, gym_id, invoice_id)
    existing = _active_message(messages)
    if existing is not None:
        view = await balance_view(db, gym_id)
        result = _already_sent(view, existing)
        await db.commit()
        return result

    msg = WhatsAppMessage(
        id=uuid4(),
        connectionId=ready.conn_id,
        gymId=gym_id,
        memberId=ready.member_id,
        invoiceId=invoice_id,
        apiTemplateId=ready.api_tpl_id,
        kind="BILL",
        phone=ready.phone,
        params={**ready.values, "_mediaId": ready.media_id},
        status="QUEUED",
        dedupeKey=f"bill:{invoice_id}:{len(messages) + 1}",
        attempts=0,
        nextAttemptAt=datetime.now(timezone.utc),
        costEstimate=ready.cost,
        createdBy=created_by,
    )
    msg_id = msg.id
    limit = _low_limit(await _get_settings(db, gym_id))
    db.add(msg)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        existing = _active_message(await _bill_messages(db, gym_id, invoice_id))
        if existing is None:
            raise
        return _already_sent(await balance_view(db, gym_id), existing)

    return _result(
        "QUEUED",
        {
            "balance": float(ready.balance),
            "lowBalance": ready.available - ready.cost <= limit,
            "lowBalanceLimit": float(limit),
        },
        message_id=msg_id,
    )


# ─── Offline bills ───────────────────────────────────────────────────────────
# The phone saved the bill without internet. The server makes the image and sends.

OFFLINE_HEADER = "X-EZ-Offline-Bill"
# Seconds from the save on the phone to this request. The phone clock alone measures it.
OFFLINE_AGE_HEADER = "X-EZ-Offline-Age"
MAX_OFFLINE_AGE = timedelta(hours=48)
# Path of a bill route -> key of the invoice ID in its reply.
_REPLY_ID_KEY = {
    "/api/members": "createdInvoiceId",
    "/api/members/renewal": "createdInvoiceId",
    "/api/members/re-admission": "createdInvoiceId",
    "/api/invoices": "id",
}


def _too_old(age: Optional[str]) -> bool:
    """True when the phone saved the bill more than 48 hours ago. A bad value is new."""
    try:
        return int(age or "") > MAX_OFFLINE_AGE.total_seconds()
    except ValueError:
        return False


async def _add_server_row(
    db: AsyncSession,
    gym_id: UUID,
    invoice_id: UUID,
    age: Optional[str],
    created_by: Optional[str],
) -> None:
    """Add the row that the worker completes. The caller commits."""
    if effective_setting(await _get_settings(db, gym_id), "whatsappSendMode") != "AUTO":
        return
    invoice = (
        await db.execute(
            select(Invoice.total, Invoice.memberId).where(
                Invoice.id == invoice_id,
                Invoice.gymId == gym_id,
                Invoice.isDeleted.isnot(True),
            )
        )
    ).first()
    if invoice is None or not invoice.total or invoice.total <= 0:
        return
    if await _bill_messages(db, gym_id, invoice_id):
        return
    conn = await _get_connection(db, gym_id)
    old = _too_old(age)
    db.add(
        WhatsAppMessage(
            id=uuid4(),
            connectionId=conn.id if conn else None,
            gymId=gym_id,
            memberId=invoice.memberId,
            invoiceId=invoice_id,
            kind="BILL",
            phone="",
            params={"imageSource": "SERVER"},
            status="CANCELLED" if old else "QUEUED",
            errorMessage=(
                "The bill is more than 48 hours old. Share it from the phone." if old else None
            ),
            dedupeKey=f"bill:{invoice_id}:1",
            attempts=0,
            nextAttemptAt=datetime.now(timezone.utc),
            createdBy=created_by,
        )
    )
    await db.flush()


async def add_offline_bill_message(
    db: AsyncSession,
    headers: Mapping[str, str],
    gym_id: UUID,
    invoice_id: Any,
    created_by: Optional[str],
) -> None:
    """Queue an offline bill in the transaction of the bill. It never fails the save."""
    if headers.get(OFFLINE_HEADER) != "1" or not invoice_id:
        return
    await db.flush()  # The bill itself. An error here is an error of the save.
    try:
        async with db.begin_nested():
            await _add_server_row(
                db, gym_id, UUID(str(invoice_id)), headers.get(OFFLINE_AGE_HEADER), created_by
            )
    except Exception as exc:
        logger.error("Could not queue an offline bill: %s", type(exc).__name__)


async def add_offline_bill_for_replay(
    headers: Mapping[str, str], gym_id: UUID, path: str, reply: Optional[str]
) -> None:
    """A stored reply goes out again, now from the outbox of the phone.

    The first save had no offline header, and the phone did not get its reply.
    """
    key = _REPLY_ID_KEY.get(path.rstrip("/"))
    if headers.get(OFFLINE_HEADER) != "1" or key is None:
        return
    try:
        invoice_id = json.loads(reply or "").get(key)
        if not invoice_id:
            return
        async with core_database.AsyncSessionLocal() as db:
            await _add_server_row(
                db, gym_id, UUID(str(invoice_id)), headers.get(OFFLINE_AGE_HEADER), None
            )
            await db.commit()
    except Exception as exc:
        # Also the unique key, when two requests come at the same time.
        logger.warning("Could not queue a replayed offline bill: %s", type(exc).__name__)


async def bill_status(db: AsyncSession, gym_id: UUID, invoice_id: UUID) -> dict[str, Any]:
    messages = await _bill_messages(db, gym_id, invoice_id)
    view = await balance_view(db, gym_id)
    if not messages:
        return {"status": "NONE", "message": "This bill was not sent on WhatsApp.", **view}
    msg = messages[0]
    text = _STATUS_TEXT.get(msg.status, _STATUS_TEXT["UNKNOWN"])
    if msg.status in ("FAILED", "CANCELLED") and msg.errorMessage:
        text = f"{text} {msg.errorMessage}"
    return {"status": msg.status, "message": text, **view}
