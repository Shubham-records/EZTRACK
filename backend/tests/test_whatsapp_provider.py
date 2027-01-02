"""Integration tests for WhatsApp Release 1a routes, worker, webhook, and purge."""

from datetime import datetime, timedelta, timezone
from decimal import Decimal
import asyncio
import json
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select, update
from sqlalchemy.orm import sessionmaker
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext
from core.config import settings
from core.gym_access import invalidate_gym_access_cache
from core.platform_settings import get_setting, set_setting
from core.security import get_password_hash
from core.superadmin_auth import create_superadmin_token
from models import (
    Gym,
    GymSubscription,
    PlatformSetting,
    SuperAdmin,
    WhatsAppApiTemplate,
    WhatsAppConnection,
    WhatsAppMessage,
    WhatsAppRate,
    WhatsAppStandardTemplate,
)
from services.gym_purge import purge_gym_data
from services.whatsapp import service as wa_service
from services.whatsapp.fake import FakeProvider
from services.whatsapp.provider import (
    MessageReportResult,
    PhoneNumberInfo,
    ProviderError,
    ProviderErrorKind,
)
from services.whatsapp.template_rules import TEMPLATE_USES
from services.whatsapp.worker import (
    check_stale_messages_job,
    claim_due_messages,
    refresh_all_templates_job,
    refresh_pending_templates_job,
    requeue_stale_sending,
    run_send_batch,
    run_periodic_job,
)


@pytest.fixture(autouse=True)
def reset_fake_provider():
    FakeProvider.reset()
    yield
    FakeProvider.reset()


@pytest.fixture
async def sa_headers(db_session: AsyncSession) -> dict[str, str]:
    sa = SuperAdmin(
        username="wa_superadmin",
        password=get_password_hash("SuperAdminPass123!"),
    )
    db_session.add(sa)
    await db_session.commit()
    await db_session.refresh(sa)
    token = create_superadmin_token(sa.id)
    return {"Authorization": f"Bearer {token}"}


async def _seed_rates(db_session: AsyncSession) -> None:
    db_session.add_all(
        [
            WhatsAppRate(provider="FAST2SMS", category="UTILITY", unit="INR", cost=Decimal("0.2500")),
            WhatsAppRate(provider="FAST2SMS", category="MARKETING", unit="INR", cost=Decimal("0.9500")),
        ]
    )
    await db_session.commit()


async def _create_and_publish(
    client: AsyncClient,
    sa_headers: dict[str, str],
    *,
    use: str = "ADMISSION",
    body: str = "Hello {customerName}, test from {gymName}.",
    samples: dict | None = None,
    header_type: str = "NONE",
    category: str = "UTILITY",
) -> dict:
    r = await client.post(
        "/api/superadmin/whatsapp/templates",
        json={
            "use": use,
            "language": "en",
            "category": category,
            "body": body,
            "samples": samples or {"customerName": "Rahul", "gymName": "Iron Gym"},
            "headerType": header_type,
        },
        headers=sa_headers,
    )
    assert r.status_code == 201, r.text
    tpl = r.json()
    pub = await client.post(
        f"/api/superadmin/whatsapp/templates/{tpl['id']}/publish",
        headers=sa_headers,
    )
    assert pub.status_code == 200, pub.text
    return pub.json()


def _make_session_factory(test_engine):
    return sessionmaker(
        autocommit=False,
        autoflush=False,
        bind=test_engine,
        class_=AsyncSession,
        expire_on_commit=False,
    )


async def test_connect_wrong_key_and_key_never_returned(
    client: AsyncClient,
    gym_a: GymContext,
    sa_headers: dict[str, str],
    db_session: AsyncSession,
    monkeypatch,
):
    await _seed_rates(db_session)
    monkeypatch.setattr(settings, "PUBLIC_API_URL", "https://api.example.com")

    # Wrong key saves nothing
    r_bad = await client.post(
        "/api/whatsapp/connection/check",
        json={"apiKey": "bad_secret_1234"},
        headers=gym_a.owner_headers,
    )
    assert r_bad.status_code == 400
    assert (await db_session.execute(select(WhatsAppConnection))).scalars().first() is None

    # Valid check returns balance + numbers
    r_check = await client.post(
        "/api/whatsapp/connection/check",
        json={"apiKey": "live_secret_key_8899"},
        headers=gym_a.owner_headers,
    )
    assert r_check.status_code == 200, r_check.text
    assert r_check.json()["numbers"][0]["phoneNumberId"] == "pn_fake_1"

    # Connect saves encrypted key and creates webhook
    secret_key = "live_secret_key_8899"
    r_put = await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": secret_key, "phoneNumberId": "pn_fake_1"},
        headers=gym_a.owner_headers,
    )
    assert r_put.status_code == 200, r_put.text
    put_data = r_put.json()
    assert put_data["connected"] is True
    assert put_data["apiKeyLast4"] == "8899"
    assert put_data["webhookConnected"] is True
    assert secret_key not in json.dumps(put_data)
    assert "webhookSecret" not in json.dumps(put_data)

    r_get = await client.get("/api/whatsapp/connection", headers=gym_a.owner_headers)
    assert r_get.status_code == 200
    assert secret_key not in r_get.text
    assert "webhookSecret" not in r_get.text

    r_sa_gyms = await client.get("/api/superadmin/whatsapp/gyms", headers=sa_headers)
    assert r_sa_gyms.status_code == 200
    assert secret_key not in r_sa_gyms.text
    assert r_sa_gyms.json()[0]["gymName"] == gym_a.gymname


async def test_second_gym_same_number_409_and_waba_change_clears_templates(
    client: AsyncClient,
    gym_a: GymContext,
    gym_b: GymContext,
    sa_headers: dict[str, str],
    db_session: AsyncSession,
):
    tpl = await _create_and_publish(client, sa_headers)

    r_a = await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": "key_gym_a_1111", "phoneNumberId": "pn_fake_1"},
        headers=gym_a.owner_headers,
    )
    assert r_a.status_code == 200

    # Gym B cannot connect the same number
    r_b = await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": "key_gym_b_2222", "phoneNumberId": "pn_fake_1"},
        headers=gym_b.owner_headers,
    )
    assert r_b.status_code == 409

    # Submit template for Gym A
    r_sub = await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)
    assert r_sub.status_code == 200
    assert len(
        (await db_session.execute(select(WhatsAppApiTemplate))).scalars().all()
    ) == 1

    # Gym A changes to another WABA -> old WhatsAppApiTemplate rows deleted
    FakeProvider.set_numbers(
        [
            PhoneNumberInfo(
                phone_number_id="pn_fake_2",
                waba_id="waba_fake_2",
                display_number="+919888888888",
                display_name="New WABA",
            )
        ]
    )
    r_a2 = await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": "key_gym_a_9999", "phoneNumberId": "pn_fake_2"},
        headers=gym_a.owner_headers,
    )
    assert r_a2.status_code == 200
    assert (
        await db_session.execute(select(WhatsAppApiTemplate))
    ).scalars().all() == []
    assert tpl["name"] == "ez_admission_v1"


async def test_rbac_staff_manager_owner_and_tenant_isolation(
    client: AsyncClient,
    gym_a: GymContext,
    gym_b: GymContext,
    sa_headers: dict[str, str],
):
    tpl = await _create_and_publish(client, sa_headers)
    await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": "key_gym_a_1111", "phoneNumberId": "pn_fake_1"},
        headers=gym_a.owner_headers,
    )
    await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)
    FakeProvider.set_template_status("waba_fake_1", tpl["name"], "APPROVED")
    await client.post("/api/whatsapp/templates/refresh", headers=gym_a.owner_headers)

    # STAFF gets 403 everywhere
    for method, path, body in (
        ("GET", "/api/whatsapp/connection", None),
        ("POST", "/api/whatsapp/connection/check", {"apiKey": "k"}),
        ("PUT", "/api/whatsapp/connection", {"apiKey": "k", "phoneNumberId": "pn_fake_1"}),
        ("POST", "/api/whatsapp/connection/refresh", None),
        ("DELETE", "/api/whatsapp/connection", None),
        ("GET", "/api/whatsapp/templates", None),
        ("POST", "/api/whatsapp/templates/submit", None),
        ("POST", "/api/whatsapp/templates/refresh", None),
        ("POST", "/api/whatsapp/test", {"standardTemplateId": tpl["id"], "phone": "9876543210"}),
        ("GET", "/api/whatsapp/messages", None),
    ):
        r = await client.request(method, path, json=body, headers=gym_a.staff_headers)
        assert r.status_code == 403, f"{method} {path}: {r.status_code}"

    # MANAGER blocked from owner-only mutations
    for method, path, body in (
        ("POST", "/api/whatsapp/connection/check", {"apiKey": "k"}),
        ("PUT", "/api/whatsapp/connection", {"apiKey": "k", "phoneNumberId": "pn_fake_1"}),
        ("DELETE", "/api/whatsapp/connection", None),
        ("POST", "/api/whatsapp/templates/submit", None),
    ):
        r = await client.request(method, path, json=body, headers=gym_a.manager_headers)
        assert r.status_code == 403, f"{method} {path}: {r.status_code}"

    # MANAGER allowed on read/refresh/test/messages
    assert (await client.get("/api/whatsapp/connection", headers=gym_a.manager_headers)).status_code == 200
    assert (await client.post("/api/whatsapp/connection/refresh", headers=gym_a.manager_headers)).status_code == 200
    assert (await client.get("/api/whatsapp/templates", headers=gym_a.manager_headers)).status_code == 200
    assert (await client.post("/api/whatsapp/templates/refresh", headers=gym_a.manager_headers)).status_code == 200

    r_test = await client.post(
        "/api/whatsapp/test",
        json={"standardTemplateId": tpl["id"], "phone": "9876543210"},
        headers=gym_a.manager_headers,
    )
    assert r_test.status_code == 200
    msg_id = r_test.json()["messageId"]

    # Gym B cannot see Gym A's connection or messages
    r_b_conn = await client.get("/api/whatsapp/connection", headers=gym_b.owner_headers)
    assert r_b_conn.json()["connected"] is False
    assert (await client.get("/api/whatsapp/messages", headers=gym_b.owner_headers)).json()["items"] == []
    assert (await client.get(f"/api/whatsapp/messages/{msg_id}", headers=gym_b.owner_headers)).status_code == 404


async def test_version_flow_and_unpublished_hidden_from_owners(
    client: AsyncClient,
    gym_a: GymContext,
    sa_headers: dict[str, str],
):
    # Create unpublished draft -> hidden from owner
    r_draft = await client.post(
        "/api/superadmin/whatsapp/templates",
        json={
            "use": "ADMISSION",
            "body": "Hello {customerName}, draft at {gymName}.",
            "samples": {"customerName": "Ana", "gymName": "Core"},
        },
        headers=sa_headers,
    )
    assert r_draft.status_code == 201
    v1_id = r_draft.json()["id"]
    assert r_draft.json()["name"] == "ez_admission_v1"

    r_owner_before = await client.get("/api/whatsapp/templates", headers=gym_a.owner_headers)
    assert r_owner_before.status_code == 200
    assert r_owner_before.json() == []

    # Publish v1
    assert (await client.post(f"/api/superadmin/whatsapp/templates/{v1_id}/publish", headers=sa_headers)).status_code == 200
    # Cannot edit or delete published template
    assert (await client.patch(f"/api/superadmin/whatsapp/templates/{v1_id}", json={"body": "Hi {customerName}."}, headers=sa_headers)).status_code == 400
    assert (await client.delete(f"/api/superadmin/whatsapp/templates/{v1_id}", headers=sa_headers)).status_code == 400

    # Connect, submit, approve v1
    await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": "key_gym_a_1111", "phoneNumberId": "pn_fake_1"},
        headers=gym_a.owner_headers,
    )
    await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)
    FakeProvider.set_template_status("waba_fake_1", "ez_admission_v1", "APPROVED")
    await client.post("/api/whatsapp/templates/refresh", headers=gym_a.owner_headers)

    # Create v2 (unpublished) -> edit -> delete works before publish, then create v2 & publish
    r_v2_tmp = await client.post(
        "/api/superadmin/whatsapp/templates",
        json={"use": "ADMISSION", "body": "Hi {customerName}, temporary at {gymName}.", "samples": {"customerName": "A", "gymName": "G"}},
        headers=sa_headers,
    )
    assert r_v2_tmp.json()["name"] == "ez_admission_v2"
    assert (await client.patch(f"/api/superadmin/whatsapp/templates/{r_v2_tmp.json()['id']}", json={"body": "Hi {customerName}, updated v2 at {gymName}."}, headers=sa_headers)).status_code == 200
    assert (await client.delete(f"/api/superadmin/whatsapp/templates/{r_v2_tmp.json()['id']}", headers=sa_headers)).status_code == 200

    v2 = await _create_and_publish(client, sa_headers, use="ADMISSION", body="Hi {customerName}, v2 from {gymName}.")
    assert v2["version"] >= 2

    # Owner now sees newest published (v2) with NOT_SENT, newVersionAvailable=True, approvedVersion=1
    r_owner_after = await client.get("/api/whatsapp/templates", headers=gym_a.owner_headers)
    items = r_owner_after.json()
    assert len(items) == 1
    assert items[0]["id"] == v2["id"]
    assert items[0]["status"] == "NOT_SENT"
    assert items[0]["newVersionAvailable"] is True
    assert items[0]["approvedVersion"] == 1


async def test_submit_with_one_failure_and_name_already_exists(
    client: AsyncClient,
    gym_a: GymContext,
    sa_headers: dict[str, str],
):
    await _create_and_publish(client, sa_headers, use="ADMISSION", body="Hello {customerName}, from {gymName}.")
    await _create_and_publish(
        client,
        sa_headers,
        use="RENEWAL",
        body="Hi {customerName}, bill {receiptNumber} from {gymName}.",
        samples={"customerName": "Ana", "receiptNumber": "EZT-1", "gymName": "Core"},
        header_type="IMAGE",
    )
    await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": "key_gym_a_1111", "phoneNumberId": "pn_fake_1"},
        headers=gym_a.owner_headers,
    )

    # First create_template fails, second succeeds
    FakeProvider.queue_failure(
        "create_template",
        ProviderError("400", "Temporary rejection", ProviderErrorKind.INVALID),
        count=1,
    )
    r_sub = await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)
    assert r_sub.status_code == 200
    results = r_sub.json()["results"]
    assert len(results) == 2
    assert sum(1 for item in results if item["ok"]) == 1
    assert sum(1 for item in results if not item["ok"]) == 1

    # Now re-submit: the failed one already exists at provider -> takes its status instead of error
    failed_item = next(item for item in results if not item["ok"])
    FakeProvider.set_template_status("waba_fake_1", failed_item["name"], "APPROVED")
    r_sub2 = await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)
    assert r_sub2.status_code == 200
    results2 = r_sub2.json()["results"]
    assert len(results2) == 1
    assert results2[0]["ok"] is True
    assert results2[0]["status"] == "APPROVED"


async def test_test_send_requires_approved_and_masks_list_and_rate_limit(
    client: AsyncClient,
    gym_a: GymContext,
    sa_headers: dict[str, str],
):
    tpl = await _create_and_publish(client, sa_headers)
    await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": "key_gym_a_1111", "phoneNumberId": "pn_fake_1"},
        headers=gym_a.owner_headers,
    )
    await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)

    # Not approved yet -> 400
    r_unapproved = await client.post(
        "/api/whatsapp/test",
        json={"standardTemplateId": tpl["id"], "phone": "9876543210"},
        headers=gym_a.owner_headers,
    )
    assert r_unapproved.status_code == 400

    FakeProvider.set_template_status("waba_fake_1", tpl["name"], "APPROVED")
    await client.post("/api/whatsapp/templates/refresh", headers=gym_a.owner_headers)

    for i in range(10):
        r_ok = await client.post(
            "/api/whatsapp/test",
            json={"standardTemplateId": tpl["id"], "phone": f"987654321{i}"},
            headers=gym_a.owner_headers,
        )
        assert r_ok.status_code == 200, r_ok.text

    # 11th in same hour -> 429
    r_11 = await client.post(
        "/api/whatsapp/test",
        json={"standardTemplateId": tpl["id"], "phone": "9876543210"},
        headers=gym_a.owner_headers,
    )
    assert r_11.status_code == 429

    r_list = await client.get("/api/whatsapp/messages", headers=gym_a.owner_headers)
    assert r_list.status_code == 200
    assert r_list.json()["total"] == 10
    for item in r_list.json()["items"]:
        assert "987654" not in item["phone"]
        assert item["phone"].startswith("*")


async def test_worker_skip_locked_duplicate_key_stale_retry_stop_and_isolation(
    client: AsyncClient,
    gym_a: GymContext,
    gym_b: GymContext,
    sa_headers: dict[str, str],
    db_session: AsyncSession,
    test_engine,
):
    session_factory = _make_session_factory(test_engine)
    tpl_test = await _create_and_publish(client, sa_headers, use="ADMISSION")
    tpl_bill = await _create_and_publish(
        client,
        sa_headers,
        use="RENEWAL",
        body="Hi {customerName}, bill {receiptNumber} from {gymName}.",
        samples={"customerName": "Ana", "receiptNumber": "EZT-1", "gymName": "Core"},
        header_type="IMAGE",
    )

    FakeProvider.set_numbers(
        [
            PhoneNumberInfo(phone_number_id="pn_a", waba_id="waba_a", display_number="+919000000001"),
            PhoneNumberInfo(phone_number_id="pn_b", waba_id="waba_b", display_number="+919000000002"),
        ]
    )
    await client.put("/api/whatsapp/connection", json={"apiKey": "good_key_a_1111", "phoneNumberId": "pn_a"}, headers=gym_a.owner_headers)
    await client.put("/api/whatsapp/connection", json={"apiKey": "good_key_b_2222", "phoneNumberId": "pn_b"}, headers=gym_b.owner_headers)

    await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)
    await client.post("/api/whatsapp/templates/submit", headers=gym_b.owner_headers)
    FakeProvider.set_template_status("waba_a", tpl_test["name"], "APPROVED")
    FakeProvider.set_template_status("waba_a", tpl_bill["name"], "APPROVED")
    FakeProvider.set_template_status("waba_b", tpl_test["name"], "APPROVED")
    await client.post("/api/whatsapp/templates/refresh", headers=gym_a.owner_headers)
    await client.post("/api/whatsapp/templates/refresh", headers=gym_b.owner_headers)

    # 1. SKIP LOCKED claim across two concurrent transactions
    r1 = await client.post("/api/whatsapp/test", json={"standardTemplateId": tpl_test["id"], "phone": "9876543210"}, headers=gym_a.owner_headers)
    r2 = await client.post("/api/whatsapp/test", json={"standardTemplateId": tpl_bill["id"], "phone": "9876543211"}, headers=gym_a.owner_headers)
    msg1_id = UUID(r1.json()["messageId"])
    msg2_id = UUID(r2.json()["messageId"])

    async with session_factory() as s1, session_factory() as s2:
        # Hold row lock in s1 without committing yet via explicit select for update
        locked = (
            await s1.execute(
                select(WhatsAppMessage.id)
                .where(WhatsAppMessage.id == msg1_id)
                .with_for_update()
            )
        ).scalars().first()
        assert locked == msg1_id

        claimed_s2 = await claim_due_messages(s2, limit=10)
        assert claimed_s2 == [msg2_id]
        await s1.rollback()

    # Reset msg2 back to QUEUED, test stale SENDING requeue
    await db_session.execute(
        update(WhatsAppMessage)
        .where(WhatsAppMessage.id == msg2_id)
        .values(status="SENDING", nextAttemptAt=datetime.now(timezone.utc) - timedelta(minutes=6), attempts=0)
    )
    await db_session.commit()
    requeued = await requeue_stale_sending(db_session)
    assert requeued == 1

    # 2. Stop switch prevents sending
    await client.put("/api/superadmin/whatsapp/sending", json={"stopped": True}, headers=sa_headers)
    assert await run_send_batch(session_factory) == 0
    await client.put("/api/superadmin/whatsapp/sending", json={"stopped": False}, headers=sa_headers)

    # 3. Normal send sends duplicate_key == str(msg.id) and uploads media for IMAGE
    sent_count = await run_send_batch(session_factory)
    assert sent_count == 2
    sent_calls = FakeProvider.sent_messages()
    assert {c["duplicate_key"] for c in sent_calls} == {str(msg1_id), str(msg2_id)}
    bill_call = next(c for c in sent_calls if c["duplicate_key"] == str(msg2_id))
    assert bill_call["components"][0]["type"] == "header"
    assert bill_call["components"][0]["parameters"][0]["image"]["id"].startswith("media_")

    # 4. TEMPORARY retry schedule (1, 5, 30, 120m -> FAILED)
    r3 = await client.post("/api/whatsapp/test", json={"standardTemplateId": tpl_test["id"], "phone": "9876543212"}, headers=gym_a.owner_headers)
    msg3_id = UUID(r3.json()["messageId"])
    base_now = datetime.now(timezone.utc) + timedelta(seconds=1)

    for expected_delay in (1, 5, 30, 120):
        FakeProvider.queue_failure(
            "send_template_message",
            ProviderError("503", "Provider down", ProviderErrorKind.TEMPORARY),
            count=1,
        )
        await run_send_batch(session_factory, now=base_now)
        db_session.expire_all()
        m3 = (await db_session.execute(select(WhatsAppMessage).where(WhatsAppMessage.id == msg3_id))).scalars().first()
        assert m3.status == "QUEUED"
        assert m3.nextAttemptAt == base_now + timedelta(minutes=expected_delay)
        base_now = m3.nextAttemptAt

    # 5th failure -> FAILED
    FakeProvider.queue_failure(
        "send_template_message",
        ProviderError("503", "Provider down", ProviderErrorKind.TEMPORARY),
        count=1,
    )
    await run_send_batch(session_factory, now=base_now)
    db_session.expire_all()
    m3 = (await db_session.execute(select(WhatsAppMessage).where(WhatsAppMessage.id == msg3_id))).scalars().first()
    assert m3.status == "FAILED"
    assert m3.failedAt is not None

    # 5. One failing connection (AUTH) sets connection ERROR + TEST FAILED without stopping Gym B
    r_a_fail = await client.post("/api/whatsapp/test", json={"standardTemplateId": tpl_test["id"], "phone": "9876543213"}, headers=gym_a.owner_headers)
    r_b_ok = await client.post("/api/whatsapp/test", json={"standardTemplateId": tpl_test["id"], "phone": "9876543214"}, headers=gym_b.owner_headers)
    FakeProvider.queue_key_failure(
        "good_key_a_1111",
        ProviderError("412", "Revoked key", ProviderErrorKind.AUTH),
        count=1,
    )
    await run_send_batch(session_factory, now=datetime.now(timezone.utc) + timedelta(minutes=1))
    db_session.expire_all()

    conn_a = (await db_session.execute(select(WhatsAppConnection).where(WhatsAppConnection.gymId == UUID(gym_a.id)))).scalars().first()
    conn_b = (await db_session.execute(select(WhatsAppConnection).where(WhatsAppConnection.gymId == UUID(gym_b.id)))).scalars().first()
    msg_a = (await db_session.execute(select(WhatsAppMessage).where(WhatsAppMessage.id == UUID(r_a_fail.json()["messageId"])))).scalars().first()
    msg_b = (await db_session.execute(select(WhatsAppMessage).where(WhatsAppMessage.id == UUID(r_b_ok.json()["messageId"])))).scalars().first()

    assert conn_a.status == "ERROR"
    assert msg_a.status == "FAILED"
    assert conn_b.status == "CONNECTED"
    assert msg_b.status == "ACCEPTED"

    # 6. Periodic report check & advisory lock
    await db_session.execute(
        update(WhatsAppMessage)
        .where(WhatsAppMessage.id == msg_b.id)
        .values(createdAt=datetime.now(timezone.utc) - timedelta(hours=2))
    )
    await db_session.commit()
    FakeProvider.set_report(
        msg_b.requestId,
        MessageReportResult(request_id=msg_b.requestId, wamid=msg_b.wamid, status="DELIVERED", cost_actual=Decimal("0.2500")),
    )
    ran = await run_periodic_job(
        "message_reports",
        3600,
        lambda: check_stale_messages_job(session_factory),
        session_factory=session_factory,
    )
    assert ran is True
    msg_b_id = msg_b.id
    db_session.expire_all()
    msg_b = (await db_session.execute(select(WhatsAppMessage).where(WhatsAppMessage.id == msg_b_id))).scalars().first()
    assert msg_b.status == "DELIVERED"
    assert msg_b.costActual == Decimal("0.2500")

    # Pending & all template sync jobs run cleanly
    await refresh_pending_templates_job(session_factory)
    await refresh_all_templates_job(session_factory)


async def test_webhook_secret_order_bad_json_and_wrong_connection(
    client: AsyncClient,
    gym_a: GymContext,
    gym_b: GymContext,
    sa_headers: dict[str, str],
    db_session: AsyncSession,
    monkeypatch,
):
    monkeypatch.setattr(settings, "PUBLIC_API_URL", "https://api.example.com")
    tpl = await _create_and_publish(client, sa_headers)

    FakeProvider.set_numbers(
        [
            PhoneNumberInfo(phone_number_id="pn_a", waba_id="waba_a"),
            PhoneNumberInfo(phone_number_id="pn_b", waba_id="waba_b"),
        ]
    )
    await client.put("/api/whatsapp/connection", json={"apiKey": "key_a_1111", "phoneNumberId": "pn_a"}, headers=gym_a.owner_headers)
    await client.put("/api/whatsapp/connection", json={"apiKey": "key_b_2222", "phoneNumberId": "pn_b"}, headers=gym_b.owner_headers)
    conn_a = (await db_session.execute(select(WhatsAppConnection).where(WhatsAppConnection.gymId == UUID(gym_a.id)))).scalars().first()
    conn_b = (await db_session.execute(select(WhatsAppConnection).where(WhatsAppConnection.gymId == UUID(gym_b.id)))).scalars().first()

    msg = WhatsAppMessage(
        id=uuid4(),
        connectionId=conn_a.id,
        gymId=UUID(gym_a.id),
        kind="TEST",
        phone="+919876543210",
        status="ACCEPTED",
        dedupeKey=f"wh-test-{uuid4()}",
        requestId="req_wh_1",
        wamid="wamid.wh1",
    )
    db_session.add(msg)
    await db_session.commit()
    msg_id = msg.id  # expire_all() below makes msg.id unreadable
    conn_a_id, secret_a = conn_a.id, conn_a.webhookSecret

    # Unknown connection or wrong secret -> 404
    assert (await client.post(f"/api/public/whatsapp/fast2sms/{uuid4()}", json={"request_id": "req_wh_1"})).status_code == 404
    assert (
        await client.post(
            f"/api/public/whatsapp/fast2sms/{conn_a.id}",
            json={"request_id": "req_wh_1"},
            headers={"X-Eztrack-Webhook-Secret": "wrong"},
        )
    ).status_code == 404

    # > 64 KB -> 413
    r_big = await client.post(
        f"/api/public/whatsapp/fast2sms/{conn_a.id}",
        content=b"{" + b"a" * (65 * 1024),
        headers={"X-Eztrack-Webhook-Secret": conn_a.webhookSecret, "Content-Type": "application/json"},
    )
    assert r_big.status_code == 413

    # Bad JSON -> 200 and no change
    r_bad_json = await client.post(
        f"/api/public/whatsapp/fast2sms/{conn_a.id}",
        content=b"not-json{{{",
        headers={"X-Eztrack-Webhook-Secret": conn_a.webhookSecret, "Content-Type": "application/json"},
    )
    assert r_bad_json.status_code == 200

    # Wrong connection cannot update Gym A's message
    await client.post(
        f"/api/public/whatsapp/fast2sms/{conn_b.id}",
        json={"request_id": "req_wh_1", "status": "READ"},
        headers={"X-Eztrack-Webhook-Secret": conn_b.webhookSecret},
    )
    db_session.expire_all()
    m = (await db_session.execute(select(WhatsAppMessage).where(WhatsAppMessage.id == msg_id))).scalars().first()
    assert m.status == "ACCEPTED"

    # Incoming message ignored
    await client.post(
        f"/api/public/whatsapp/fast2sms/{conn_a_id}",
        json={"request_id": "req_wh_1", "webhook_type": "incoming_message", "status": "FAILED"},
        headers={"X-Eztrack-Webhook-Secret": secret_a},
    )
    db_session.expire_all()
    assert (await db_session.execute(select(WhatsAppMessage.status).where(WhatsAppMessage.id == msg_id))).scalar() == "ACCEPTED"

    # Forward order: SENT -> DELIVERED -> ignore late SENT -> ignore late FAILED -> READ
    for status_str, extra in (
        ("SENT", {}),
        ("DELIVERED", {"amount_debited": "0.25"}),
        ("SENT", {}),
        ("FAILED", {"error_message": "late error"}),
        ("READ", {}),
    ):
        r_wh = await client.post(
            f"/api/public/whatsapp/fast2sms/{conn_a_id}",
            json={"message_id": "wamid.wh1", "status": status_str, **extra},
            headers={"X-Eztrack-Webhook-Secret": secret_a},
        )
        assert r_wh.status_code == 200

    db_session.expire_all()
    m = (await db_session.execute(select(WhatsAppMessage).where(WhatsAppMessage.id == msg_id))).scalars().first()
    assert m.status == "READ"
    assert m.costActual == Decimal("0.2500")
    assert m.sentAt is not None
    assert m.deliveredAt is not None
    assert m.readAt is not None
    assert m.failedAt is None


async def test_readonly_gym_423_disconnect_and_gym_purge(
    client: AsyncClient,
    gym_a: GymContext,
    gym_b: GymContext,
    sa_headers: dict[str, str],
    db_session: AsyncSession,
    monkeypatch,
):
    monkeypatch.setattr(settings, "PUBLIC_API_URL", "https://api.example.com")
    tpl = await _create_and_publish(client, sa_headers)
    await _seed_rates(db_session)

    FakeProvider.set_numbers(
        [
            PhoneNumberInfo(phone_number_id="pn_a", waba_id="waba_a"),
            PhoneNumberInfo(phone_number_id="pn_b", waba_id="waba_b"),
        ]
    )
    await client.put("/api/whatsapp/connection", json={"apiKey": "key_a_1111", "phoneNumberId": "pn_a"}, headers=gym_a.owner_headers)
    await client.put("/api/whatsapp/connection", json={"apiKey": "key_b_2222", "phoneNumberId": "pn_b"}, headers=gym_b.owner_headers)
    await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)
    await client.post("/api/whatsapp/templates/submit", headers=gym_b.owner_headers)
    FakeProvider.set_template_status("waba_a", tpl["name"], "APPROVED")
    await client.post("/api/whatsapp/templates/refresh", headers=gym_a.owner_headers)

    await client.post("/api/whatsapp/test", json={"standardTemplateId": tpl["id"], "phone": "9876543210"}, headers=gym_a.owner_headers)

    # Disconnect cancels QUEUED and keeps message history
    assert (await client.delete("/api/whatsapp/connection", headers=gym_a.owner_headers)).status_code == 200
    assert (await db_session.execute(select(WhatsAppConnection).where(WhatsAppConnection.gymId == UUID(gym_a.id)))).scalars().first() is None
    hist = (await db_session.execute(select(WhatsAppMessage).where(WhatsAppMessage.gymId == UUID(gym_a.id)))).scalars().all()
    assert len(hist) == 1
    assert hist[0].status == "CANCELLED"

    # Read-only gym gets 423 on write routes, while webhook still succeeds
    await set_setting(
        db_session,
        "maintenance",
        {
            "noticeActive": False,
            "noticeMessage": "",
            "noticeStartsAt": None,
            "noticeEndsAt": None,
            "restrictActive": True,
            "restrictMessage": "Read only maintenance",
            "restrictStartsAt": (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat(),
            "restrictEndsAt": (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(),
        },
    )
    invalidate_gym_access_cache()  # The superadmin route does this.
    r_423 = await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": "key_a_1111", "phoneNumberId": "pn_a"},
        headers=gym_a.owner_headers,
    )
    assert r_423.status_code == 423

    conn_b = (await db_session.execute(select(WhatsAppConnection).where(WhatsAppConnection.gymId == UUID(gym_b.id)))).scalars().first()
    r_wh = await client.post(
        f"/api/public/whatsapp/fast2sms/{conn_b.id}",
        json={"request_id": "none", "status": "SENT"},
        headers={"X-Eztrack-Webhook-Secret": conn_b.webhookSecret},
    )
    assert r_wh.status_code == 200

    # Gym purge deletes Gym B's WhatsApp rows without failing or deleting standard templates / rates
    await db_session.execute(
        update(GymSubscription)
        .where(GymSubscription.gymId == UUID(gym_b.id))
        .values(status="trial", trialEndsAt=datetime.now(timezone.utc) - timedelta(days=10))
    )
    db_session.add(
        WhatsAppMessage(
            connectionId=conn_b.id,
            gymId=UUID(gym_b.id),
            kind="TEST",
            phone="+919876543219",
            status="SENT",
            dedupeKey=f"purge-{uuid4()}",
        )
    )
    await db_session.commit()

    counts = await purge_gym_data(db_session, gym_b.id, require_trial=True)
    assert counts["WhatsAppConnection"] == 1
    assert counts["WhatsAppApiTemplate"] == 1
    assert counts["WhatsAppMessage"] == 1
    assert (await db_session.execute(select(Gym).where(Gym.id == UUID(gym_b.id)))).scalars().first() is None
    assert (await db_session.execute(select(WhatsAppStandardTemplate))).scalars().first() is not None
    assert (await db_session.execute(select(WhatsAppRate))).scalars().first() is not None


async def test_superadmin_rates_and_validate_endpoint(
    client: AsyncClient,
    sa_headers: dict[str, str],
):
    r_val = await client.post(
        "/api/superadmin/whatsapp/templates/validate",
        json={
            "category": "UTILITY",
            "body": "Hi {customerName}, special discount at {gymName}.",
            "samples": {"customerName": "Ana", "gymName": "Core"},
        },
        headers=sa_headers,
    )
    assert r_val.status_code == 200
    assert r_val.json()["valid"] is True
    assert r_val.json()["warnings"]

    r_put = await client.put(
        "/api/superadmin/whatsapp/rates",
        json={"rates": [{"provider": "FAST2SMS", "category": "UTILITY", "unit": "INR", "cost": 0.30}]},
        headers=sa_headers,
    )
    assert r_put.status_code == 200
    r_get = await client.get("/api/superadmin/whatsapp/rates", headers=sa_headers)
    assert r_get.status_code == 200
    assert r_get.json()[0]["cost"] == 0.3


async def _connected_test_message(client, gym, sa_headers, *, use="ADMISSION", header_type="NONE"):
    """Connect the gym, approve one template and queue one test message."""
    tpl = await _create_and_publish(client, sa_headers, use=use, header_type=header_type)
    r = await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": "good_key_1111", "phoneNumberId": "pn_fake_1"},
        headers=gym.owner_headers,
    )
    assert r.status_code == 200, r.text
    await client.post("/api/whatsapp/templates/submit", headers=gym.owner_headers)
    FakeProvider.set_template_status("waba_fake_1", tpl["name"], "APPROVED")
    await client.post("/api/whatsapp/templates/refresh", headers=gym.owner_headers)
    r = await client.post(
        "/api/whatsapp/test",
        json={"standardTemplateId": tpl["id"], "phone": "9876543210"},
        headers=gym.owner_headers,
    )
    assert r.status_code == 200, r.text
    return UUID(r.json()["messageId"])


async def _load_message(factory, msg_id) -> WhatsAppMessage:
    async with factory() as db:
        return (
            await db.execute(select(WhatsAppMessage).where(WhatsAppMessage.id == msg_id))
        ).scalars().first()


async def test_job_claim_runs_once_per_interval_and_is_not_a_setting(
    client: AsyncClient, sa_headers, db_session, test_engine
):
    factory = _make_session_factory(test_engine)
    runs: list[int] = []

    async def job():
        runs.append(1)

    results = await asyncio.gather(
        run_periodic_job("all_templates", 3600, job, session_factory=factory),
        run_periodic_job("all_templates", 3600, job, session_factory=factory),
    )
    assert sorted(results) == [False, True]
    assert await run_periodic_job("all_templates", 3600, job, session_factory=factory) is False
    assert len(runs) == 1

    await db_session.execute(
        update(PlatformSetting)
        .where(PlatformSetting.key == "whatsapp_job_all_templates")
        .values(updatedAt=datetime.now(timezone.utc) - timedelta(hours=2))
    )
    await db_session.commit()
    assert await run_periodic_job("all_templates", 3600, job, session_factory=factory) is True

    r = await client.get("/api/superadmin/settings", headers=sa_headers)
    assert r.status_code == 200
    assert "whatsapp_job_" not in r.text


async def test_image_retry_sends_the_same_request(
    client: AsyncClient, gym_a: GymContext, sa_headers, test_engine
):
    factory = _make_session_factory(test_engine)
    msg_id = await _connected_test_message(
        client, gym_a, sa_headers, use="RENEWAL", header_type="IMAGE"
    )
    FakeProvider.queue_failure(
        "send_template_message", ProviderError("TIMEOUT", "Timed out", ProviderErrorKind.TEMPORARY)
    )
    await run_send_batch(factory)
    first = await _load_message(factory, msg_id)
    assert first.status == "QUEUED"
    media_id = first.params["_mediaId"]

    await run_send_batch(factory, now=first.nextAttemptAt)
    assert FakeProvider.sent_messages()[0]["components"][0]["parameters"][0]["image"]["id"] == media_id


async def test_stop_switch_of_other_process_and_repeated_crash(
    client: AsyncClient, gym_a: GymContext, sa_headers, db_session, test_engine
):
    factory = _make_session_factory(test_engine)
    msg_id = await _connected_test_message(client, gym_a, sa_headers)

    # The other process writes the row. This process has "not stopped" in its cache.
    assert await get_setting(db_session, "whatsapp_sending") == {"stopped": False}
    db_session.add(PlatformSetting(key="whatsapp_sending", value={"stopped": True}))
    await db_session.commit()
    assert await run_send_batch(factory) == 0
    assert FakeProvider.sent_messages() == []

    # A row that stays in SENDING after all attempts is not sent again.
    await db_session.execute(
        update(WhatsAppMessage)
        .where(WhatsAppMessage.id == msg_id)
        .values(status="SENDING", attempts=5, nextAttemptAt=datetime.now(timezone.utc) - timedelta(minutes=6))
    )
    await db_session.commit()
    assert await requeue_stale_sending(db_session) == 0
    assert (await _load_message(factory, msg_id)).status == "UNKNOWN"


async def test_validation_error_does_not_repeat_the_api_key(
    client: AsyncClient, gym_a: GymContext
):
    for body in (
        {"apiKey": "secret_key_7777"},
        {"apiKey": "secret key 7777", "phoneNumberId": "pn_fake_1"},
        {"apiKey": "secret_key_7777" + "x" * 600, "phoneNumberId": "pn_fake_1"},
    ):
        r = await client.put("/api/whatsapp/connection", json=body, headers=gym_a.owner_headers)
        assert r.status_code == 422
        assert "7777" not in r.text


async def test_webhook_secret_is_kept_when_create_answer_is_unknown(
    client: AsyncClient, gym_a: GymContext, db_session, monkeypatch
):
    monkeypatch.setattr(settings, "PUBLIC_API_URL", "https://api.example.com")
    FakeProvider.queue_failure(
        "create_webhook", ProviderError("UNKNOWN_RESPONSE", "?", ProviderErrorKind.UNKNOWN)
    )
    r = await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": "good_key_1111", "phoneNumberId": "pn_fake_1"},
        headers=gym_a.owner_headers,
    )
    assert r.status_code == 200
    assert r.json()["webhookConnected"] is False
    assert r.json()["lastError"].startswith("Webhook setup failed")
    conn = (await db_session.execute(select(WhatsAppConnection))).scalars().first()
    assert conn.webhookSecret


async def _seed_eight_templates_and_connect(
    client: AsyncClient,
    gym: GymContext,
    sa_headers: dict[str, str],
    db_session: AsyncSession,
    monkeypatch,
) -> list[str]:
    """Publish 8 templates, extend active uses for the test, and connect the gym."""
    for use in TEMPLATE_USES:
        await _create_and_publish(client, sa_headers, use=use)

    extra_tpl = WhatsAppStandardTemplate(
        use="BILL",
        version=1,
        name="ez_bill_v1",
        language="en",
        category="UTILITY",
        body="Hello {customerName}, test from {gymName}.",
        variables=["customerName", "gymName"],
        samples={"customerName": "Rahul", "gymName": "Iron Gym"},
        headerType="NONE",
        isPublished=True,
    )
    db_session.add(extra_tpl)
    await db_session.commit()

    all_uses = (*TEMPLATE_USES, "BILL")
    monkeypatch.setattr(wa_service, "TEMPLATE_USES", all_uses)

    r_conn = await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": "good_key_1111", "phoneNumberId": "pn_fake_1"},
        headers=gym.owner_headers,
    )
    assert r_conn.status_code == 200, r_conn.text
    return list(all_uses)


async def test_submit_eight_templates_concurrency_limit_and_order(
    client: AsyncClient,
    gym_a: GymContext,
    sa_headers: dict[str, str],
    db_session: AsyncSession,
    monkeypatch,
):
    expected_uses = await _seed_eight_templates_and_connect(
        client, gym_a, sa_headers, db_session, monkeypatch
    )

    orig_create = FakeProvider.create_template
    active = 0
    max_active = 0

    async def delayed_create(self, waba_id, name, language, category, components):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        try:
            await asyncio.sleep(0.15 if active == 1 else 0.05)  # The first call ends last.
            return await orig_create(self, waba_id, name, language, category, components)
        finally:
            active -= 1

    monkeypatch.setattr(FakeProvider, "create_template", delayed_create)

    r_sub = await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)
    assert r_sub.status_code == 200, r_sub.text
    results = r_sub.json()["results"]

    assert 1 < max_active <= 4
    assert len(results) == 8
    assert [item["use"] for item in results] == expected_uses
    assert all(item["ok"] for item in results)
    saved = (await db_session.execute(select(WhatsAppApiTemplate))).scalars().all()
    assert len(saved) == 8


async def test_submit_rejected_call_does_not_stop_others_and_lists_once(
    client: AsyncClient,
    gym_a: GymContext,
    sa_headers: dict[str, str],
    db_session: AsyncSession,
    monkeypatch,
):
    expected_uses = await _seed_eight_templates_and_connect(
        client, gym_a, sa_headers, db_session, monkeypatch
    )

    orig_create = FakeProvider.create_template
    orig_list = FakeProvider.list_templates
    list_calls = 0

    async def delayed_create(self, waba_id, name, language, category, components):
        await asyncio.sleep(0.02)
        return await orig_create(self, waba_id, name, language, category, components)

    async def counted_list(self, waba_id):
        nonlocal list_calls
        list_calls += 1
        return await orig_list(self, waba_id)

    monkeypatch.setattr(FakeProvider, "create_template", delayed_create)
    monkeypatch.setattr(FakeProvider, "list_templates", counted_list)

    FakeProvider.queue_failure(
        "create_template",
        ProviderError("400", "Template rejected", ProviderErrorKind.INVALID),
        count=1,
    )
    r_sub = await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)
    assert r_sub.status_code == 200, r_sub.text
    results = r_sub.json()["results"]

    assert len(results) == 8
    assert [item["use"] for item in results] == expected_uses
    assert sum(1 for item in results if item["ok"]) == 7
    assert sum(1 for item in results if not item["ok"]) == 1

    # Re-submit with two templates already on the provider: list_templates runs once.
    failed_item = next(item for item in results if not item["ok"])
    succeeded_item = next(item for item in results if item["ok"])
    FakeProvider.set_template_status("waba_fake_1", failed_item["name"], "APPROVED")
    FakeProvider.queue_failure(
        "create_template",
        ProviderError("2388024", "Template name already exists.", ProviderErrorKind.INVALID),
        count=1,
    )
    await db_session.execute(
        update(WhatsAppApiTemplate)
        .where(
            WhatsAppApiTemplate.standardTemplateId == UUID(succeeded_item["standardTemplateId"])
        )
        .values(status="REJECTED")
    )
    await db_session.commit()

    r_sub2 = await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)
    assert r_sub2.status_code == 200, r_sub2.text
    results2 = r_sub2.json()["results"]
    assert list_calls == 1
    assert [item["name"] for item in results2] == [
        item["name"]
        for item in results
        if item["name"] in (failed_item["name"], succeeded_item["name"])
    ]
    assert all(item["ok"] for item in results2)


async def test_submit_auth_error_stops_unstarted_calls(
    client: AsyncClient,
    gym_a: GymContext,
    sa_headers: dict[str, str],
    db_session: AsyncSession,
    monkeypatch,
):
    expected_uses = await _seed_eight_templates_and_connect(
        client, gym_a, sa_headers, db_session, monkeypatch
    )

    orig_create = FakeProvider.create_template
    started_calls = 0

    async def delayed_create(self, waba_id, name, language, category, components):
        nonlocal started_calls
        started_calls += 1
        await asyncio.sleep(0.05)
        return await orig_create(self, waba_id, name, language, category, components)

    monkeypatch.setattr(FakeProvider, "create_template", delayed_create)
    FakeProvider.queue_failure(
        "create_template",
        ProviderError("412", "Invalid API key.", ProviderErrorKind.AUTH),
        count=1,
    )

    r_sub = await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)
    assert r_sub.status_code == 200, r_sub.text
    results = r_sub.json()["results"]

    assert 1 <= started_calls <= 4
    assert len(results) == 8
    assert [item["use"] for item in results] == expected_uses

    auth_text = "Wrong API key. Check your key in Fast2SMS."
    assert all(not item["ok"] and item["error"] == auth_text for item in results[4:])

    conn = (
        await db_session.execute(
            select(WhatsAppConnection).where(WhatsAppConnection.gymId == UUID(gym_a.id))
        )
    ).scalars().first()
    assert conn.status == "ERROR"
    assert conn.lastError == auth_text


async def test_submit_unexpected_exception_still_saves_good_results(
    client: AsyncClient,
    gym_a: GymContext,
    sa_headers: dict[str, str],
    db_session: AsyncSession,
    test_engine,
    monkeypatch,
):
    await _seed_eight_templates_and_connect(
        client, gym_a, sa_headers, db_session, monkeypatch
    )

    orig_create = FakeProvider.create_template

    async def failing_create(self, waba_id, name, language, category, components):
        await asyncio.sleep(0.02)
        if name == "ez_renewal_v1":
            raise RuntimeError("boom")
        return await orig_create(self, waba_id, name, language, category, components)

    monkeypatch.setattr(FakeProvider, "create_template", failing_create)

    conn = (
        await db_session.execute(
            select(WhatsAppConnection).where(WhatsAppConnection.gymId == UUID(gym_a.id))
        )
    ).scalars().first()

    with pytest.raises(RuntimeError, match="boom"):
        await wa_service.submit_templates_for_connection(db_session, conn)

    session_factory = _make_session_factory(test_engine)
    async with session_factory() as verify_db:
        saved = (
            await verify_db.execute(
                select(WhatsAppApiTemplate).where(WhatsAppApiTemplate.connectionId == conn.id)
            )
        ).scalars().all()
    assert len(saved) == 7
