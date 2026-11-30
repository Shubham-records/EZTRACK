"""Global login-identity uniqueness (409) and soft-delete/restore tests (Phase 3)."""

import hashlib
import secrets
from datetime import datetime, timedelta, timezone

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, make_csrf_headers
from core.security import get_password_hash
from models.auth import OTPStore


async def _seed_signup_otp(db: AsyncSession, email: str, otp: str = "123456") -> str:
    raw_token = secrets.token_urlsafe(16)
    db.add(
        OTPStore(
            email=email.strip().lower(),
            otpHash=get_password_hash(otp),
            lookupTokenHash=hashlib.sha256(raw_token.encode()).hexdigest(),
            tokenType="otp",
            expiresAt=datetime.now(timezone.utc) + timedelta(minutes=10),
        )
    )
    await db.commit()
    return raw_token


async def test_staff_username_collision_same_gym_returns_409(
    client: AsyncClient, gym_a: GymContext
):
    for candidate in (gym_a.staff_username, gym_a.staff_username.upper()):
        resp = await client.post(
            "/api/staff",
            headers=make_csrf_headers(gym_a.owner_token),
            json={
                "username": candidate,
                "password": "ValidPassword1",
                "role": "STAFF",
            },
        )
        assert resp.status_code == 409
        assert resp.json()["detail"] == "Username already taken"


async def test_staff_username_collision_across_gyms_and_owners_returns_409(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    # Gym B cannot create staff using Gym A's staff username or Gym A's owner username
    for taken_username in (
        gym_a.staff_username,
        gym_a.staff_username.upper(),
        gym_a.owner_username,
        gym_b.owner_username,
    ):
        resp = await client.post(
            "/api/staff",
            headers=make_csrf_headers(gym_b.owner_token),
            json={
                "username": taken_username,
                "password": "ValidPassword1",
                "role": "STAFF",
            },
        )
        assert resp.status_code == 409
        assert resp.json()["detail"] == "Username already taken"


async def test_staff_email_collision_across_owners_and_gyms_returns_409(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    # Create staff with existing owner or staff email -> 409
    for idx, taken_email in enumerate(
        (gym_a.owner_email, gym_a.staff_email.upper(), gym_b.owner_email)
    ):
        resp = await client.post(
            "/api/staff",
            headers=make_csrf_headers(gym_b.owner_token),
            json={
                "username": f"unique_staff_email_chk_{idx}",
                "email": taken_email,
                "password": "ValidPassword1",
                "role": "STAFF",
            },
        )
        assert resp.status_code == 409
        assert resp.json()["detail"] == "Email already taken"

    # Updating an existing staff's email to an already-claimed email -> 409
    upd_resp = await client.put(
        f"/api/staff/{gym_b.staff_id}",
        headers=make_csrf_headers(gym_b.owner_token),
        json={"email": gym_a.staff_email},
    )
    assert upd_resp.status_code == 409
    assert upd_resp.json()["detail"] == "Email already taken"


async def test_signup_collisions_across_owners_and_staff_return_409(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    # 1. New email + existing staff username -> 409
    fresh_email = "fresh_signup_gym@example.com"
    tok1 = await _seed_signup_otp(db_session, fresh_email)
    r_user = await client.post(
        "/api/auth/signup",
        json={
            "username": gym_a.staff_username.upper(),
            "password": "ValidPassword1",
            "GYMNAME": "Collision Gym",
            "EMAILID": fresh_email,
            "otp": "123456",
            "otp_token": tok1,
        },
    )
    assert r_user.status_code == 409

    # 2. Existing staff email + fresh username -> 409
    tok2 = await _seed_signup_otp(db_session, gym_a.staff_email)
    r_email = await client.post(
        "/api/auth/signup",
        json={
            "username": "brand_new_owner_99",
            "password": "ValidPassword1",
            "GYMNAME": "Collision Gym 2",
            "EMAILID": gym_a.staff_email,
            "otp": "123456",
            "otp_token": tok2,
        },
    )
    assert r_email.status_code == 409


async def test_soft_delete_keeps_identity_and_restore_preserves_it(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    # 1. Soft-delete Gym A's active staff
    del_resp = await client.delete(
        f"/api/staff/{gym_a.staff_id}",
        headers=make_csrf_headers(gym_a.owner_token),
    )
    assert del_resp.status_code == 204

    # 2. Archived staff cannot log in
    login_archived = await client.post(
        "/api/auth/login",
        json={"identifier": gym_a.staff_username, "password": gym_a.staff_password},
    )
    assert login_archived.status_code == 401

    # 3. Identity stays reserved while soft-deleted (409 in Gym B and Gym A)
    for target_gym in (gym_a, gym_b):
        take_user = await client.post(
            "/api/staff",
            headers=make_csrf_headers(target_gym.owner_token),
            json={
                "username": gym_a.staff_username,
                "password": "ValidPassword1",
                "role": "STAFF",
            },
        )
        assert take_user.status_code == 409

        take_email = await client.post(
            "/api/staff",
            headers=make_csrf_headers(target_gym.owner_token),
            json={
                "username": f"other_user_{target_gym.id[:6]}",
                "email": gym_a.staff_email,
                "password": "ValidPassword1",
                "role": "STAFF",
            },
        )
        assert take_email.status_code == 409

    # 4. Restore staff -> keeps identity and can log in again
    restore_resp = await client.post(
        f"/api/staff/{gym_a.staff_id}/restore",
        headers=make_csrf_headers(gym_a.owner_token),
    )
    assert restore_resp.status_code == 200
    assert restore_resp.json()["username"] == gym_a.staff_username
    assert restore_resp.json()["email"] == gym_a.staff_email

    login_restored = await client.post(
        "/api/auth/login",
        json={"identifier": gym_a.staff_email, "password": gym_a.staff_password},
    )
    assert login_restored.status_code == 200
    assert login_restored.json()["user_id"] == gym_a.staff_id


async def test_empty_staff_email_coerced_to_none_no_collision(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    r1 = await client.post(
        "/api/staff",
        headers=make_csrf_headers(gym_a.owner_token),
        json={
            "username": "noemail_staff_1",
            "email": "",
            "password": "ValidPassword1",
            "role": "STAFF",
        },
    )
    assert r1.status_code == 201
    assert r1.json()["email"] is None

    r2 = await client.post(
        "/api/staff",
        headers=make_csrf_headers(gym_b.owner_token),
        json={
            "username": "noemail_staff_2",
            "email": "   ",
            "password": "ValidPassword1",
            "role": "STAFF",
        },
    )
    assert r2.status_code == 201
    assert r2.json()["email"] is None
