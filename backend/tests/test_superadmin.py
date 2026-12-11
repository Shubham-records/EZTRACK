"""Tests for platform superadmin authentication, isolation, CSRF, and endpoints."""

from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from jose import jwt
from sqlalchemy import update

from conftest import GymContext
from core.config import settings
from core.security import get_password_hash
from core.superadmin_auth import create_superadmin_token
from models import Gym, GymSubscription, Member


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


def _claims(token: str) -> dict:
    return jwt.get_unverified_claims(token)


async def _sa_login(client: AsyncClient, username: str, password: str):
    return await client.post(
        "/api/superadmin/login",
        json={"username": username, "password": password},
    )


# ─── Auth & Configuration ────────────────────────────────────────────────────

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


async def test_superadmin_login_success_and_me(
    client: AsyncClient, configured_superadmin
):
    username, password = configured_superadmin
    r = await _sa_login(client, username, password)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["token_type"] == "bearer"
    assert body["expires_in"] == 3600
    token = body["access_token"]
    assert token

    claims = _claims(token)
    assert claims["scope"] == "superadmin"
    assert claims["sa"] == username
    assert "sub" not in claims
    assert "gymId" not in claims

    me = await client.get(
        "/api/superadmin/me",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert me.status_code == 200, me.text
    assert me.json() == {"username": username}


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
    client: AsyncClient, configured_superadmin
):
    for path in (
        "/api/superadmin/me",
        "/api/superadmin/dashboard",
        "/api/superadmin/gyms",
        "/api/superadmin/lookup?identifier=test",
    ):
        r = await client.get(path)
        assert r.status_code == 401, f"{path}: {r.status_code} {r.text}"

    # Even if a valid superadmin token is sent in an access_token cookie,
    # require_superadmin must only read Authorization Bearer and return 401.
    token = create_superadmin_token()
    r_cookie = await client.get(
        "/api/superadmin/gyms",
        headers={"Cookie": f"access_token={token}"},
    )
    assert r_cookie.status_code == 401


async def test_superadmin_csrf_middleware_requires_bearer_on_mutations(
    client: AsyncClient, configured_superadmin, gym_a: GymContext
):
    # State-changing request under /api/superadmin/ without Bearer must return 401 JSON
    r_no_bearer = await client.post(
        "/api/superadmin/gyms",
        headers={"Cookie": f"access_token={gym_a.owner_token}"},
    )
    assert r_no_bearer.status_code == 401

    # With a valid Bearer token, cookie CSRF is bypassed even if auth cookies exist
    # (POST /api/superadmin/gyms is not a route, so reaching 405 proves CSRF did not 403)
    sa_token = create_superadmin_token()
    r_with_bearer = await client.post(
        "/api/superadmin/gyms",
        headers={
            "Authorization": f"Bearer {sa_token}",
            "Cookie": f"access_token={gym_a.owner_token}",
        },
    )
    assert r_with_bearer.status_code != 403


async def test_gym_owner_and_staff_tokens_rejected_on_superadmin_401(
    client: AsyncClient, configured_superadmin, gym_a: GymContext
):
    for path in (
        "/api/superadmin/gyms",
        "/api/superadmin/dashboard",
        "/api/superadmin/me",
        f"/api/superadmin/gyms/{gym_a.id}",
        f"/api/superadmin/lookup?identifier={gym_a.owner_email}",
    ):
        r_owner = await client.get(path, headers=gym_a.owner_headers)
        assert r_owner.status_code == 401, f"owner on {path}: {r_owner.status_code}"

        r_staff = await client.get(path, headers=gym_a.staff_headers)
        assert r_staff.status_code == 401, f"staff on {path}: {r_staff.status_code}"


async def test_superadmin_token_rejected_by_normal_gym_endpoints_401(
    client: AsyncClient, configured_superadmin, gym_a: GymContext
):
    sa_token = create_superadmin_token()
    sa_headers = {"Authorization": f"Bearer {sa_token}"}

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
    configured_superadmin,
    gym_a: GymContext,
    gym_b: GymContext,
    db_session,
):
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

    sa_token = create_superadmin_token()
    headers = {"Authorization": f"Bearer {sa_token}"}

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
    configured_superadmin,
    gym_a: GymContext,
    gym_b: GymContext,
    db_session,
):
    now = datetime.now(timezone.utc)
    # Put gym_b on a trial ending in 3 days
    await db_session.execute(
        update(GymSubscription)
        .where(GymSubscription.gymId == UUID(gym_b.id))
        .values(status="trial", trialEndsAt=now + timedelta(days=3))
    )
    db_session.add(Member(id=uuid4(), gymId=UUID(gym_a.id), Name="M1", isDeleted=False))
    await db_session.commit()

    sa_token = create_superadmin_token()
    r = await client.get(
        "/api/superadmin/dashboard",
        headers={"Authorization": f"Bearer {sa_token}"},
    )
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
