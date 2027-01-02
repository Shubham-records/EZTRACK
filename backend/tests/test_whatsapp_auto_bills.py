"""Automatic WhatsApp bills: settings, send checks, queue, worker, status and migration."""

import asyncio
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
import importlib.util
import sys
import types
from pathlib import Path
from uuid import UUID, uuid4

from alembic.migration import MigrationContext
from alembic.operations import Operations
import pytest
from httpx import AsyncClient
from sqlalchemy import inspect, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext
from core.gym_access import invalidate_gym_access_cache
from models import (
    Gym,
    GymSettings,
    GymSubscription,
    Invoice,
    InvoiceLineItem,
    Member,
    PaymentEvent,
    ProteinStock,
    WhatsAppApiTemplate,
    WhatsAppConnection,
    WhatsAppMessage,
    WhatsAppStandardTemplate,
)
from services.gym_purge import purge_gym_data
from services.whatsapp.fake import FakeProvider
from services.whatsapp.provider import ProviderError, ProviderErrorKind
from services.whatsapp.worker import run_send_batch
from test_whatsapp_provider import (  # noqa: F401 — fixtures
    _create_and_publish,
    _make_session_factory,
    _seed_rates,
    reset_fake_provider,
    sa_headers,
)

PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 64
JPEG = b"\xff\xd8\xff" + b"0" * 64
API_KEY = "live_secret_key_8899"
REASON_TYPES = {
    "ADMISSION": "New Admission",
    "RE_ADMISSION": "Re-Admission",
    "RENEWAL": "Renewal",
    "PROTEIN": "Protein",
}
BODY = (
    "Hi {customerName}, bill {receiptNumber} from {gymName}. Total {total}, paid {paidAmount}, "
    "due {balance}. Ends {expiryDate}, {daysLeft} days. Call {gymPhone} for {planType} "
    "plan {planPeriod} on {date} by {paymentMode} at {branchName}. Thank you."
)


@pytest.fixture
async def ready(client: AsyncClient, gym_a: GymContext, sa_headers, db_session: AsyncSession):
    """Gym A: connected, all four bill templates approved, mode AUTO."""
    await _seed_rates(db_session)
    names = ("customerName receiptNumber gymName total paidAmount balance expiryDate daysLeft "
             "gymPhone planType planPeriod date paymentMode branchName").split()
    for use in REASON_TYPES:
        await _create_and_publish(
            client, sa_headers, use=use, body=BODY, header_type="IMAGE",
            samples={name: "x" for name in names},
        )
    r = await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": API_KEY, "phoneNumberId": "pn_fake_1"},
        headers=gym_a.owner_headers,
    )
    assert r.status_code == 200, r.text
    r = await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)
    assert r.status_code == 200, r.text
    await db_session.execute(update(WhatsAppApiTemplate).values(status="APPROVED"))
    await db_session.commit()
    r = await _put(client, gym_a.owner_headers, whatsappSendMode="AUTO")
    assert r.status_code == 200, r.text
    return gym_a


async def _put(client, headers, **body):
    return await client.put("/api/settings", json=body, headers=headers)


async def _bill(
    db: AsyncSession, gym: GymContext, use: str = "ADMISSION", *,
    whatsapp="+919876543210", mobile="+919123456780", member: bool = True, phone=None,
) -> str:
    member_id = None
    if member:
        member_id = uuid4()
        db.add(Member(
            id=member_id, gymId=UUID(gym.id), Name="Asha Rao", Whatsapp=whatsapp, Mobile=mobile,
            PlanType="Strength", PlanPeriod="Monthly",
            NextDuedate=date.today() + timedelta(days=30),
        ))
        await db.flush()
    invoice_id = uuid4()
    db.add(Invoice(
        id=invoice_id, gymId=UUID(gym.id), memberId=member_id, customerName="Asha Rao",
        customerPhone=phone, subTotal=Decimal("1000"), total=Decimal("1000"),
        paidAmount=Decimal("999.50"), status="PARTIAL", paymentMode="UPI",
        editReason=REASON_TYPES[use], branchId=UUID(gym.branch_id), isDeleted=False,
        invoiceDate=date(2027, 1, 2),
    ))
    await db.flush()
    db.add(InvoiceLineItem(invoiceId=invoice_id, description="Item", quantity=1, rate=1000, amount=1000))
    await db.commit()
    return str(invoice_id)


async def _send(client, headers, invoice_id, data: bytes = PNG):
    return await client.post(
        f"/api/whatsapp/bills/{invoice_id}/send",
        files={"image": ("bill.png", data, "image/png")},
        headers=headers,
    )


async def _status(client, headers, invoice_id) -> dict:
    r = await client.get(f"/api/whatsapp/bills/{invoice_id}/status", headers=headers)
    assert r.status_code == 200, r.text
    return r.json()


async def _messages(db: AsyncSession) -> list[WhatsAppMessage]:
    rows = await db.execute(
        select(WhatsAppMessage)
        .order_by(WhatsAppMessage.createdAt)
        .execution_options(populate_existing=True)
    )
    return list(rows.scalars().all())


def _no_upload(monkeypatch):
    async def fail(*args, **kwargs):
        raise AssertionError("upload_media must not run")

    monkeypatch.setattr(FakeProvider, "upload_media", fail)


def _assert_no_secret(response):
    for secret in (API_KEY, "webhookSecret", "pn_fake_1", "waba_fake_1", "9876543210"):
        assert secret not in response.text


async def test_default_is_manual_and_nothing_is_queued(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, monkeypatch
):
    body = (await client.get("/api/settings", headers=gym_a.owner_headers)).json()
    assert (body["whatsappSendMode"], body["whatsappLowBalance"]) == ("MANUAL", 50.0)
    _no_upload(monkeypatch)
    invoice_id = await _bill(db_session, gym_a)
    r = await _send(client, gym_a.staff_headers, invoice_id)
    assert r.status_code == 200, r.text
    assert (r.json()["status"], r.json()["reasonCode"]) == ("NOT_SENT", "MODE_MANUAL")
    assert await _messages(db_session) == []
    assert (await _status(client, gym_a.staff_headers, invoice_id))["status"] == "NONE"


async def test_auto_refused_when_not_ready_and_bad_values(
    client: AsyncClient, gym_a: GymContext
):
    r = await _put(client, gym_a.owner_headers, whatsappSendMode="AUTO")
    assert r.status_code == 422
    assert "Connect your WhatsApp account" in r.json()["detail"]
    assert "bill template approved" in r.json()["detail"]
    for body in ({"whatsappSendMode": "auto"}, {"whatsappLowBalance": -1}):
        assert (await _put(client, gym_a.owner_headers, **body)).status_code == 422
    r = await client.get("/api/whatsapp/auto-status", headers=gym_a.staff_headers)
    assert r.json() == {
        "mode": "MANUAL", "ready": False, "missing": r.json()["missing"], "approvedUses": [],
        "balance": None, "lowBalance": False, "lowBalanceLimit": 50.0,
    }
    assert len(r.json()["missing"]) == 2


async def test_only_owner_changes_the_whatsapp_fields(client: AsyncClient, ready: GymContext):
    for body in ({"whatsappSendMode": "MANUAL"}, {"whatsappLowBalance": 10}):
        assert (await _put(client, ready.manager_headers, **body)).status_code == 403
    r = await _put(client, ready.manager_headers, whatsappSendMode="AUTO",
                   whatsappLowBalance=50, expiryRange=5)
    assert r.status_code == 200, r.text
    r = await _put(client, ready.owner_headers, whatsappSendMode="MANUAL", whatsappLowBalance=0)
    assert r.status_code == 200, r.text
    assert r.json()["whatsappLowBalance"] == 0


@pytest.mark.parametrize("use", list(REASON_TYPES))
async def test_each_bill_type_uses_its_template_with_image_header(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, test_engine, use
):
    member = use != "PROTEIN"
    invoice_id = await _bill(db_session, ready, use, member=member, phone="9988776655")
    r = await _send(client, ready.staff_headers, invoice_id, JPEG)
    assert r.status_code == 200, r.text
    _assert_no_secret(r)
    body = r.json()
    assert (body["status"], body["reasonCode"], body["lowBalance"]) == ("QUEUED", None, False)
    [msg] = await _messages(db_session)
    assert msg.dedupeKey == f"bill:{invoice_id}:1" and msg.kind == "BILL"
    assert msg.phone == ("+919876543210" if member else "+919988776655")
    assert msg.costEstimate == Decimal("0.25")

    assert await run_send_batch(_make_session_factory(test_engine)) == 1
    [sent] = FakeProvider.sent_messages()
    assert sent["template_name"] == f"ez_{use.lower()}_v1"
    header, params = sent["components"]
    assert header["parameters"][0]["image"]["id"] == msg.params["_mediaId"]
    values = [p["text"] for p in params["parameters"]]
    assert values == [
        "Asha Rao", "EZT-" + invoice_id[:8].upper(), "Main Branch A", "1000", "999.5", "0.5",
        (date.today() + timedelta(days=30)).strftime("%d/%m/%Y") if member else "-",
        values[7], "the gym",
        "Strength" if member else "-", "Monthly" if member else "-",
        "02/01/2027", "UPI", "Main Branch A",
    ]
    assert values[7] in (("29", "30", "31") if member else ("-",))


@pytest.mark.parametrize(
    "case,reason",
    [
        ("phone", "NO_PHONE"),
        ("error", "NOT_CONNECTED"),
        ("template", "TEMPLATE_NOT_APPROVED"),
        ("marketing", "MARKETING_TEMPLATE"),
        ("daily", "DAILY_LIMIT"),
        ("stopped", "SENDING_STOPPED"),
        ("credits", "LOW_CREDITS"),
        ("balance", "BALANCE_UNKNOWN"),
        ("slow", "BALANCE_UNKNOWN"),
        ("upload", "UPLOAD_FAILED"),
    ],
)
async def test_not_sent_reasons_add_no_row(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, sa_headers, monkeypatch,
    case, reason,
):
    invoice_id = await _bill(
        db_session, ready,
        **({"whatsapp": None, "mobile": "+14155550100"} if case == "phone" else {}),
    )
    temporary = ProviderError("500", "Down.", ProviderErrorKind.TEMPORARY)
    if case != "upload":
        _no_upload(monkeypatch)
    if case == "error":
        await db_session.execute(update(WhatsAppConnection).values(status="ERROR"))
    elif case == "template":
        await db_session.execute(update(WhatsAppApiTemplate).values(status="PAUSED"))
    elif case == "marketing":
        await db_session.execute(update(WhatsAppApiTemplate).values(category="MARKETING"))
    elif case == "daily":
        await db_session.execute(update(WhatsAppConnection).values(dailyLimit=0))
    elif case == "stopped":
        r = await client.put(
            "/api/superadmin/whatsapp/sending", json={"stopped": True}, headers=sa_headers
        )
        assert r.status_code == 200, r.text
    elif case == "credits":
        FakeProvider.set_balance(Decimal("0.20"))
    elif case == "balance":
        FakeProvider.queue_failure("get_balance", temporary)
    elif case == "slow":
        async def slow(self):
            await asyncio.sleep(1)

        monkeypatch.setattr(FakeProvider, "get_balance", slow)
        monkeypatch.setattr("services.whatsapp.bills.BALANCE_TIMEOUT_SECONDS", 0.01)
    elif case == "upload":
        FakeProvider.queue_failure("upload_media", temporary)
    await db_session.commit()

    r = await _send(client, ready.owner_headers, invoice_id)
    assert r.status_code == 200, r.text
    assert (r.json()["status"], r.json()["reasonCode"]) == ("NOT_SENT", reason)
    assert r.json()["message"] and r.json()["messageId"] is None
    assert r.json()["lowBalance"] is (case == "credits")
    assert await _messages(db_session) == []
    _assert_no_secret(r)


async def test_balance_counts_queued_messages_and_low_flag_at_limit(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext
):
    FakeProvider.set_balance(Decimal("0.60"))
    assert (await _put(client, ready.owner_headers, whatsappLowBalance=0.10)).status_code == 200
    bills = [await _bill(db_session, ready) for _ in range(3)]
    first = (await _send(client, ready.owner_headers, bills[0])).json()
    assert (first["status"], first["lowBalance"], first["balance"]) == ("QUEUED", False, 0.6)
    second = (await _send(client, ready.owner_headers, bills[1])).json()
    # 0.60 - 0.25 - 0.25 = 0.10, which is at the limit.
    assert (second["status"], second["lowBalance"]) == ("QUEUED", True)
    third = (await _send(client, ready.owner_headers, bills[2])).json()
    assert third["reasonCode"] == "LOW_CREDITS"
    r = await client.get("/api/whatsapp/auto-status", headers=ready.staff_headers)
    assert r.json()["ready"] is True and r.json()["lowBalance"] is True
    assert r.json()["balance"] == 0.6
    assert r.json()["approvedUses"] == list(REASON_TYPES)
    _assert_no_secret(r)


async def test_repeat_and_parallel_calls_give_one_message(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext
):
    invoice_id = await _bill(db_session, ready)
    results = await asyncio.gather(
        *[_send(client, ready.owner_headers, invoice_id) for _ in range(3)]
    )
    assert sorted(r.json()["status"] for r in results) == ["ALREADY_SENT", "ALREADY_SENT", "QUEUED"]
    again = (await _send(client, ready.owner_headers, invoice_id)).json()
    [msg] = await _messages(db_session)
    assert again["status"] == "ALREADY_SENT" and again["messageId"] == str(msg.id)


async def test_other_gym_gets_404_and_bad_files_422(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, gym_b: GymContext
):
    invoice_id = await _bill(db_session, ready)
    assert (await _send(client, gym_b.owner_headers, invoice_id)).status_code == 404
    assert (await _send(client, ready.owner_headers, "not-a-uuid")).status_code == 404
    r = await client.get(
        f"/api/whatsapp/bills/{invoice_id}/status", headers=gym_b.owner_headers
    )
    assert r.status_code == 404
    for data in (b"%PDF-1.4 not an image", b"", PNG + b"0" * (5 * 1024 * 1024)):
        assert (await _send(client, ready.owner_headers, invoice_id, data)).status_code == 422
    assert await _messages(db_session) == []


@pytest.mark.parametrize("change", ["deleted", "manual", "template"])
async def test_worker_cancels_before_send(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, test_engine, change
):
    invoice_id = await _bill(db_session, ready)
    assert (await _send(client, ready.owner_headers, invoice_id)).json()["status"] == "QUEUED"
    if change == "deleted":
        await db_session.execute(update(Invoice).values(isDeleted=True))
    elif change == "manual":
        await db_session.execute(update(GymSettings).values(whatsappSendMode="MANUAL"))
    else:
        await db_session.execute(update(WhatsAppApiTemplate).values(status="DISABLED"))
    await db_session.commit()
    await run_send_batch(_make_session_factory(test_engine))
    [msg] = await _messages(db_session)
    assert msg.status == "CANCELLED" and msg.errorMessage
    assert FakeProvider.sent_messages() == []


async def test_retry_keeps_media_and_send_again_after_failed(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, test_engine
):
    factory = _make_session_factory(test_engine)
    invoice_id = await _bill(db_session, ready)
    await _send(client, ready.owner_headers, invoice_id)
    media_id = (await _messages(db_session))[0].params["_mediaId"]
    FakeProvider.queue_failure(
        "send_template_message", ProviderError("429", "Busy.", ProviderErrorKind.TEMPORARY)
    )
    await run_send_batch(factory)
    [msg] = await _messages(db_session)
    assert (msg.status, msg.params["_mediaId"]) == ("QUEUED", media_id)

    FakeProvider.queue_failure(
        "send_template_message", ProviderError("999", "No recharge.", ProviderErrorKind.BALANCE)
    )
    await db_session.execute(update(WhatsAppMessage).values(nextAttemptAt=None))
    await db_session.commit()
    await run_send_batch(factory)
    status = await _status(client, ready.owner_headers, invoice_id)
    assert status["status"] == "FAILED" and "Rs 100 or more" in status["message"]
    # Error 999 needs a balance that is higher than at the time of the error.
    assert (await _send(client, ready.owner_headers, invoice_id)).json()["reasonCode"] == "RECHARGE_NEEDED"
    FakeProvider.set_balance(Decimal("100000"))
    assert (await _send(client, ready.owner_headers, invoice_id)).json()["status"] == "QUEUED"
    assert [m.dedupeKey for m in await _messages(db_session)] == [
        f"bill:{invoice_id}:1", f"bill:{invoice_id}:2",
    ]


async def test_empty_wallet_recovers_without_check_again(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, test_engine
):
    factory = _make_session_factory(test_engine)
    first, second, third = [await _bill(db_session, ready) for _ in range(3)]
    for invoice_id in (first, second):
        await _send(client, ready.owner_headers, invoice_id)
    FakeProvider.queue_failure(
        "send_template_message", ProviderError("416", "Empty.", ProviderErrorKind.BALANCE)
    )
    FakeProvider.set_balance(Decimal("0"))
    await run_send_batch(factory)
    messages = await _messages(db_session)
    assert [m.status for m in messages] == ["FAILED", "FAILED"]
    assert all("Recharge at Fast2SMS" in m.errorMessage for m in messages)

    assert (await _send(client, ready.owner_headers, third)).json()["reasonCode"] == "LOW_CREDITS"
    auto = (await client.get("/api/whatsapp/auto-status", headers=ready.owner_headers)).json()
    assert (auto["mode"], auto["ready"], auto["lowBalance"]) == ("AUTO", True, True)

    FakeProvider.set_balance(Decimal("100"))
    assert (await _send(client, ready.owner_headers, third)).json()["status"] == "QUEUED"
    conn = (await db_session.execute(
        select(WhatsAppConnection).execution_options(populate_existing=True)
    )).scalars().one()
    assert (conn.status, conn.lastError) == ("CONNECTED", None)


@pytest.mark.parametrize("new_balance,status", [("50", "NOT_SENT"), ("150", "QUEUED")])
async def test_first_recharge_error_needs_a_higher_balance(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, test_engine,
    monkeypatch, new_balance, status,
):
    FakeProvider.set_balance(Decimal("50"))
    first, second, third = [await _bill(db_session, ready) for _ in range(3)]
    for invoice_id in (first, second):
        await _send(client, ready.owner_headers, invoice_id)
    FakeProvider.queue_failure(
        "send_template_message", ProviderError("999", "No recharge.", ProviderErrorKind.BALANCE)
    )
    await run_send_batch(_make_session_factory(test_engine))
    messages = await _messages(db_session)
    assert [m.status for m in messages] == ["FAILED", "FAILED"]
    assert all("Rs 100 or more" in m.errorMessage for m in messages)

    FakeProvider.set_balance(Decimal(new_balance))
    if status == "NOT_SENT":
        _no_upload(monkeypatch)
    body = (await _send(client, ready.owner_headers, third)).json()
    assert body["status"] == status
    auto = (await client.get("/api/whatsapp/auto-status", headers=ready.owner_headers)).json()
    assert auto["ready"] is (status == "QUEUED")
    if status == "NOT_SENT":
        assert body["reasonCode"] == "RECHARGE_NEEDED"
        assert body["message"] in auto["missing"]
        assert len(await _messages(db_session)) == 2


@pytest.mark.parametrize("case", ["age", "reason", "payment_note"])
async def test_old_or_imported_bill_is_refused(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, case
):
    invoice_id = await _bill(db_session, ready)
    if case == "age":
        old = datetime.now(timezone.utc) - timedelta(hours=73)
        await db_session.execute(update(Invoice).values(createdAt=old))
    elif case == "reason":
        await db_session.execute(update(Invoice).values(editReason="Bulk Import"))
    else:
        db_session.add(PaymentEvent(
            invoiceId=UUID(invoice_id), amount=1, paymentMode="CASH", notes="Bulk import"
        ))
    await db_session.commit()
    body = (await _send(client, ready.owner_headers, invoice_id)).json()
    assert (body["status"], body["reasonCode"]) == ("NOT_SENT", "OLD_BILL")
    assert await _messages(db_session) == []


async def test_protein_stock_line_wins_over_the_item_name(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, test_engine
):
    invoice_id = await _bill(db_session, ready, "PROTEIN", member=False, phone="9988776655")
    stock = ProteinStock(
        id=uuid4(), gymId=UUID(ready.id), Brand="Brand", ProductName="Renewal Whey", Weight="1",
        MRPPrice=1000, LandingPrice=800, Quantity=5,
    )
    db_session.add(stock)
    await db_session.flush()
    await db_session.execute(update(Invoice).values(editReason=None))
    await db_session.execute(
        update(InvoiceLineItem).values(description="Renewal Whey", proteinStockId=stock.id)
    )
    await db_session.commit()
    assert (await _send(client, ready.owner_headers, invoice_id)).json()["status"] == "QUEUED"
    await run_send_batch(_make_session_factory(test_engine))
    assert FakeProvider.sent_messages()[0]["template_name"] == "ez_protein_v1"


@pytest.mark.parametrize("code", ["TIMEOUT", "NETWORK_ERROR", "503", "PROCESSING", "429"])
async def test_end_of_temporary_retries(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, test_engine, code
):
    invoice_id = await _bill(db_session, ready)
    await _send(client, ready.owner_headers, invoice_id)
    FakeProvider.queue_failure(
        "send_template_message", ProviderError(code, "Down.", ProviderErrorKind.TEMPORARY), 5
    )
    for _ in range(5):
        await db_session.execute(update(WhatsAppMessage).values(nextAttemptAt=None))
        await db_session.commit()
        await run_send_batch(_make_session_factory(test_engine))
    [msg] = await _messages(db_session)
    assert msg.status == ("FAILED" if code == "429" else "UNKNOWN")
    again = (await _send(client, ready.owner_headers, invoice_id)).json()["status"]
    assert again == ("QUEUED" if code == "429" else "ALREADY_SENT")


async def test_no_resend_while_sending_and_ambiguous_bill_is_unknown_when_stopped(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, test_engine
):
    invoice_id = await _bill(db_session, ready)
    await _send(client, ready.owner_headers, invoice_id)
    for status in ("SENDING", "UNKNOWN"):
        await db_session.execute(update(WhatsAppMessage).values(status=status))
        await db_session.commit()
        r = await _send(client, ready.owner_headers, invoice_id)
        assert r.json()["status"] == "ALREADY_SENT"

    # A send that stopped in the middle, then a change to Manual.
    await db_session.execute(
        update(WhatsAppMessage).values(status="SENDING", nextAttemptAt=None)
    )
    await db_session.execute(update(GymSettings).values(whatsappSendMode="MANUAL"))
    await db_session.commit()
    await run_send_batch(_make_session_factory(test_engine))
    [msg] = await _messages(db_session)
    assert msg.status == "UNKNOWN" and "Manual" in msg.errorMessage


@pytest.mark.parametrize("case", ["read_only", "deleted", "waited"])
async def test_worker_stops_for_the_gym_or_a_long_wait(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, test_engine, case
):
    await _send(client, ready.owner_headers, await _bill(db_session, ready))
    past = datetime.now(timezone.utc) - timedelta(hours=49)
    if case == "read_only":
        await db_session.execute(
            update(GymSubscription).values(status="trial", trialEndsAt=past)
        )
        invalidate_gym_access_cache()
    elif case == "deleted":
        await db_session.execute(update(Gym).values(isDeleted=True))
    else:
        await db_session.execute(update(WhatsAppMessage).values(createdAt=past))
    await db_session.commit()
    await run_send_batch(_make_session_factory(test_engine))
    [msg] = await _messages(db_session)
    assert msg.status == "CANCELLED" and FakeProvider.sent_messages() == []


async def test_balance_counts_a_message_sent_during_the_balance_call(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, test_engine, monkeypatch
):
    first, second = [await _bill(db_session, ready) for _ in range(2)]
    await _send(client, ready.owner_headers, first)
    original = FakeProvider.get_balance

    async def balance_while_worker_sends(self):
        result = await original(self)
        await run_send_batch(_make_session_factory(test_engine))
        return result

    FakeProvider.set_balance(Decimal("0.30"))
    monkeypatch.setattr(FakeProvider, "get_balance", balance_while_worker_sends)
    body = (await _send(client, ready.owner_headers, second)).json()
    assert body["reasonCode"] == "LOW_CREDITS"
    assert len(FakeProvider.sent_messages()) == 1


async def test_only_marketing_templates_are_not_ready(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext
):
    await db_session.execute(update(WhatsAppApiTemplate).values(category="MARKETING"))
    await db_session.commit()
    auto = (await client.get("/api/whatsapp/auto-status", headers=ready.owner_headers)).json()
    assert auto["ready"] is False and auto["approvedUses"] == []
    assert "Marketing" in auto["missing"][0]


@pytest.mark.parametrize(
    "status,words",
    [
        ("QUEUED", "sending"), ("SENDING", "sending"), ("ACCEPTED", "sending"), ("SENT", "sent"),
        ("DELIVERED", "delivered"), ("READ", "read"), ("FAILED", "failed. Not on WhatsApp."),
        ("CANCELLED", "not sent"), ("UNKNOWN", "not known"),
    ],
)
async def test_status_texts(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, status, words
):
    invoice_id = await _bill(db_session, ready)
    await _send(client, ready.owner_headers, invoice_id)
    await db_session.execute(
        update(WhatsAppMessage).values(status=status, errorMessage="Not on WhatsApp.")
    )
    await db_session.commit()
    r = await client.get(
        f"/api/whatsapp/bills/{invoice_id}/status", headers=ready.staff_headers
    )
    assert r.json()["status"] == status and words in r.json()["message"]
    _assert_no_secret(r)


@pytest.mark.parametrize("change", ["disconnect", "other_account"])
async def test_account_change_sets_manual(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, change
):
    async def mode() -> str:
        r = await client.get("/api/settings", headers=ready.owner_headers)
        return r.json()["whatsappSendMode"]

    connect = {"apiKey": "new_key_1234", "phoneNumberId": "pn_fake_1"}
    # A new key of the same account keeps the mode.
    await client.put("/api/whatsapp/connection", json=connect, headers=ready.owner_headers)
    assert await mode() == "AUTO"
    if change == "disconnect":
        r = await client.delete("/api/whatsapp/connection", headers=ready.owner_headers)
    else:
        numbers = await FakeProvider().list_numbers()
        numbers[0].phone_number_id = "pn_fake_2"
        FakeProvider.set_numbers(numbers)
        r = await client.put(
            "/api/whatsapp/connection",
            json={**connect, "phoneNumberId": "pn_fake_2"},
            headers=ready.owner_headers,
        )
    assert r.status_code == 200, r.text
    assert await mode() == "MANUAL"


async def test_purge_removes_bill_messages(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext
):
    r = await _send(client, ready.owner_headers, await _bill(db_session, ready))
    assert r.json()["status"] == "QUEUED" and len(await _messages(db_session)) == 1
    await purge_gym_data(db_session, UUID(ready.id), require_trial=False)
    assert await _messages(db_session) == []


async def test_migration_022_twice_and_downgrade(test_engine, gym_a: GymContext):
    path = Path(__file__).resolve().parent.parent / "alembic" / "versions" / "022_whatsapp_auto_bills.py"
    spec = importlib.util.spec_from_file_location("m022", path)
    m022 = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m022)
    assert m022.down_revision == "021_gst_by_bill_type"
    new = {"whatsappSendMode", "whatsappLowBalance"}

    def check(conn):
        def run(step):
            with Operations.context(MigrationContext.configure(conn)):
                step()
                step()

        def columns():
            return {c["name"] for c in inspect(conn).get_columns("GymSettings")}

        run(m022.downgrade)
        assert not new & columns()
        run(m022.upgrade)
        assert new <= columns()
        row = conn.execute(
            text('SELECT "whatsappSendMode", "whatsappLowBalance" FROM "GymSettings"')
        ).first()
        assert tuple(row) == ("MANUAL", Decimal("50.00"))

    async with test_engine.connect() as conn:
        trans = await conn.begin()
        try:
            await conn.run_sync(check)
        finally:
            await trans.rollback()


# ─── Offline bills: the server makes the image ───────────────────────────────

OFFLINE = {"X-EZ-Offline-Bill": "1"}


@pytest.fixture
def fake_image(monkeypatch) -> dict:
    """Stand-in for services.bill_image. Set ["fail"] to break the render."""
    state = {"renders": 0, "fail": False}
    module = types.ModuleType("services.bill_image")

    async def load_bill_image_data(db, gym_id, invoice_id):
        return {"invoice": invoice_id}

    async def fetch_bill_images(data):
        return data

    def render_bill_png(data):
        state["renders"] += 1
        if state["fail"]:
            raise RuntimeError("no font")
        return PNG

    module.load_bill_image_data = load_bill_image_data
    module.fetch_bill_images = fetch_bill_images
    module.render_bill_png = render_bill_png
    monkeypatch.setitem(sys.modules, "services.bill_image", module)
    return state


async def _save(client, gym, route: str = "invoices", extra: dict | None = None, total=1000):
    """Save a new bill through the real route. Return the response."""
    if route == "invoices":
        url, body = "/api/invoices", {
            "customerName": "Ravi", "customerPhone": "9988776655", "invoiceType": "Protein",
            "items": [{"description": "Whey", "quantity": 1, "rate": total, "amount": total}],
            "status": "PAID", "paymentMode": "CASH",
        }
    else:
        url, body = "/api/members", {
            "Name": "Meena", "Mobile": "+919876500000", "PlanType": "Strength",
            "PlanPeriod": "Monthly", "NextDuedate": str(date.today() + timedelta(days=30)),
            "DateOfJoining": str(date.today()), "LastPaymentAmount": total, "paymentMode": "CASH",
        }
        if total == 0:
            body["planListPrice"] = 1000
    r = await client.post(url, json=body, headers={**gym.owner_headers, **(extra or {})})
    assert r.status_code == 201, r.text
    return r


async def _work(db: AsyncSession, engine, times: int = 1):
    for _ in range(times):
        await db.execute(update(WhatsAppMessage).values(nextAttemptAt=None))
        await db.commit()
        await run_send_batch(_make_session_factory(engine))


@pytest.mark.parametrize("route", ["invoices", "members"])
async def test_offline_header_makes_one_row_that_the_worker_sends(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, test_engine, fake_image, route
):
    r = await _save(client, ready, route, OFFLINE)
    invoice_id = r.json()["id" if route == "invoices" else "createdInvoiceId"]
    [msg] = await _messages(db_session)
    assert (msg.status, msg.dedupeKey) == ("QUEUED", f"bill:{invoice_id}:1")
    assert msg.params == {"imageSource": "SERVER"}
    # The app posts an image for the same bill.
    again = (await _send(client, ready.owner_headers, invoice_id)).json()
    assert (again["status"], again["messageId"]) == ("ALREADY_SENT", str(msg.id))

    FakeProvider.queue_failure(
        "send_template_message", ProviderError("429", "Busy.", ProviderErrorKind.TEMPORARY)
    )
    await _work(db_session, test_engine, 3)
    [msg] = await _messages(db_session)
    assert msg.status == "ACCEPTED" and msg.costEstimate == Decimal("0.25")
    assert msg.phone == ("+919988776655" if route == "invoices" else "+919876500000")
    # The retry used the saved media ID.
    assert fake_image["renders"] == 1
    [sent] = FakeProvider.sent_messages()
    assert sent["components"][0]["parameters"][0]["image"]["id"] == msg.params["_mediaId"]


@pytest.mark.parametrize("case", ["no_header", "manual", "zero_total", "queue_fails"])
async def test_offline_bill_without_a_row(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, monkeypatch, case
):
    if case == "manual":
        assert (await _put(client, ready.owner_headers, whatsappSendMode="MANUAL")).status_code == 200
    elif case == "queue_fails":
        async def broken(db, *args):
            await db.execute(text("SELECT * FROM no_such_table"))

        monkeypatch.setattr("services.whatsapp.bills._add_server_row", broken)
    await _save(
        client, ready,
        "members" if case == "zero_total" else "invoices",
        None if case == "no_header" else OFFLINE,
        total=0 if case == "zero_total" else 1000,
    )
    assert await _messages(db_session) == []
    assert len((await db_session.execute(select(Invoice))).scalars().all()) == 1


@pytest.mark.parametrize("route", ["invoices", "members"])
async def test_replay_from_the_outbox_queues_the_bill_once(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, route
):
    key = {"Idempotency-Key": str(uuid4())}
    first = await _save(client, ready, route, key)
    await _save(client, ready, route, key)
    assert await _messages(db_session) == []
    for _ in range(2):
        replay = await _save(client, ready, route, {**key, **OFFLINE})
        assert replay.headers["Idempotent-Replay"] == "true" and replay.json() == first.json()
        assert len(await _messages(db_session)) == 1


async def test_replay_of_a_sent_bill_adds_nothing(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext
):
    key = {"Idempotency-Key": str(uuid4())}
    invoice_id = (await _save(client, ready, extra=key)).json()["id"]
    assert (await _send(client, ready.owner_headers, invoice_id)).json()["status"] == "QUEUED"
    await _save(client, ready, extra={**key, **OFFLINE})
    assert len(await _messages(db_session)) == 1


@pytest.mark.parametrize(
    "age,status",
    [(str(47 * 3600), "QUEUED"), (str(49 * 3600), "CANCELLED"), ("-5", "QUEUED"),
     ("soon", "QUEUED"), (None, "QUEUED")],
)
async def test_offline_bill_age(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, age, status
):
    extra = {**OFFLINE, **({"X-EZ-Offline-Age": age} if age else {})}
    await _save(client, ready, extra=extra)
    [msg] = await _messages(db_session)
    assert msg.status == status
    assert ("48 hours" in (msg.errorMessage or "")) is (status == "CANCELLED")


@pytest.mark.parametrize("stopped", ["FAILED", "CANCELLED"])
async def test_app_can_send_after_a_stopped_server_row(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, stopped
):
    invoice_id = (await _save(client, ready, extra=OFFLINE)).json()["id"]
    await db_session.execute(
        update(WhatsAppMessage).values(status=stopped, errorMessage="No font.")
    )
    await db_session.commit()
    assert (await _send(client, ready.owner_headers, invoice_id)).json()["status"] == "QUEUED"
    assert sorted(m.dedupeKey for m in await _messages(db_session)) == [
        f"bill:{invoice_id}:1", f"bill:{invoice_id}:2"
    ]
    r = await client.get("/api/whatsapp/messages", headers=ready.owner_headers)
    rows = r.json()["items"]
    assert {(m["invoiceNumber"], m["customerName"]) for m in rows} == {
        ("EZT-" + invoice_id[:8].upper(), "Ravi")
    }
    assert "No font." in [m["reason"] for m in rows]


async def test_large_upload_is_refused_by_its_length(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, monkeypatch
):
    invoice_id = await _bill(db_session, ready)
    _no_upload(monkeypatch)
    url = f"/api/whatsapp/bills/{invoice_id}/send"
    big = {"image": ("bill.png", PNG + b"0" * (6 * 1024 * 1024), "image/png")}
    r = await client.post(url, files=big, headers=ready.owner_headers)
    assert r.status_code == 413, r.text
    assert await _messages(db_session) == []


@pytest.mark.parametrize(
    "case,runs,words",
    [
        ("credits", 1, "Balance is too low. Recharge at Fast2SMS."),
        ("image", 3, "The bill image could not be made."),
        ("balance", 5, "Could not check the WhatsApp balance."),
        ("upload", 5, "Could not upload the bill image."),
        ("template", 1, "not approved"),
    ],
)
async def test_offline_bill_failures(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, test_engine, fake_image,
    case, runs, words,
):
    await _save(client, ready, extra=OFFLINE)
    temporary = ProviderError("500", "Down.", ProviderErrorKind.TEMPORARY)
    if case == "credits":
        FakeProvider.set_balance(Decimal("0.10"))
    elif case == "image":
        fake_image["fail"] = True
    elif case == "balance":
        FakeProvider.queue_failure("get_balance", temporary, runs)
    elif case == "upload":
        FakeProvider.queue_failure("upload_media", temporary, runs)
    else:
        await db_session.execute(update(WhatsAppApiTemplate).values(status="PAUSED"))
    await _work(db_session, test_engine, runs - 1)
    if runs > 1:
        assert (await _messages(db_session))[0].status == "QUEUED"
    await _work(db_session, test_engine)
    [msg] = await _messages(db_session)
    assert msg.status == "FAILED" and words in msg.errorMessage
    assert FakeProvider.sent_messages() == []


async def test_offline_bill_with_the_real_renderer(
    client: AsyncClient, db_session: AsyncSession, ready: GymContext, test_engine
):
    await _save(client, ready, "members", OFFLINE)
    await _work(db_session, test_engine)
    [msg] = await _messages(db_session)
    assert msg.status == "ACCEPTED", msg.errorMessage
    assert len(FakeProvider.sent_messages()) == 1
