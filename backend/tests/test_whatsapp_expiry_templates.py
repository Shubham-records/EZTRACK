"""Tests for WhatsApp expiry templates and bulk reminder template rendering."""

from datetime import datetime, timedelta
from decimal import Decimal
import urllib.parse
from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy import select

from conftest import GymContext, make_csrf_headers
from models import Invoice, Member, WhatsAppTemplate
from routers import whatsapp_templates as wa_router


def _extract_whatsapp_text(link: str) -> str:
    parsed = urllib.parse.urlparse(link)
    qs = urllib.parse.parse_qs(parsed.query)
    return qs["text"][0]


async def test_default_expiry_templates_created_for_new_and_existing_gyms(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext, db_session
):
    wa_router._initialized_gyms.clear()

    # Gym A: fresh gym gets all 6 default templates including the two expiry types
    r_a = await client.get("/api/whatsapp-templates", headers=gym_a.owner_headers)
    assert r_a.status_code == 200, r_a.text
    by_type_a = {t["templateType"]: t for t in r_a.json()}
    assert set(by_type_a.keys()) == set(wa_router.DEFAULT_TEMPLATES.keys())
    assert by_type_a["Membership Expiring"]["messageTemplate"] == wa_router.DEFAULT_TEMPLATES["Membership Expiring"]
    assert by_type_a["Membership Expired"]["messageTemplate"] == wa_router.DEFAULT_TEMPLATES["Membership Expired"]
    assert by_type_a["Membership Expiring"]["isActive"] is True
    assert by_type_a["Membership Expired"]["isActive"] is True

    # Gym B: simulate an existing gym that only has the 4 legacy templates
    legacy_types = ("Admission", "Re-Admission", "Renewal", "Protein")
    for t_type in legacy_types:
        db_session.add(
            WhatsAppTemplate(
                gymId=UUID(gym_b.id),
                templateType=t_type,
                messageTemplate=f"Custom {t_type}",
                isActive=True,
            )
        )
    await db_session.commit()

    r_b = await client.get("/api/whatsapp-templates", headers=gym_b.owner_headers)
    assert r_b.status_code == 200, r_b.text
    by_type_b = {t["templateType"]: t for t in r_b.json()}
    assert set(by_type_b.keys()) == set(wa_router.DEFAULT_TEMPLATES.keys())
    # Existing custom templates preserved; missing expiry templates added
    assert by_type_b["Admission"]["messageTemplate"] == "Custom Admission"
    assert by_type_b["Membership Expiring"]["messageTemplate"] == wa_router.DEFAULT_TEMPLATES["Membership Expiring"]
    assert by_type_b["Membership Expired"]["messageTemplate"] == wa_router.DEFAULT_TEMPLATES["Membership Expired"]


async def test_bulk_whatsapp_reminder_uses_edited_templates_and_fallbacks(
    client: AsyncClient, gym_a: GymContext, db_session
):
    wa_router._initialized_gyms.clear()
    today = datetime.now().date()
    exp_date = today + timedelta(days=3)
    due_date = today - timedelta(days=2)

    member = Member(
        id=uuid4(),
        gymId=UUID(gym_a.id),
        Name="Aarav Sharma",
        Mobile="+919876543210",
        NextDuedate=exp_date,
        PlanType="Strength",
        status_computed="Active",
        isDeleted=False,
    )
    db_session.add(member)
    await db_session.flush()

    invoice = Invoice(
        id=uuid4(),
        gymId=UUID(gym_a.id),
        memberId=member.id,
        branchId=UUID(gym_a.branch_id),
        customerName="Aarav Sharma",
        subTotal=Decimal("1500.00"),
        total=Decimal("1500.00"),
        paidAmount=Decimal("500.00"),
        status="PARTIAL",
        dueDate=due_date,
        isDeleted=False,
    )
    db_session.add(invoice)
    await db_session.commit()

    headers = make_csrf_headers(gym_a.owner_token)

    # Seed defaults first, then edit both expiry templates
    r_init = await client.get("/api/whatsapp-templates", headers=gym_a.owner_headers)
    assert r_init.status_code == 200, r_init.text

    r_edit_expiring = await client.put(
        "/api/whatsapp-templates/Membership%20Expiring",
        json={
            "messageTemplate": (
                "Custom Expiring: {customerName} | {gymName} | "
                "{daysLeft}d | {expiryDate} | {planType}"
            )
        },
        headers=headers,
    )
    assert r_edit_expiring.status_code == 200, r_edit_expiring.text

    r_edit_expired = await client.put(
        "/api/whatsapp-templates/Membership%20Expired",
        json={
            "messageTemplate": (
                "Custom Expired: {customerName} | {gymName} | "
                "{daysLeft}d | {expiryDate} | {planType}"
            )
        },
        headers=headers,
    )
    assert r_edit_expired.status_code == 200, r_edit_expired.text

    # Bulk expiring reminder uses edited Membership Expiring template
    r_exp = await client.post(
        "/api/automation/bulk-whatsapp-reminder?reminder_type=expiring&days=7",
        headers=headers,
    )
    assert r_exp.status_code == 200, r_exp.text
    exp_items = r_exp.json()
    assert len(exp_items) == 1
    exp_text = _extract_whatsapp_text(exp_items[0]["link"])
    assert exp_text == (
        f"Custom Expiring: Aarav Sharma | {gym_a.gymname} | "
        f"3d | {exp_date.strftime('%d/%m/%Y')} | Strength"
    )

    # Bulk overdue reminder uses edited Membership Expired template
    r_ov = await client.post(
        "/api/automation/bulk-whatsapp-reminder?reminder_type=overdue",
        headers=headers,
    )
    assert r_ov.status_code == 200, r_ov.text
    ov_items = r_ov.json()
    assert len(ov_items) == 1
    ov_text = _extract_whatsapp_text(ov_items[0]["link"])
    assert ov_text == (
        f"Custom Expired: Aarav Sharma | {gym_a.gymname} | "
        f"0d | {due_date.strftime('%d/%m/%Y')} | Strength"
    )

    # Deactivating Membership Expiring falls back to hardcoded message
    r_disable = await client.put(
        "/api/whatsapp-templates/Membership%20Expiring",
        json={"isActive": False},
        headers=headers,
    )
    assert r_disable.status_code == 200, r_disable.text

    r_fallback = await client.post(
        "/api/automation/bulk-whatsapp-reminder?reminder_type=expiring&days=7",
        headers=headers,
    )
    assert r_fallback.status_code == 200, r_fallback.text
    fallback_text = _extract_whatsapp_text(r_fallback.json()[0]["link"])
    assert fallback_text.startswith("Hi Aarav Sharma, your gym membership expires in 3 day(s)")

    # Verify DB rows exist for gym_a
    rows = (
        await db_session.execute(
            select(WhatsAppTemplate).where(WhatsAppTemplate.gymId == UUID(gym_a.id))
        )
    ).scalars().all()
    assert len(rows) == len(wa_router.DEFAULT_TEMPLATES)
