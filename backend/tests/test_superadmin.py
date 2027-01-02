"""Tests for platform superadmin authentication, isolation, CSRF, management, and public endpoints."""

import hashlib
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from jose import jwt
from sqlalchemy import delete, select, update

from conftest import GymContext
from core import identity
from core.config import settings
from core.security import get_password_hash
from core.superadmin_auth import create_superadmin_token
from models import Gym, GymSubscription, Member, PlanTier, RefreshToken, SuperAdmin


SA_USER = "platform_admin"
SA_PASS = "SuperAdminPass123!"


@pytest.fixture
def configured_superadmin(monkeypatch):
    monkeypatch.setattr(settings, "SUPERADMIN_USERNAME", SA_USER)
    monkeypatch.setattr(
        settings,
        "SUPERADMIN_PASSWORD_HASH",
        get_password_hash(SA_PASS),
    )
    return SA_USER, SA_PASS


@pytest.fixture
async def seeded_superadmin(db_session):
    sa = SuperAdmin(
        username=SA_USER,
        password=get_password_hash(SA_PASS),
    )
    db_session.add(sa)
    await db_session.flush()
    await identity.claim_superadmin(db_session, SA_USER, sa.id)
    await db_session.commit()
    await db_session.refresh(sa)
    token = create_superadmin_token(sa.id)
    return sa, token, {"Authorization": f"Bearer {token}"}


def _claims(token: str) -> dict:
    return jwt.get_unverified_claims(token)


async def _sa_login(client: AsyncClient, username: str, password: str):
    return await client.post(
        "/api/superadmin/login",
        json={"username": username, "password": password},
    )


# ─── Auth, Bootstrap & Account Management ────────────────────────────────────

async def test_superadmin_login_returns_503_when_not_configured(
    client: AsyncClient, monkeypatch
):
    monkeypatch.setattr(settings, "SUPERADMIN_USERNAME", None)
    monkeypatch.setattr(settings, "SUPERADMIN_PASSWORD_HASH", None)
    r = await _sa_login(client, SA_USER, SA_PASS)
    assert r.status_code == 503
    assert r.json()["detail"] == "Superadmin not configured"

    # Partial configuration must also return 503
    monkeypatch.setattr(settings, "SUPERADMIN_USERNAME", SA_USER)
    monkeypatch.setattr(settings, "SUPERADMIN_PASSWORD_HASH", None)
    r = await _sa_login(client, SA_USER, SA_PASS)
    assert r.status_code == 503

    monkeypatch.setattr(settings, "SUPERADMIN_USERNAME", None)
    monkeypatch.setattr(settings, "SUPERADMIN_PASSWORD_HASH", get_password_hash(SA_PASS))
    r = await _sa_login(client, SA_USER, SA_PASS)
    assert r.status_code == 503


async def test_superadmin_env_bootstrap_and_me(
    client: AsyncClient, configured_superadmin, db_session
):
    username, password = configured_superadmin
    r = await _sa_login(client, username, password)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["token_type"] == "bearer"
    assert body["expires_in"] == 3600
    token = body["access_token"]
    assert token

    sa_row = (
        await db_session.execute(select(SuperAdmin).where(SuperAdmin.username == username))
    ).scalars().first()
    assert sa_row is not None
    assert sa_row.lastLoginAt is not None

    claims = _claims(token)
    assert claims["scope"] == "superadmin"
    assert claims["sa"] == str(sa_row.id)
    assert "sub" not in claims
    assert "gymId" not in claims

    me = await client.get(
        "/api/superadmin/me",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert me.status_code == 200, me.text
    assert me.json() == {"username": username}


async def test_superadmin_env_ignored_after_bootstrap_and_change_password(
    client: AsyncClient, configured_superadmin, monkeypatch, db_session
):
    username, env_password = configured_superadmin

    # 1. Bootstrap creates DB row
    r_boot = await _sa_login(client, username, env_password)
    assert r_boot.status_code == 200, r_boot.text
    token = r_boot.json()["access_token"]
    headers = {"Authorization": f"Bearer {token}"}

    # 2. Validation on change-password: short newPassword (<10 chars) -> 422
    r_short = await client.post(
        "/api/superadmin/change-password",
        json={"currentPassword": env_password, "newPassword": "short123"},
        headers=headers,
    )
    assert r_short.status_code == 422

    # Wrong currentPassword -> 400
    r_wrong = await client.post(
        "/api/superadmin/change-password",
        json={"currentPassword": "WrongCurrentPassword!", "newPassword": "NewStrongPassword123!"},
        headers=headers,
    )
    assert r_wrong.status_code == 400

    # Valid change-password -> 200
    new_password = "NewStrongPassword123!"
    r_change = await client.post(
        "/api/superadmin/change-password",
        json={"currentPassword": env_password, "newPassword": new_password},
        headers=headers,
    )
    assert r_change.status_code == 200, r_change.text

    # 3. Old env credentials are now ignored because a SuperAdmin row exists in DB
    r_old = await _sa_login(client, username, env_password)
    assert r_old.status_code == 401

    # Even if env vars are removed, DB superadmin still logs in with the new password
    monkeypatch.setattr(settings, "SUPERADMIN_USERNAME", None)
    monkeypatch.setattr(settings, "SUPERADMIN_PASSWORD_HASH", None)

    r_new = await _sa_login(client, username, new_password)
    assert r_new.status_code == 200, r_new.text

    # Even if a different env username is set, it is ignored while DB row exists
    monkeypatch.setattr(settings, "SUPERADMIN_USERNAME", "other_env_admin")
    monkeypatch.setattr(settings, "SUPERADMIN_PASSWORD_HASH", get_password_hash("EnvOnlyPass123!"))
    r_other_env = await _sa_login(client, "other_env_admin", "EnvOnlyPass123!")
    assert r_other_env.status_code == 401


async def test_superadmin_patch_me_username(
    client: AsyncClient, seeded_superadmin
):
    _, _, headers = seeded_superadmin

    r_bad = await client.patch(
        "/api/superadmin/me",
        json={"username": "bad name with spaces"},
        headers=headers,
    )
    assert r_bad.status_code == 422

    r_ok = await client.patch(
        "/api/superadmin/me",
        json={"username": "renamed_superadmin"},
        headers=headers,
    )
    assert r_ok.status_code == 200, r_ok.text
    assert r_ok.json() == {"username": "renamed_superadmin"}

    me = await client.get("/api/superadmin/me", headers=headers)
    assert me.status_code == 200
    assert me.json() == {"username": "renamed_superadmin"}

    r_login = await _sa_login(client, "renamed_superadmin", SA_PASS)
    assert r_login.status_code == 200


async def test_superadmin_login_wrong_credentials_401(
    client: AsyncClient, configured_superadmin
):
    username, password = configured_superadmin

    r_bad_pw = await _sa_login(client, username, "WrongPassword999!")
    assert r_bad_pw.status_code == 401
    assert r_bad_pw.json()["detail"] == "Invalid credentials"

    r_bad_user = await _sa_login(client, "wrong_admin", password)
    assert r_bad_user.status_code == 401
    assert r_bad_user.json()["detail"] == "Invalid credentials"


# ─── Isolation & Authorization ───────────────────────────────────────────────

async def test_superadmin_endpoints_without_token_401(
    client: AsyncClient, seeded_superadmin
):
    _, token, _ = seeded_superadmin
    for path in (
        "/api/superadmin/me",
        "/api/superadmin/dashboard",
        "/api/superadmin/gyms",
        "/api/superadmin/plans",
        "/api/superadmin/settings",
        "/api/superadmin/lookup?identifier=test",
    ):
        r = await client.get(path)
        assert r.status_code == 401, f"{path}: {r.status_code} {r.text}"

    # Even if a valid superadmin token is sent in an access_token cookie,
    # require_superadmin must only read Authorization Bearer and return 401.
    r_cookie = await client.get(
        "/api/superadmin/gyms",
        headers={"Cookie": f"access_token={token}"},
    )
    assert r_cookie.status_code == 401

    # Token pointing to a deleted/missing SuperAdmin row must be rejected.
    ghost_token = create_superadmin_token(uuid4())
    r_ghost = await client.get(
        "/api/superadmin/me",
        headers={"Authorization": f"Bearer {ghost_token}"},
    )
    assert r_ghost.status_code == 401


async def test_superadmin_csrf_middleware_requires_bearer_on_mutations(
    client: AsyncClient, seeded_superadmin, gym_a: GymContext
):
    _, sa_token, _ = seeded_superadmin

    # State-changing request under /api/superadmin/ without Bearer must return 401 JSON
    r_no_bearer = await client.post(
        "/api/superadmin/gyms",
        headers={"Cookie": f"access_token={gym_a.owner_token}"},
    )
    assert r_no_bearer.status_code == 401

    # With a valid Bearer token, cookie CSRF is bypassed even if auth cookies exist
    # (POST /api/superadmin/gyms is not a route, so reaching 405 proves CSRF did not 403)
    r_with_bearer = await client.post(
        "/api/superadmin/gyms",
        headers={
            "Authorization": f"Bearer {sa_token}",
            "Cookie": f"access_token={gym_a.owner_token}",
        },
    )
    assert r_with_bearer.status_code != 403


async def test_gym_owner_and_staff_tokens_rejected_on_superadmin_401(
    client: AsyncClient, seeded_superadmin, gym_a: GymContext
):
    for path in (
        "/api/superadmin/gyms",
        "/api/superadmin/dashboard",
        "/api/superadmin/me",
        "/api/superadmin/plans",
        "/api/superadmin/settings",
        f"/api/superadmin/gyms/{gym_a.id}",
        f"/api/superadmin/lookup?identifier={gym_a.owner_email}",
    ):
        r_owner = await client.get(path, headers=gym_a.owner_headers)
        assert r_owner.status_code == 401, f"owner on {path}: {r_owner.status_code}"

        r_staff = await client.get(path, headers=gym_a.staff_headers)
        assert r_staff.status_code == 401, f"staff on {path}: {r_staff.status_code}"


async def test_superadmin_token_rejected_by_normal_gym_endpoints_401(
    client: AsyncClient, seeded_superadmin, gym_a: GymContext
):
    _, sa_token, sa_headers = seeded_superadmin

    for path in ("/api/members", "/api/staff", "/api/auth/me", "/api/dashboard/stats"):
        r = await client.get(path, headers=sa_headers)
        assert r.status_code == 401, f"superadmin on {path}: {r.status_code} {r.text}"

    r_cookie = await client.get(
        "/api/members",
        headers={"Cookie": f"access_token={sa_token}"},
    )
    assert r_cookie.status_code == 401


# ─── Platform Endpoints ──────────────────────────────────────────────────────

async def test_superadmin_gyms_list_detail_and_lookup(
    client: AsyncClient,
    seeded_superadmin,
    gym_a: GymContext,
    gym_b: GymContext,
    db_session,
):
    _, _, headers = seeded_superadmin

    # Soft-delete gym_b and add active + deleted members to gym_a
    await db_session.execute(
        update(Gym).where(Gym.id == UUID(gym_b.id)).values(isDeleted=True)
    )
    db_session.add_all([
        Member(id=uuid4(), gymId=UUID(gym_a.id), Name="Active Member 1", isDeleted=False),
        Member(id=uuid4(), gymId=UUID(gym_a.id), Name="Active Member 2", isDeleted=False),
        Member(
            id=uuid4(),
            gymId=UUID(gym_a.id),
            Name="Deleted Member",
            isDeleted=True,
            deletedAt=datetime.now(timezone.utc),
        ),
    ])
    await db_session.commit()

    # List excludes soft-deleted gyms by default
    r_list = await client.get("/api/superadmin/gyms", headers=headers)
    assert r_list.status_code == 200, r_list.text
    data = r_list.json()
    assert data["total"] == 1
    assert data["page"] == 1
    assert data["page_size"] == 25
    assert len(data["items"]) == 1

    item = data["items"][0]
    assert item["id"] == gym_a.id
    assert item["gymname"] == gym_a.gymname
    assert item["email"] == gym_a.owner_email
    assert item["username"] == gym_a.owner_username
    assert item["isDeleted"] is False
    assert item["plan"] == "pro"
    assert item["planTierId"] is None
    assert item["purgeAfter"] is None
    assert item["readOnlyReason"] is None
    assert item["status"] == "active"
    assert item["memberCount"] == 2
    assert item["staffCount"] == 2  # active staff + manager (inactive excluded)
    assert item["branchCount"] == 1
    assert "password" not in item

    # include_deleted=true includes gym_b
    r_all = await client.get("/api/superadmin/gyms?include_deleted=true", headers=headers)
    assert r_all.status_code == 200
    assert r_all.json()["total"] == 2

    # Search q filters case-insensitively
    r_q = await client.get(
        f"/api/superadmin/gyms?q={gym_a.owner_email.upper()}",
        headers=headers,
    )
    assert r_q.status_code == 200
    assert [g["id"] for g in r_q.json()["items"]] == [gym_a.id]

    # Detail endpoint
    r_detail = await client.get(f"/api/superadmin/gyms/{gym_a.id}", headers=headers)
    assert r_detail.status_code == 200, r_detail.text
    detail = r_detail.json()
    assert detail["id"] == gym_a.id
    assert "password" not in detail
    assert detail["subscription"]["maxBranches"] == 5
    assert detail["subscription"]["maxMembers"] == 200
    assert detail["subscription"]["maxStaff"] == 20
    assert detail["subscription"]["planTierId"] is None
    assert detail["subscription"]["purgeAfter"] is None
    assert detail["subscription"]["readOnlyReason"] is None
    assert detail["branches"] and detail["branches"][0]["id"] == gym_a.branch_id
    assert detail["memberCount"] == 2
    assert detail["staffCount"] == 2
    assert detail["branchCount"] == 1
    assert detail["ownerContact"]["email"] == gym_a.owner_email

    # Lookup by email (case-insensitive)
    r_lookup = await client.get(
        f"/api/superadmin/lookup?identifier={gym_a.owner_email.upper()}",
        headers=headers,
    )
    assert r_lookup.status_code == 200, r_lookup.text
    matches = r_lookup.json()
    assert matches == [
        {
            "type": "owner",
            "gymId": gym_a.id,
            "gymname": gym_a.gymname,
            "username": gym_a.owner_username,
            "email": gym_a.owner_email,
            "role": "OWNER",
        }
    ]

    # Lookup by staff username
    r_staff_lookup = await client.get(
        f"/api/superadmin/lookup?identifier={gym_a.staff_username.upper()}",
        headers=headers,
    )
    assert r_staff_lookup.status_code == 200
    assert r_staff_lookup.json() == [
        {
            "type": "staff",
            "gymId": gym_a.id,
            "gymname": gym_a.gymname,
            "username": gym_a.staff_username,
            "email": gym_a.staff_email,
            "role": "STAFF",
        }
    ]


async def test_superadmin_dashboard_counts(
    client: AsyncClient,
    seeded_superadmin,
    gym_a: GymContext,
    gym_b: GymContext,
    db_session,
):
    _, _, headers = seeded_superadmin
    now = datetime.now(timezone.utc)
    # Put gym_b on a trial ending in 3 days
    await db_session.execute(
        update(GymSubscription)
        .where(GymSubscription.gymId == UUID(gym_b.id))
        .values(status="trial", trialEndsAt=now + timedelta(days=3))
    )
    db_session.add(Member(id=uuid4(), gymId=UUID(gym_a.id), Name="M1", isDeleted=False))
    await db_session.commit()

    r = await client.get("/api/superadmin/dashboard", headers=headers)
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["totalGyms"] == 2
    assert d["deletedGyms"] == 0
    assert d["gymsByStatus"]["active"] == 1
    assert d["gymsByStatus"]["trial"] == 1
    assert d["totalMembers"] == 1
    assert d["totalActiveStaff"] == 4  # 2 active users per gym (staff + manager)
    assert d["newGyms7d"] == 2
    assert d["newGyms30d"] == 2
    assert d["trialsEnding7d"] == 1


# ─── Plans CRUD, Subscription Patch, Password Reset, Public ──────────────────

async def test_superadmin_plan_persists_features_highlight_sort(
    client: AsyncClient, seeded_superadmin
):
    _, _, headers = seeded_superadmin
    r = await client.post(
        "/api/superadmin/plans",
        json={"code": "persist1", "name": "Persist", "features": ["a", "b"],
              "isHighlighted": True, "sortOrder": 7, "isPublic": False},
        headers=headers,
    )
    assert r.status_code in (200, 201), r.text
    plan = r.json()
    assert plan["features"] == ["a", "b"]
    assert plan["isHighlighted"] is True
    assert plan["sortOrder"] == 7
    assert plan["isPublic"] is False

    r2 = await client.patch(
        f"/api/superadmin/plans/{plan['id']}",
        json={"features": ["c"], "isHighlighted": False, "sortOrder": 9, "isActive": False},
        headers=headers,
    )
    assert r2.status_code == 200, r2.text
    upd = r2.json()
    assert upd["features"] == ["c"]
    assert upd["isHighlighted"] is False
    assert upd["sortOrder"] == 9
    assert upd["isActive"] is False


async def test_superadmin_plans_crud(
    client: AsyncClient, seeded_superadmin, db_session
):
    _, _, headers = seeded_superadmin

    # Create two plans
    r1 = await client.post(
        "/api/superadmin/plans",
        json={
            "code": "starter",
            "name": "Starter",
            "description": "Entry tier",
            "priceMonthlyPaise": 99900,
            "priceYearlyPaise": 999000,
            "whatsappCreditsMonthly": 100,
            "maxMembers": 300,
            "maxStaff": 3,
            "maxBranches": 1,
            "features": ["300 members", "1 branch"],
            "isPublic": True,
            "isActive": True,
            "sortOrder": 2,
            "isHighlighted": False,
        },
        headers=headers,
    )
    assert r1.status_code == 201, r1.text
    p1 = r1.json()
    assert p1["code"] == "starter"
    assert p1["features"] == ["300 members", "1 branch"]

    # Duplicate code -> 409
    r_dup = await client.post(
        "/api/superadmin/plans",
        json={"code": "starter", "name": "Dup"},
        headers=headers,
    )
    assert r_dup.status_code == 409

    r2 = await client.post(
        "/api/superadmin/plans",
        json={
            "code": "growth",
            "name": "Growth",
            "priceMonthlyPaise": 199900,
            "whatsappCreditsMonthly": 300,
            "maxMembers": 1000,
            "maxStaff": 10,
            "maxBranches": 3,
            "sortOrder": 1,
            "isHighlighted": True,
        },
        headers=headers,
    )
    assert r2.status_code == 201, r2.text

    # List ordered by sortOrder
    r_list = await client.get("/api/superadmin/plans", headers=headers)
    assert r_list.status_code == 200
    assert [p["code"] for p in r_list.json()] == ["growth", "starter"]

    # Patch
    r_patch = await client.patch(
        f"/api/superadmin/plans/{p1['id']}",
        json={"name": "Basic Updated", "priceMonthlyPaise": 109900, "isHighlighted": True},
        headers=headers,
    )
    assert r_patch.status_code == 200, r_patch.text
    assert r_patch.json()["name"] == "Basic Updated"
    assert r_patch.json()["priceMonthlyPaise"] == 109900
    assert r_patch.json()["isHighlighted"] is True

    # Soft delete
    r_del = await client.delete(f"/api/superadmin/plans/{p1['id']}", headers=headers)
    assert r_del.status_code == 200, r_del.text
    assert r_del.json()["isActive"] is False

    tier_row = (
        await db_session.execute(select(PlanTier).where(PlanTier.id == UUID(p1["id"])))
    ).scalars().first()
    assert tier_row is not None
    assert tier_row.isActive is False


async def test_superadmin_patch_gym_subscription_copies_tier_limits(
    client: AsyncClient,
    seeded_superadmin,
    gym_a: GymContext,
    gym_b: GymContext,
    db_session,
):
    _, _, headers = seeded_superadmin
    now = datetime.now(timezone.utc)
    future = now + timedelta(days=30)

    tier = PlanTier(
        code="growth",
        name="Growth",
        priceMonthlyPaise=149900,
        whatsappCreditsMonthly=250,
        maxMembers=500,
        maxStaff=8,
        maxBranches=2,
    )
    db_session.add(tier)
    await db_session.execute(
        update(GymSubscription)
        .where(GymSubscription.gymId == UUID(gym_a.id))
        .values(
            status="past_due",
            purgeAfter=now + timedelta(days=5),
            readOnlyReason="expired",
        )
    )
    # Remove gym_b subscription to test auto-creation on PATCH
    await db_session.execute(
        delete(GymSubscription).where(GymSubscription.gymId == UUID(gym_b.id))
    )
    await db_session.commit()
    await db_session.refresh(tier)

    r = await client.patch(
        f"/api/superadmin/gyms/{gym_a.id}/subscription",
        json={
            "planTierId": str(tier.id),
            "status": "active",
            "currentPeriodStart": now.isoformat(),
            "currentPeriodEnd": future.isoformat(),
        },
        headers=headers,
    )
    assert r.status_code == 200, r.text
    sub = r.json()
    assert sub["plan"] == "growth"
    assert sub["planTierId"] == str(tier.id)
    assert sub["status"] == "active"
    assert sub["maxMembers"] == 500
    assert sub["maxStaff"] == 8
    assert sub["maxBranches"] == 2
    assert sub["purgeAfter"] is None
    assert sub["readOnlyReason"] is None

    # Override maxMembers alongside planTierId
    r_override = await client.patch(
        f"/api/superadmin/gyms/{gym_b.id}/subscription",
        json={
            "planTierId": str(tier.id),
            "maxMembers": 750,
            "status": "trial",
            "trialEndsAt": (now + timedelta(days=7)).isoformat(),
        },
        headers=headers,
    )
    assert r_override.status_code == 200, r_override.text
    sub_b = r_override.json()
    assert sub_b["plan"] == "growth"
    assert sub_b["maxMembers"] == 750
    assert sub_b["maxStaff"] == 8
    assert sub_b["maxBranches"] == 2
    assert sub_b["status"] == "trial"


async def test_superadmin_reset_owner_password_and_login(
    client: AsyncClient,
    seeded_superadmin,
    gym_a: GymContext,
    db_session,
):
    _, _, headers = seeded_superadmin

    # Owner logs in first so a RefreshToken exists
    r_orig_login = await client.post(
        "/api/auth/login",
        json={"identifier": gym_a.owner_username, "password": gym_a.owner_password},
    )
    assert r_orig_login.status_code == 200, r_orig_login.text
    orig_refresh = r_orig_login.json()["refresh_token"]
    client.cookies.clear()

    r_reset = await client.post(
        f"/api/superadmin/gyms/{gym_a.id}/reset-owner-password",
        headers=headers,
    )
    assert r_reset.status_code == 200, r_reset.text
    temp_pw = r_reset.json()["temporaryPassword"]
    assert isinstance(temp_pw, str) and len(temp_pw) >= 8

    # Old refresh token must be revoked
    rt_hash = hashlib.sha256(orig_refresh.encode()).hexdigest()
    rt_row = (
        await db_session.execute(select(RefreshToken).where(RefreshToken.tokenHash == rt_hash))
    ).scalars().first()
    assert rt_row is not None
    assert rt_row.isRevoked is True

    r_refresh = await client.post("/api/auth/refresh", json={"refresh_token": orig_refresh})
    assert r_refresh.status_code == 401

    # Old password fails; temporary password logs in via POST /api/auth/login
    r_old_pw = await client.post(
        "/api/auth/login",
        json={"identifier": gym_a.owner_username, "password": gym_a.owner_password},
    )
    assert r_old_pw.status_code == 401

    r_temp_pw = await client.post(
        "/api/auth/login",
        json={"identifier": gym_a.owner_username, "password": temp_pw},
    )
    assert r_temp_pw.status_code == 200, r_temp_pw.text
    assert r_temp_pw.json()["role"] == "OWNER"
    assert r_temp_pw.json()["gym_id"] == gym_a.id


async def test_public_plans_and_maintenance_endpoints(
    client: AsyncClient, seeded_superadmin, db_session
):
    _, _, headers = seeded_superadmin

    db_session.add_all([
        PlanTier(
            code="pro",
            name="Pro",
            description="For growing gyms",
            priceMonthlyPaise=199900,
            whatsappCreditsMonthly=300,
            maxMembers=1000,
            maxStaff=10,
            maxBranches=3,
            features=["1000 members", "3 branches"],
            isPublic=True,
            isActive=True,
            sortOrder=2,
            isHighlighted=True,
        ),
        PlanTier(
            code="basic",
            name="Basic",
            priceMonthlyPaise=99900,
            whatsappCreditsMonthly=100,
            maxMembers=300,
            maxStaff=3,
            maxBranches=1,
            isPublic=True,
            isActive=True,
            sortOrder=1,
            isHighlighted=False,
        ),
        PlanTier(
            code="hidden_internal",
            name="Internal",
            priceMonthlyPaise=0,
            isPublic=False,
            isActive=True,
            sortOrder=0,
        ),
        PlanTier(
            code="retired",
            name="Retired",
            priceMonthlyPaise=50000,
            isPublic=True,
            isActive=False,
            sortOrder=0,
        ),
    ])
    await db_session.commit()

    # Update trial_days to verify public endpoint reads platform setting
    r_trial = await client.put(
        "/api/superadmin/settings/trial_days",
        json={"value": 14},
        headers=headers,
    )
    assert r_trial.status_code == 200

    # Public plans (no auth)
    r_pub_plans = await client.get("/api/public/plans")
    assert r_pub_plans.status_code == 200, r_pub_plans.text
    pub_data = r_pub_plans.json()
    assert pub_data["trialDays"] == 14
    assert [p["code"] for p in pub_data["plans"]] == ["basic", "pro"]
    assert pub_data["plans"][1]["isHighlighted"] is True
    assert pub_data["plans"][1]["features"] == ["1000 members", "3 branches"]

    # Default maintenance (no auth)
    r_maint_default = await client.get("/api/public/maintenance")
    assert r_maint_default.status_code == 200, r_maint_default.text
    m0 = r_maint_default.json()
    assert m0["noticeVisible"] is False
    assert m0["restrictInEffect"] is False

    # Active notice in window, restrict expired
    now = datetime.now(timezone.utc)
    r_maint_set = await client.put(
        "/api/superadmin/settings/maintenance",
        json={
            "value": {
                "noticeActive": True,
                "noticeMessage": "Scheduled maintenance tonight",
                "noticeStartsAt": (now - timedelta(hours=1)).isoformat(),
                "noticeEndsAt": (now + timedelta(hours=1)).isoformat(),
                "restrictActive": True,
                "restrictMessage": "Read-only mode",
                "restrictStartsAt": (now - timedelta(hours=3)).isoformat(),
                "restrictEndsAt": (now - timedelta(hours=2)).isoformat(),
            }
        },
        headers=headers,
    )
    assert r_maint_set.status_code == 200, r_maint_set.text

    r_maint_live = await client.get("/api/public/maintenance")
    assert r_maint_live.status_code == 200
    m1 = r_maint_live.json()
    assert m1["noticeVisible"] is True
    assert m1["restrictInEffect"] is False
    assert m1["noticeMessage"] == "Scheduled maintenance tonight"
