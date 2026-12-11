"""Tests for Step 2b: trial on signup, gym access state & 423 enforcement, trial purge, and expiry reminders."""

import hashlib
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import delete, select, update

from conftest import GymContext, make_csrf_headers
from core.gym_access import get_gym_access_state, invalidate_gym_access_cache
from core.security import get_password_hash
from core.superadmin_auth import create_superadmin_token
from models import (
    Branch,
    Gym,
    GymSettings,
    GymSubscription,
    Invoice,
    InvoiceLineItem,
    LoginIdentity,
    Member,
    PaymentEvent,
    PlanTier,
    PlatformSetting,
    RefreshToken,
    SuperAdmin,
    User,
    UserBranchAccess,
)
from models.auth import OTPStore
from services.gym_purge import purge_gym_data, run_trial_lifecycle


@pytest.fixture
async def seeded_superadmin(db_session):
    sa = SuperAdmin(
        username="platform_admin_2b",
        password=get_password_hash("SuperAdminPass123!"),
    )
    db_session.add(sa)
    await db_session.commit()
    await db_session.refresh(sa)
    token = create_superadmin_token(sa.id)
    return sa, token, {"Authorization": f"Bearer {token}"}


async def _create_signup_otp(db_session, email: str, otp: str = "654321", lookup: str = "signup-otp-lookup-1"):
    db_session.add(
        OTPStore(
            email=email,
            otpHash=get_password_hash(otp),
            lookupTokenHash=hashlib.sha256(lookup.encode()).hexdigest(),
            tokenType="otp",
            expiresAt=datetime.now(timezone.utc) + timedelta(minutes=10),
        )
    )
    await db_session.commit()
    return otp, lookup


# ─── (1) Trial on Signup ──────────────────────────────────────────────────────

async def test_signup_creates_trial_subscription_with_lowest_active_tier(
    client: AsyncClient, db_session
):
    db_session.add_all([
        PlanTier(
            code="inactive_lowest",
            name="Inactive Tier",
            maxMembers=10,
            maxStaff=1,
            maxBranches=1,
            isActive=False,
            sortOrder=0,
        ),
        PlanTier(
            code="starter",
            name="Starter",
            maxMembers=250,
            maxStaff=4,
            maxBranches=2,
            isActive=True,
            sortOrder=1,
        ),
        PlanTier(
            code="pro",
            name="Pro",
            maxMembers=1000,
            maxStaff=15,
            maxBranches=5,
            isActive=True,
            sortOrder=2,
        ),
        PlatformSetting(key="trial_days", value=14),
    ])
    await db_session.commit()

    otp, lookup = await _create_signup_otp(db_session, "trialgym@example.com")
    before = datetime.now(timezone.utc)
    r = await client.post(
        "/api/auth/signup",
        json={
            "username": "trialgymowner",
            "password": "StrongPassword1",
            "GYMNAME": "Trial Gym",
            "EMAILID": "trialgym@example.com",
            "otp": otp,
            "otp_token": lookup,
        },
    )
    after = datetime.now(timezone.utc)
    assert r.status_code == 201, r.text

    gym = (
        await db_session.execute(select(Gym).where(Gym.email == "trialgym@example.com"))
    ).scalars().first()
    assert gym is not None

    sub = (
        await db_session.execute(select(GymSubscription).where(GymSubscription.gymId == gym.id))
    ).scalars().first()
    assert sub is not None
    assert sub.status == "trial"
    assert sub.plan == "starter"
    assert sub.planTierId is not None
    assert sub.maxMembers == 250
    assert sub.maxStaff == 4
    assert sub.maxBranches == 2
    assert sub.trialEndsAt is not None
    assert before + timedelta(days=14) - timedelta(seconds=5) <= sub.trialEndsAt <= after + timedelta(days=14) + timedelta(seconds=5)


async def test_signup_falls_back_to_basic_when_no_active_plan_tier(
    client: AsyncClient, db_session
):
    otp, lookup = await _create_signup_otp(db_session, "fallbackgym@example.com", lookup="signup-otp-lookup-2")
    r = await client.post(
        "/api/auth/signup",
        json={
            "username": "fallbackowner",
            "password": "StrongPassword1",
            "GYMNAME": "Fallback Gym",
            "EMAILID": "fallbackgym@example.com",
            "otp": otp,
            "otp_token": lookup,
        },
    )
    assert r.status_code == 201, r.text

    gym = (
        await db_session.execute(select(Gym).where(Gym.email == "fallbackgym@example.com"))
    ).scalars().first()
    sub = (
        await db_session.execute(select(GymSubscription).where(GymSubscription.gymId == gym.id))
    ).scalars().first()
    assert sub is not None
    assert sub.status == "trial"
    assert sub.plan == "basic"
    assert sub.planTierId is None
    assert sub.trialEndsAt is not None


# ─── (2) & (3) Access State & HTTP 423 Enforcement ────────────────────────────

async def test_expired_trial_returns_423_on_writes_but_allows_get_and_auth(
    client: AsyncClient, gym_a: GymContext, db_session
):
    now = datetime.now(timezone.utc)
    await db_session.execute(
        update(GymSubscription)
        .where(GymSubscription.gymId == UUID(gym_a.id))
        .values(
            status="trial",
            trialEndsAt=now - timedelta(hours=2),
            purgeAfter=now + timedelta(days=5),
        )
    )
    await db_session.commit()

    # POST /api/members blocked with 423 for owner and staff
    for hdrs in (gym_a.owner_headers, gym_a.staff_headers, make_csrf_headers(gym_a.owner_token)):
        r_post = await client.post("/api/members", json={"Name": "Blocked Member"}, headers=hdrs)
        assert r_post.status_code == 423, r_post.text
        body = r_post.json()
        assert body["code"] == "READ_ONLY"
        assert body["reason"] == "trial_ended"
        assert body["detail"]

    # GET /api/members still works
    r_get = await client.get("/api/members", headers=gym_a.owner_headers)
    assert r_get.status_code == 200, r_get.text

    # Auth endpoints (logout/refresh) still allowed
    r_logout = await client.post("/api/auth/logout", headers=gym_a.owner_headers)
    assert r_logout.status_code == 200

    # Access-state endpoint returns expected fields
    r_state = await client.get("/api/auth/access-state", headers=gym_a.owner_headers)
    assert r_state.status_code == 200, r_state.text
    state = r_state.json()
    assert set(state.keys()) == {
        "readOnly",
        "reason",
        "message",
        "trialEndsAt",
        "currentPeriodEnd",
        "purgeAfter",
        "maintenance",
    }
    assert state["readOnly"] is True
    assert state["reason"] == "trial_ended"
    assert state["trialEndsAt"] is not None
    assert state["purgeAfter"] is not None
    assert state["maintenance"]["restrictInEffect"] is False


async def test_read_only_423_and_preflight_carry_cors_headers(
    client: AsyncClient, gym_a: GymContext, db_session
):
    from main import origins

    origin = origins[0]
    now = datetime.now(timezone.utc)
    await db_session.execute(
        update(GymSubscription)
        .where(GymSubscription.gymId == UUID(gym_a.id))
        .values(status="trial", trialEndsAt=now - timedelta(hours=2), purgeAfter=now + timedelta(days=5))
    )
    await db_session.commit()
    invalidate_gym_access_cache(UUID(gym_a.id))

    r = await client.post(
        "/api/members",
        json={"Name": "Blocked"},
        headers={**gym_a.owner_headers, "Origin": origin},
    )
    assert r.status_code == 423, r.text
    assert r.headers.get("access-control-allow-origin") == origin
    assert r.headers.get("access-control-allow-credentials") == "true"

    pre = await client.options(
        "/api/members",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type,authorization,x-csrf-token",
        },
    )
    assert pre.status_code == 200, pre.text
    assert pre.headers.get("access-control-allow-origin") == origin


async def test_plan_expired_and_cancelled_and_legacy_gym_access(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext, db_session
):
    now = datetime.now(timezone.utc)

    # Active plan with currentPeriodEnd <= now -> plan_expired
    await db_session.execute(
        update(GymSubscription)
        .where(GymSubscription.gymId == UUID(gym_a.id))
        .values(status="active", currentPeriodEnd=now - timedelta(minutes=1))
    )
    # Legacy gym with no subscription row -> NOT read-only
    await db_session.execute(
        delete(GymSubscription).where(GymSubscription.gymId == UUID(gym_b.id))
    )
    await db_session.commit()

    r_expired = await client.post(
        "/api/members",
        json={"Name": "Blocked Expired"},
        headers=gym_a.owner_headers,
    )
    assert r_expired.status_code == 423, r_expired.text
    assert r_expired.json()["code"] == "READ_ONLY"
    assert r_expired.json()["reason"] == "plan_expired"

    r_get_a = await client.get("/api/members", headers=gym_a.owner_headers)
    assert r_get_a.status_code == 200

    # Cancelled subscription -> plan_expired
    await db_session.execute(
        update(GymSubscription)
        .where(GymSubscription.gymId == UUID(gym_a.id))
        .values(status="cancelled", currentPeriodEnd=now + timedelta(days=10))
    )
    await db_session.commit()
    invalidate_gym_access_cache(gym_a.id)

    r_cancelled = await client.post(
        "/api/members",
        json={"Name": "Blocked Cancelled"},
        headers=gym_a.owner_headers,
    )
    assert r_cancelled.status_code == 423
    assert r_cancelled.json()["reason"] == "plan_expired"

    # Legacy gym without subscription row can write freely
    r_legacy = await client.post(
        "/api/members",
        json={"Name": "Legacy Allowed"},
        headers=gym_b.owner_headers,
    )
    assert r_legacy.status_code == 201, r_legacy.text


async def test_maintenance_restrict_blocks_gym_writes_but_allows_superadmin_and_invalidates_cache(
    client: AsyncClient, seeded_superadmin, gym_a: GymContext, db_session
):
    _, _, sa_headers = seeded_superadmin
    now = datetime.now(timezone.utc)

    # Set a future trialEndsAt so subscription fields are populated while maintenance overrides
    await db_session.execute(
        update(GymSubscription)
        .where(GymSubscription.gymId == UUID(gym_a.id))
        .values(status="trial", trialEndsAt=now + timedelta(days=4))
    )
    await db_session.commit()

    # Warm gym_a access cache before maintenance
    r_warm = await client.get("/api/auth/access-state", headers=gym_a.owner_headers)
    assert r_warm.status_code == 200
    assert r_warm.json()["readOnly"] is False

    # Enable maintenance restriction via superadmin PUT (must invalidate _gym_access_cache)
    r_put = await client.put(
        "/api/superadmin/settings/maintenance",
        json={
            "value": {
                "noticeActive": True,
                "noticeMessage": "Notice banner",
                "noticeStartsAt": None,
                "noticeEndsAt": None,
                "restrictActive": True,
                "restrictMessage": "Database upgrade in progress",
                "restrictStartsAt": (now - timedelta(minutes=10)).isoformat(),
                "restrictEndsAt": (now + timedelta(hours=1)).isoformat(),
            }
        },
        headers=sa_headers,
    )
    assert r_put.status_code == 200, r_put.text

    # Gym writes immediately get 423 with maintenance reason and message
    r_write = await client.post(
        "/api/members",
        json={"Name": "During Maintenance"},
        headers=gym_a.owner_headers,
    )
    assert r_write.status_code == 423, r_write.text
    assert r_write.json() == {
        "detail": "Database upgrade in progress",
        "code": "READ_ONLY",
        "reason": "maintenance",
    }

    # access-state keeps subscription trialEndsAt while reporting maintenance restriction
    r_state = await client.get("/api/auth/access-state", headers=gym_a.owner_headers)
    assert r_state.status_code == 200
    state = r_state.json()
    assert state["readOnly"] is True
    assert state["reason"] == "maintenance"
    assert state["message"] == "Database upgrade in progress"
    assert state["trialEndsAt"] is not None
    assert state["maintenance"]["restrictInEffect"] is True

    # Superadmin endpoints still work during maintenance
    r_plan = await client.post(
        "/api/superadmin/plans",
        json={"code": "maint_test_plan", "name": "Maint Plan"},
        headers=sa_headers,
    )
    assert r_plan.status_code == 201, r_plan.text

    # Turn off maintenance and verify gym writes recover immediately
    r_clear = await client.put(
        "/api/superadmin/settings/maintenance",
        json={
            "value": {
                "noticeActive": False,
                "noticeMessage": "",
                "noticeStartsAt": None,
                "noticeEndsAt": None,
                "restrictActive": False,
                "restrictMessage": "",
                "restrictStartsAt": None,
                "restrictEndsAt": None,
            }
        },
        headers=sa_headers,
    )
    assert r_clear.status_code == 200

    r_after = await client.post(
        "/api/members",
        json={"Name": "After Maintenance"},
        headers=gym_a.owner_headers,
    )
    assert r_after.status_code == 201, r_after.text


async def test_superadmin_subscription_patch_invalidates_gym_access_cache(
    client: AsyncClient, seeded_superadmin, gym_a: GymContext, db_session
):
    _, _, sa_headers = seeded_superadmin
    now = datetime.now(timezone.utc)

    await db_session.execute(
        update(GymSubscription)
        .where(GymSubscription.gymId == UUID(gym_a.id))
        .values(status="trial", trialEndsAt=now - timedelta(hours=1))
    )
    await db_session.commit()

    # Warm cache with readOnly=True
    r_blocked = await client.post(
        "/api/members",
        json={"Name": "Before Upgrade"},
        headers=gym_a.owner_headers,
    )
    assert r_blocked.status_code == 423

    # Superadmin activates subscription -> cache must invalidate immediately
    r_patch = await client.patch(
        f"/api/superadmin/gyms/{gym_a.id}/subscription",
        json={
            "status": "active",
            "currentPeriodStart": now.isoformat(),
            "currentPeriodEnd": (now + timedelta(days=30)).isoformat(),
        },
        headers=sa_headers,
    )
    assert r_patch.status_code == 200, r_patch.text

    r_ok = await client.post(
        "/api/members",
        json={"Name": "After Upgrade"},
        headers=gym_a.owner_headers,
    )
    assert r_ok.status_code == 201, r_ok.text


# ─── (4) Trial Purge & Superadmin Manual Purge ───────────────────────────────

async def test_purge_gym_data_deletes_all_tenant_rows_and_refuses_active(
    gym_a: GymContext, gym_b: GymContext, db_session
):
    gym_a_uuid = UUID(gym_a.id)
    gym_b_uuid = UUID(gym_b.id)

    # Seed members, invoices, line items, payment events, refresh tokens for gym_a
    member_a = Member(id=uuid4(), gymId=gym_a_uuid, Name="Purge Member", isDeleted=False)
    db_session.add(member_a)
    await db_session.flush()

    inv_a = Invoice(
        id=uuid4(),
        gymId=gym_a_uuid,
        memberId=member_a.id,
        branchId=UUID(gym_a.branch_id),
        subTotal=Decimal("1000.00"),
        total=Decimal("1000.00"),
        paidAmount=Decimal("500.00"),
        status="PARTIAL",
    )
    db_session.add(inv_a)
    await db_session.flush()

    db_session.add(
        InvoiceLineItem(
            invoiceId=inv_a.id,
            description="Monthly Plan",
            quantity=1,
            rate=Decimal("1000.00"),
            amount=Decimal("1000.00"),
        )
    )
    db_session.add(
        PaymentEvent(
            invoiceId=inv_a.id,
            amount=Decimal("500.00"),
            paymentMode="CASH",
        )
    )
    db_session.add(
        RefreshToken(
            gymId=gym_a_uuid,
            userId=UUID(gym_a.staff_id),
            tokenHash="a" * 64,
            expiresAt=datetime.now(timezone.utc) + timedelta(hours=6),
        )
    )
    await db_session.commit()

    # Refuses when subscription status is 'active'
    with pytest.raises(ValueError, match="expected 'trial'"):
        await purge_gym_data(db_session, gym_a_uuid)

    # Verify gym_a still intact
    assert (
        await db_session.execute(select(Gym).where(Gym.id == gym_a_uuid))
    ).scalars().first() is not None

    # Switch gym_a to 'trial' and purge
    await db_session.execute(
        update(GymSubscription)
        .where(GymSubscription.gymId == gym_a_uuid)
        .values(status="trial")
    )
    await db_session.commit()

    counts = await purge_gym_data(db_session, gym_a_uuid)
    assert counts["Gym"] == 1
    assert counts["GymSubscription"] == 1
    assert counts["Member"] == 1
    assert counts["Invoice"] == 1
    assert counts["InvoiceLineItem"] == 1
    assert counts["PaymentEvent"] == 1
    assert counts["User"] == 3
    assert counts["LoginIdentity"] == 8

    # Verify all gym_a records are gone
    for model, col in (
        (Gym, Gym.id),
        (GymSubscription, GymSubscription.gymId),
        (Branch, Branch.gymId),
        (GymSettings, GymSettings.gymId),
        (Member, Member.gymId),
        (Invoice, Invoice.gymId),
        (User, User.gymId),
        (UserBranchAccess, UserBranchAccess.gymId),
        (RefreshToken, RefreshToken.gymId),
        (LoginIdentity, LoginIdentity.gymId),
    ):
        remaining = (await db_session.execute(select(model).where(col == gym_a_uuid))).scalars().all()
        assert remaining == [], f"{model.__name__} still has rows for purged gym_a"

    # Verify gym_b is untouched
    assert (
        await db_session.execute(select(Gym).where(Gym.id == gym_b_uuid))
    ).scalars().first() is not None
    assert (
        await db_session.execute(select(LoginIdentity).where(LoginIdentity.gymId == gym_b_uuid))
    ).scalars().all()


async def test_purge_isolates_other_gym_across_all_tables(
    gym_a: GymContext, gym_b: GymContext, db_session
):
    from datetime import date
    from core.database import Base
    from models import ProteinStock, Expense, AuditLog, WhatsAppTemplate
    from services.gym_purge import _build_gym_match_predicate
    from sqlalchemy import func

    ua, ub = UUID(gym_a.id), UUID(gym_b.id)
    for g, b in ((ua, UUID(gym_a.branch_id)), (ub, UUID(gym_b.branch_id))):
        db_session.add(ProteinStock(gymId=g, ProductName="Whey", Quantity=5))
        db_session.add(Expense(gymId=g, category="Rent", description="r", amount=100,
                               date=date.today(), paymentMode="CASH", entryType="EXPENSE",
                               branchId=b, isDeleted=False))
        db_session.add(AuditLog(gymId=g, entityType="Member", entityId="x", action="CREATE"))
        db_session.add(WhatsAppTemplate(gymId=g, templateType="Renewal", messageTemplate="hi"))
        m = Member(id=uuid4(), gymId=g, Name="M", isDeleted=False)
        db_session.add(m)
        await db_session.flush()
        inv = Invoice(id=uuid4(), gymId=g, memberId=m.id, branchId=b, subTotal=Decimal("10"),
                      total=Decimal("10"), paidAmount=Decimal("0"), status="PENDING")
        db_session.add(inv)
        await db_session.flush()
        db_session.add(InvoiceLineItem(invoiceId=inv.id, description="p", quantity=1,
                                       rate=Decimal("10"), amount=Decimal("10")))
    await db_session.commit()

    async def snapshot(gid):
        out = {}
        for t in Base.metadata.sorted_tables:
            pred = _build_gym_match_predicate(t, gid)
            if pred is None:
                continue
            out[t.name] = (await db_session.execute(
                select(func.count()).select_from(t).where(pred))).scalar_one()
        return out

    before_b = await snapshot(ub)
    before_a = await snapshot(ua)
    assert before_a.get("ProteinStock") and before_a.get("AuditLog") and before_a.get("WhatsAppTemplate")
    await db_session.execute(update(GymSubscription).where(GymSubscription.gymId == ua).values(status="trial"))
    await db_session.commit()

    await purge_gym_data(db_session, ua)

    after_a = await snapshot(ua)
    assert all(v == 0 for v in after_a.values()), {k: v for k, v in after_a.items() if v}
    assert await snapshot(ub) == before_b


async def test_run_trial_lifecycle_marks_grace_then_purges(
    gym_a: GymContext, gym_b: GymContext, db_session
):
    now = datetime(2026, 6, 15, 12, 0, tzinfo=timezone.utc)
    await db_session.execute(
        update(GymSubscription)
        .where(GymSubscription.gymId == UUID(gym_a.id))
        .values(
            status="trial",
            trialEndsAt=now - timedelta(days=1),
            purgeAfter=None,
            readOnlyReason=None,
        )
    )
    # gym_b stays active and must never be touched
    db_session.add(PlatformSetting(key="trial_grace_days", value=7))
    await db_session.commit()

    # Pass 1: marks purgeAfter = trialEndsAt + 7d and readOnlyReason = 'trial_ended'
    stats1 = await run_trial_lifecycle(db_session, now=now)
    assert stats1 == {"graceMarked": 1, "purged": 0}

    sub_a = (
        await db_session.execute(select(GymSubscription).where(GymSubscription.gymId == UUID(gym_a.id)))
    ).scalars().first()
    assert sub_a is not None
    assert sub_a.readOnlyReason == "trial_ended"
    assert sub_a.purgeAfter == (now - timedelta(days=1)) + timedelta(days=7)

    # Pass 2 (after grace window elapses): permanently purges gym_a, leaves gym_b
    later = now + timedelta(days=7)
    stats2 = await run_trial_lifecycle(db_session, now=later)
    assert stats2 == {"graceMarked": 0, "purged": 1}

    assert (
        await db_session.execute(select(Gym).where(Gym.id == UUID(gym_a.id)))
    ).scalars().first() is None
    assert (
        await db_session.execute(select(Gym).where(Gym.id == UUID(gym_b.id)))
    ).scalars().first() is not None


async def test_superadmin_manual_purge_requires_exact_gymname(
    client: AsyncClient, seeded_superadmin, gym_a: GymContext, db_session
):
    _, _, sa_headers = seeded_superadmin

    # Wrong confirmation name -> 400
    r_bad = await client.post(
        f"/api/superadmin/gyms/{gym_a.id}/purge",
        json={"confirmGymName": gym_a.gymname.lower()},
        headers=sa_headers,
    )
    assert r_bad.status_code == 400

    # Exact gymname -> purges even an active gym
    r_ok = await client.post(
        f"/api/superadmin/gyms/{gym_a.id}/purge",
        json={"confirmGymName": gym_a.gymname},
        headers=sa_headers,
    )
    assert r_ok.status_code == 200, r_ok.text
    body = r_ok.json()
    assert body["purged"] is True
    assert body["gymId"] == gym_a.id
    assert body["deletedCounts"]["Gym"] == 1

    assert (
        await db_session.execute(select(Gym).where(Gym.id == UUID(gym_a.id)))
    ).scalars().first() is None


# ─── (5) Expiry Reminder Days ────────────────────────────────────────────────

async def test_automation_uses_expiry_reminder_days_when_days_omitted(
    client: AsyncClient, gym_a: GymContext, db_session
):
    today = datetime.now().date()
    db_session.add(PlatformSetting(key="expiry_reminder_days", value=[14, 7, 1]))
    db_session.add_all([
        Member(
            id=uuid4(),
            gymId=UUID(gym_a.id),
            Name="In 10 Days",
            Mobile="+919876543210",
            NextDuedate=today + timedelta(days=10),
            status_computed="Active",
            isDeleted=False,
        ),
        Member(
            id=uuid4(),
            gymId=UUID(gym_a.id),
            Name="In 20 Days",
            Mobile="+919876543211",
            NextDuedate=today + timedelta(days=20),
            status_computed="Active",
            isDeleted=False,
        ),
    ])
    await db_session.commit()

    # Default window uses max([14, 7, 1]) = 14
    r_default = await client.get("/api/automation/expiring-memberships", headers=gym_a.owner_headers)
    assert r_default.status_code == 200, r_default.text
    items = r_default.json()
    assert len(items) == 1
    assert items[0]["name"] == "In 10 Days"
    assert items[0]["daysLeft"] == 10

    # Explicit days=5 excludes the 10-day member
    r_explicit = await client.get("/api/automation/expiring-memberships?days=5", headers=gym_a.owner_headers)
    assert r_explicit.status_code == 200
    assert r_explicit.json() == []

    # Bulk WhatsApp reminder also uses max(expiry_reminder_days) = 14 when days omitted
    r_wa = await client.post(
        "/api/automation/bulk-whatsapp-reminder?reminder_type=expiring",
        headers=gym_a.owner_headers,
    )
    assert r_wa.status_code == 200, r_wa.text
    wa_items = r_wa.json()
    assert len(wa_items) == 1
    assert wa_items[0]["name"] == "In 10 Days"
    assert wa_items[0]["daysLeft"] == 10
    assert "link" in wa_items[0]
