"""Unified login and auth API-contract tests (Phase 3 target behavior)."""

from datetime import datetime, timezone
from uuid import UUID

import pytest
from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, make_csrf_headers
from models import Gym
from models.auth import OTPStore


def _assert_login_payload(
    resp_json: dict,
    *,
    gym_id: str,
    role: str,
    user_id: str | None,
) -> None:
    assert resp_json["access_token"]
    assert resp_json["refresh_token"]
    assert resp_json["csrf_token"]
    assert resp_json["gym_id"] == gym_id
    assert resp_json["role"] == role
    assert resp_json.get("user_id") == user_id


async def test_login_owner_username(client: AsyncClient, gym_a: GymContext):
    resp = await client.post(
        "/api/auth/login",
        json={"identifier": gym_a.owner_username, "password": gym_a.owner_password},
    )
    assert resp.status_code == 200
    _assert_login_payload(
        resp.json(), gym_id=gym_a.id, role="OWNER", user_id=None
    )
    assert "access_token" in resp.cookies
    assert "refresh_token" in resp.cookies
    assert "csrf_token" in resp.cookies


async def test_login_owner_legacy_username_key(
    client: AsyncClient, gym_a: GymContext
):
    resp = await client.post(
        "/api/auth/login",
        json={"username": gym_a.owner_username, "password": gym_a.owner_password},
    )
    assert resp.status_code == 200
    _assert_login_payload(
        resp.json(), gym_id=gym_a.id, role="OWNER", user_id=None
    )


async def test_login_owner_email(client: AsyncClient, gym_a: GymContext):
    resp = await client.post(
        "/api/auth/login",
        json={"identifier": gym_a.owner_email, "password": gym_a.owner_password},
    )
    assert resp.status_code == 200
    _assert_login_payload(
        resp.json(), gym_id=gym_a.id, role="OWNER", user_id=None
    )


async def test_login_staff_username(client: AsyncClient, gym_a: GymContext):
    resp = await client.post(
        "/api/auth/login",
        json={"identifier": gym_a.staff_username, "password": gym_a.staff_password},
    )
    assert resp.status_code == 200
    _assert_login_payload(
        resp.json(), gym_id=gym_a.id, role="STAFF", user_id=gym_a.staff_id
    )


async def test_login_manager_username_returns_real_role(
    client: AsyncClient, gym_a: GymContext
):
    resp = await client.post(
        "/api/auth/login",
        json={
            "identifier": gym_a.manager_username,
            "password": gym_a.manager_password,
        },
    )
    assert resp.status_code == 200
    _assert_login_payload(
        resp.json(), gym_id=gym_a.id, role="MANAGER", user_id=gym_a.manager_id
    )


async def test_login_staff_email(client: AsyncClient, gym_a: GymContext):
    resp = await client.post(
        "/api/auth/login",
        json={"identifier": gym_a.staff_email, "password": gym_a.staff_password},
    )
    assert resp.status_code == 200
    _assert_login_payload(
        resp.json(), gym_id=gym_a.id, role="STAFF", user_id=gym_a.staff_id
    )


async def test_login_mixed_case_identifiers(
    client: AsyncClient, gym_a: GymContext
):
    cases = [
        (gym_a.owner_username.upper(), gym_a.owner_password, "OWNER", None),
        (gym_a.owner_email.swapcase(), gym_a.owner_password, "OWNER", None),
        (
            f"  {gym_a.staff_username.upper()}  ",
            gym_a.staff_password,
            "STAFF",
            gym_a.staff_id,
        ),
        (
            gym_a.staff_email.upper(),
            gym_a.staff_password,
            "STAFF",
            gym_a.staff_id,
        ),
    ]
    for identifier, password, role, user_id in cases:
        resp = await client.post(
            "/api/auth/login",
            json={"identifier": identifier, "password": password},
        )
        assert resp.status_code == 200, f"Failed for {identifier!r}: {resp.text}"
        _assert_login_payload(
            resp.json(), gym_id=gym_a.id, role=role, user_id=user_id
        )


async def test_login_wrong_password(client: AsyncClient, gym_a: GymContext):
    for identifier in (
        gym_a.owner_username,
        gym_a.owner_email,
        gym_a.staff_username,
        gym_a.staff_email,
    ):
        resp = await client.post(
            "/api/auth/login",
            json={"identifier": identifier, "password": "WrongPassword123"},
        )
        assert resp.status_code == 401
        assert resp.json()["detail"] == "Invalid username/email or password."


async def test_login_inactive_staff_rejected(
    client: AsyncClient, gym_a: GymContext
):
    for identifier in (gym_a.inactive_staff_username, gym_a.inactive_staff_email):
        resp = await client.post(
            "/api/auth/login",
            json={
                "identifier": identifier,
                "password": gym_a.inactive_staff_password,
            },
        )
        assert resp.status_code == 401
        assert resp.json()["detail"] == "Invalid username/email or password."


async def test_login_deleted_gym_rejected(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await db_session.execute(
        update(Gym)
        .where(Gym.id == UUID(gym_a.id))
        .values(isDeleted=True, deletedAt=datetime.now(timezone.utc))
    )
    await db_session.commit()

    for identifier, password in (
        (gym_a.owner_username, gym_a.owner_password),
        (gym_a.staff_email, gym_a.staff_password),
    ):
        resp = await client.post(
            "/api/auth/login",
            json={"identifier": identifier, "password": password},
        )
        assert resp.status_code == 401


async def test_at_in_username_rejected(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    # Staff create with '@' in username must be rejected (400 or 422)
    staff_resp = await client.post(
        "/api/staff",
        headers=make_csrf_headers(gym_a.owner_token),
        json={
            "username": "bad@staffname",
            "password": "ValidPassword1",
            "role": "STAFF",
        },
    )
    assert staff_resp.status_code in (400, 422)

    # Signup with '@' in username must be rejected (400 or 422)
    import hashlib
    import secrets
    from datetime import timedelta
    from core.security import get_password_hash

    raw_token = secrets.token_urlsafe(16)
    db_session.add(
        OTPStore(
            email="newgym_at_test@example.com",
            otpHash=get_password_hash("123456"),
            lookupTokenHash=hashlib.sha256(raw_token.encode()).hexdigest(),
            tokenType="otp",
            expiresAt=datetime.now(timezone.utc) + timedelta(minutes=10),
        )
    )
    await db_session.commit()

    signup_resp = await client.post(
        "/api/auth/signup",
        json={
            "username": "bad@ownername",
            "password": "ValidPassword1",
            "GYMNAME": "Bad Username Gym",
            "EMAILID": "newgym_at_test@example.com",
            "otp": "123456",
            "otp_token": raw_token,
        },
    )
    assert signup_resp.status_code in (400, 422)


async def test_legacy_slug_endpoints_return_410(
    client: AsyncClient, gym_a: GymContext
):
    r1 = await client.post(
        "/api/auth/staff-login",
        json={
            "gym_slug": gym_a.slug,
            "username": gym_a.staff_username,
            "password": gym_a.staff_password,
        },
    )
    r2 = await client.get(f"/api/auth/check-slug/{gym_a.slug}")
    r3 = await client.get(f"/api/auth/gym-by-slug/{gym_a.slug}")

    for resp in (r1, r2, r3):
        assert resp.status_code == 410
        assert resp.json()["detail"] == "Use /api/auth/login"
