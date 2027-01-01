"""The manual phone share uses the published superadmin template texts."""

from datetime import datetime, timedelta
from decimal import Decimal
from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy import event, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, make_csrf_headers
from models import (
    Branch,
    Invoice,
    Member,
    WhatsAppApiTemplate,
    WhatsAppConnection,
    WhatsAppStandardTemplate,
    WhatsAppTemplate,
)
from routers import whatsapp_templates as wa_router
from services.whatsapp.manual_templates import USE_BY_TYPE, get_published_texts
from test_whatsapp_expiry_templates import _extract_whatsapp_text

BLOCKED = "The EZTRACK administrator writes this template. You cannot change it here."


async def _standard(db: AsyncSession, use: str, body: str, version: int = 1, published: bool = True):
    row = WhatsAppStandardTemplate(
        id=uuid4(), use=use, version=version, name=f"ez_{use.lower()}_v{version}",
        body=body, variables=[], samples={}, isPublished=published,
    )
    db.add(row)
    await db.commit()
    return row


async def _set_phone(db: AsyncSession, gym: GymContext, phone=None, whatsapp=None):
    await db.execute(
        update(Branch).where(Branch.id == UUID(gym.branch_id)).values(phone=phone, whatsapp=whatsapp)
    )
    await db.commit()


async def _texts(client: AsyncClient, gym: GymContext) -> dict[str, str]:
    wa_router._initialized_gyms.clear()
    r = await client.get("/api/whatsapp-templates", headers=gym.owner_headers)
    assert r.status_code == 200, r.text
    for item in r.json():
        assert set(item) == {"id", "templateType", "messageTemplate", "isActive"}
    return {t["templateType"]: t["messageTemplate"] for t in r.json()}


async def test_each_type_uses_its_published_template_and_writes_nothing(
    client: AsyncClient, gym_a: GymContext, db_session: AsyncSession
):
    # With no published template the texts of the gym apply, as before.
    await _standard(db_session, "ADMISSION", "Draft {gymName}.", published=False)
    assert await _texts(client, gym_a) == wa_router.DEFAULT_TEMPLATES

    for t_type, use in USE_BY_TYPE.items():
        await _standard(db_session, use, f"Standard {t_type} for {{customerName}}.", version=2)
    await _standard(db_session, "PLAN_EXPIRY", "Not used.")

    # No WhatsApp connection exists here.
    texts = await _texts(client, gym_a)
    assert texts == {t: f"Standard {t} for {{customerName}}." for t in USE_BY_TYPE}
    for t_type in USE_BY_TYPE:
        r = await client.get(f"/api/whatsapp-templates/{t_type}", headers=gym_a.owner_headers)
        assert r.json()["messageTemplate"] == texts[t_type]

    saved = (await db_session.execute(select(WhatsAppTemplate))).scalars().all()
    assert {r.templateType: r.messageTemplate for r in saved} == wa_router.DEFAULT_TEMPLATES


async def test_newest_published_wins_and_approval_has_no_effect(
    client: AsyncClient, gym_a: GymContext, db_session: AsyncSession
):
    v1 = await _standard(db_session, "RENEWAL", "Version one.")
    await _standard(db_session, "RENEWAL", "Version two.", version=2)
    await _standard(db_session, "RENEWAL", "Draft three.", version=3, published=False)
    conn = WhatsAppConnection(
        id=uuid4(), gymId=UUID(gym_a.id), apiKeyEncrypted="x", apiKeyLast4="1111", phoneNumberId="pn_m"
    )
    db_session.add(conn)
    await db_session.flush()
    api = WhatsAppApiTemplate(connectionId=conn.id, standardTemplateId=v1.id, status="APPROVED")
    db_session.add(api)
    await db_session.commit()

    # An approved old version does not replace the newest published text.
    for status in ("APPROVED", "PENDING", "REJECTED"):
        api.status = status
        await db_session.commit()
        assert (await _texts(client, gym_a))["Renewal"] == "Version two."


async def test_each_gym_gets_its_own_phone_and_empty_phone_is_clean(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext, db_session: AsyncSession
):
    await _standard(db_session, "PLAN_BEFORE", "Ends on {expiryDate}. For help, call {gymPhone}. Thank you.")
    await _standard(db_session, "ADMISSION", "Hi {customerName}, call {gymPhone}. Bye.")

    await _set_phone(db_session, gym_a, phone="9000000001", whatsapp="9000000009")
    await _set_phone(db_session, gym_b, phone="  ", whatsapp="9000000002")
    for gym, phone in ((gym_a, "9000000001"), (gym_b, "9000000002")):
        texts = await _texts(client, gym)
        assert texts["Membership Expiring"] == f"Ends on {{expiryDate}}. For help, call {phone}. Thank you."

    await _set_phone(db_session, gym_a)
    texts = await _texts(client, gym_a)
    assert texts["Membership Expiring"] == "Ends on {expiryDate}. Thank you."
    assert texts["Admission"] == "Hi {customerName}, call the gym. Bye."


async def test_lookup_is_one_query(gym_a: GymContext, db_session: AsyncSession, test_engine):
    for use in USE_BY_TYPE.values():
        await _standard(db_session, use, "Call {gymPhone}. Bye.")
    statements: list[str] = []

    def count(conn, cursor, statement, *args):
        statements.append(statement)

    event.listen(test_engine.sync_engine, "before_cursor_execute", count)
    try:
        assert len(await get_published_texts(db_session, UUID(gym_a.id))) == len(USE_BY_TYPE)
    finally:
        event.remove(test_engine.sync_engine, "before_cursor_execute", count)
    assert len(statements) == 1


async def test_put_is_blocked_only_when_a_template_is_published(
    client: AsyncClient, gym_a: GymContext, db_session: AsyncSession
):
    headers = make_csrf_headers(gym_a.owner_token)
    url = "/api/whatsapp-templates/Protein"
    await _standard(db_session, "PROTEIN", "Draft.", published=False)
    r = await client.put(url, json={"messageTemplate": "My text."}, headers=headers)
    assert r.status_code == 200, r.text
    assert r.json()["messageTemplate"] == "My text."

    await _standard(db_session, "PROTEIN", "Standard text.", version=2)
    for body in ({"messageTemplate": "Other."}, {"isActive": False}):
        r = await client.put(url, json=body, headers=headers)
        assert (r.status_code, r.json()["detail"]) == (409, BLOCKED)
    row = (
        await db_session.execute(
            select(WhatsAppTemplate).where(
                WhatsAppTemplate.gymId == UUID(gym_a.id), WhatsAppTemplate.templateType == "Protein"
            )
        )
    ).scalars().one()
    assert (row.messageTemplate, row.isActive) == ("My text.", True)

    # Another type has no published template, so its editor still works.
    r = await client.put(
        "/api/whatsapp-templates/Renewal", json={"messageTemplate": "Mine."}, headers=headers
    )
    assert r.status_code == 200, r.text


async def test_bulk_reminder_uses_published_texts(
    client: AsyncClient, gym_a: GymContext, db_session: AsyncSession
):
    today = datetime.now().date()
    expiry, due = today + timedelta(days=3), today - timedelta(days=2)
    member = Member(
        id=uuid4(), gymId=UUID(gym_a.id), Name="Aarav", Mobile="+919876543210",
        NextDuedate=expiry, status_computed="Active", isDeleted=False,
    )
    db_session.add(member)
    await db_session.flush()
    db_session.add(
        Invoice(
            id=uuid4(), gymId=UUID(gym_a.id), memberId=member.id, branchId=UUID(gym_a.branch_id),
            customerName="Aarav", subTotal=Decimal("1500.00"), total=Decimal("1500.00"),
            paidAmount=Decimal("500.00"), status="PARTIAL", dueDate=due, isDeleted=False,
        )
    )
    # The old switch of the gym is off. It does not hide the superadmin text.
    db_session.add(
        WhatsAppTemplate(
            gymId=UUID(gym_a.id), templateType="Membership Expiring",
            messageTemplate="Old text.", isActive=False,
        )
    )
    await db_session.commit()
    await _set_phone(db_session, gym_a, phone="9000000001")
    await _standard(
        db_session, "PLAN_BEFORE",
        "Hi {customerName}, {gymName}: {expiryDate} ({daysLeft} days). Call {gymPhone}. Thank you.",
    )
    await _standard(
        db_session, "PLAN_GRACE",
        "Hi {customerName}, {gymName}: ended {expiryDate}. Call {gymPhone}. Rs {balance}{receiptNumber}.",
    )

    headers = make_csrf_headers(gym_a.owner_token)
    for kind, expected in (
        (
            "expiring",
            f"Hi Aarav, {gym_a.gymname}: {expiry:%d/%m/%Y} (3 days). Call 9000000001. Thank you.",
        ),
        ("overdue", f"Hi Aarav, {gym_a.gymname}: ended {due:%d/%m/%Y}. Call 9000000001. Rs 1000.00."),
    ):
        r = await client.post(
            f"/api/automation/bulk-whatsapp-reminder?reminder_type={kind}&days=7", headers=headers
        )
        assert r.status_code == 200, r.text
        link = r.json()[0]["link"]
        assert _extract_whatsapp_text(link) == expected
