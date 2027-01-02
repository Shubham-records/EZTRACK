"""Tests for single login supporting gym accounts and superadmins."""

import hashlib
import asyncio
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from jose import jwt
from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError

from conftest import GymContext
from core import identity
from core.config import settings
from core.security import get_password_hash
from models import Gym, LoginIdentity, RefreshToken, SuperAdmin, User
from models.auth import OTPStore
from scripts.create_superadmin import _upsert_superadmin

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
    return sa


def _claims(token: str) -> dict:
    return jwt.get_unverified_claims(token)


def _cookie_header(resp, name: str) -> str:
    for header in resp.headers.get_list("set-cookie"):
        if header.lower().startswith(f"{name.lower()}="):
            return header
    return ""


# ─── Login, Client Gate, Case, Timing, Bootstrap ─────────────────────────────

async def test_superadmin_login_with_web_client(
    client: AsyncClient, seeded_superadmin, db_session
):
    sa_id = seeded_superadmin.id
    r = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": SA_PASS, "client": "web"},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["role"] == "SUPERADMIN"
    assert body["gym_id"] is None
    assert body["user_id"] is None
    assert body["message"] == "Login successful!"
    assert body["access_token"]
    assert body["refresh_token"]
    assert body["csrf_token"]

    claims = _claims(body["access_token"])
    assert claims["scope"] == "superadmin"
    assert claims["sa"] == str(sa_id)
    assert "sub" not in claims
    assert "gymId" not in claims
    exp_delta = datetime.fromtimestamp(claims["exp"], tz=timezone.utc) - datetime.now(timezone.utc)
    assert timedelta(minutes=25) <= exp_delta <= timedelta(minutes=31)

    assert "access_token" in r.cookies
    assert "refresh_token" in r.cookies
    assert "csrf_token" in r.cookies
    assert "max-age=43200" in _cookie_header(r, "refresh_token").lower()
    assert "max-age=1800" in _cookie_header(r, "access_token").lower()

    db_session.expire_all()
    sa_db = (await db_session.execute(select(SuperAdmin).where(SuperAdmin.id == sa_id))).scalar_one()
    assert sa_db.lastLoginAt is not None

    rt = (
        await db_session.execute(
            select(RefreshToken).where(RefreshToken.superAdminId == sa_id)
        )
    ).scalar_one()
    assert rt.gymId is None
    assert rt.userId is None
    assert rt.isRevoked is False


async def test_superadmin_login_without_web_client_returns_403_and_creates_nothing(
    client: AsyncClient, seeded_superadmin, db_session
):
    sa_id = seeded_superadmin.id
    for extra in ({}, {"client": None}, {"client": "mobile"}):
        r = await client.post(
            "/api/auth/login",
            json={"identifier": SA_USER, "password": SA_PASS, **extra},
        )
        assert r.status_code == 403, r.text
        assert r.json()["detail"] == "Superadmin login works only on the website."
        assert "access_token" not in r.cookies
        assert "refresh_token" not in r.cookies
        assert "csrf_token" not in r.cookies

    tokens = (await db_session.execute(select(RefreshToken))).scalars().all()
    assert tokens == []
    db_session.expire_all()
    sa_db = (
        await db_session.execute(select(SuperAdmin).where(SuperAdmin.id == sa_id))
    ).scalar_one()
    assert sa_db.lastLoginAt is None


async def test_wrong_password_401_matches_unknown_name_and_runs_one_bcrypt(
    client: AsyncClient, seeded_superadmin, monkeypatch
):
    import core.security as sec_mod

    orig_verify = sec_mod.pwd_context.verify
    calls: list[str] = []

    def _counting_verify(plain, hashed):
        calls.append(hashed)
        return orig_verify(plain, hashed)

    monkeypatch.setattr(sec_mod.pwd_context, "verify", _counting_verify)

    r_unknown = await client.post(
        "/api/auth/login",
        json={"identifier": "unknown_user_xyz", "password": "WrongPassword1!"},
    )
    assert len(calls) == 1
    calls.clear()

    r_bad_pw_web = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": "WrongPassword1!", "client": "web"},
    )
    assert len(calls) == 1
    calls.clear()

    # Wrong password without client must return 401, not 403.
    r_bad_pw_no_client = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": "WrongPassword1!"},
    )
    assert len(calls) == 1

    assert r_unknown.status_code == 401
    assert r_bad_pw_web.status_code == 401
    assert r_bad_pw_no_client.status_code == 401
    assert r_bad_pw_web.json() == r_unknown.json()
    assert r_bad_pw_no_client.json() == r_unknown.json()


async def test_superadmin_login_case_insensitive_and_trimmed(
    client: AsyncClient, seeded_superadmin
):
    for variant in (SA_USER.upper(), f"  {SA_USER.title()}  "):
        r = await client.post(
            "/api/auth/login",
            json={"identifier": variant, "password": SA_PASS, "client": "web"},
        )
        client.cookies.clear()
        assert r.status_code == 200, r.text
        assert r.json()["role"] == "SUPERADMIN"


async def test_env_bootstrap_through_single_login_claims_identity(
    client: AsyncClient, configured_superadmin, db_session
):
    username, password = configured_superadmin

    # Non-web client must reject before creating the SuperAdmin row.
    r_no_client = await client.post(
        "/api/auth/login",
        json={"identifier": username, "password": password},
    )
    assert r_no_client.status_code == 403
    assert (await db_session.execute(select(SuperAdmin))).scalars().all() == []
    assert (await db_session.execute(select(LoginIdentity))).scalars().all() == []

    # Web client bootstraps SuperAdmin and claims LoginIdentity.
    r = await client.post(
        "/api/auth/login",
        json={"identifier": username.upper(), "password": password, "client": "web"},
    )
    client.cookies.clear()
    assert r.status_code == 200, r.text
    assert r.json()["role"] == "SUPERADMIN"

    sa_row = (
        await db_session.execute(select(SuperAdmin).where(SuperAdmin.username == username))
    ).scalar_one()
    assert sa_row.lastLoginAt is not None

    li = (
        await db_session.execute(
            select(LoginIdentity).where(LoginIdentity.identifier == username.lower())
        )
    ).scalar_one()
    assert li.kind == "username"
    assert li.superAdminId == sa_row.id
    assert li.gymId is None
    assert li.userId is None


# ─── Refresh, Reuse Detection, Logout, Expiry ────────────────────────────────

async def _make_tokens_older(db_session, seconds: int) -> None:
    await db_session.execute(
        update(RefreshToken).values(
            createdAt=RefreshToken.createdAt - timedelta(seconds=seconds)
        )
    )
    await db_session.commit()


async def _superadmin_login_token(client: AsyncClient) -> str:
    r = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": SA_PASS, "client": "web"},
    )
    assert r.status_code == 200, r.text
    client.cookies.clear()
    return r.json()["refresh_token"]


async def _refresh(client: AsyncClient, token: str):
    r = await client.post("/api/auth/refresh", json={"refresh_token": token})
    client.cookies.clear()
    return r


async def test_lost_refresh_answer_does_not_end_the_session(
    client: AsyncClient, seeded_superadmin, db_session
):
    first = await _superadmin_login_token(client)
    await _make_tokens_older(db_session, seconds=3600)
    lost = await _refresh(client, first)  # The page closed and never stored this answer.
    assert lost.status_code == 200

    again = await _refresh(client, first)
    assert again.status_code == 200, again.text
    assert (await _refresh(client, again.json()["refresh_token"])).status_code == 200


async def test_older_stolen_token_gets_no_grace_time(
    client: AsyncClient, seeded_superadmin, db_session
):
    stolen = await _superadmin_login_token(client)
    second = (await _refresh(client, stolen)).json()["refresh_token"]
    await _make_tokens_older(db_session, seconds=1800)
    third = (await _refresh(client, second)).json()["refresh_token"]

    # The third token is new, but the stolen one is not directly before it.
    assert (await _refresh(client, stolen)).status_code == 401
    assert (await _refresh(client, third)).status_code == 401


async def test_no_grace_time_after_logout(
    client: AsyncClient, seeded_superadmin
):
    first = await _superadmin_login_token(client)
    second = (await _refresh(client, first)).json()["refresh_token"]
    await client.post("/api/auth/logout", json={"refresh_token": second})
    client.cookies.clear()
    for token in (first, second):
        assert (await _refresh(client, token)).status_code == 401


async def test_used_successor_gets_no_grace_time(
    client: AsyncClient, seeded_superadmin
):
    first = await _superadmin_login_token(client)
    second = (await _refresh(client, first)).json()["refresh_token"]
    third = (await _refresh(client, second)).json()["refresh_token"]

    # All tokens are new, but the second token was used.
    assert (await _refresh(client, first)).status_code == 401
    assert (await _refresh(client, third)).status_code == 401


# ─── Grace Time For Gym Owner And Staff Sessions ─────────────────────────────

async def _gym_login_token(client: AsyncClient, gym: GymContext, who: str) -> str:
    r = await client.post(
        "/api/auth/login",
        json={
            "identifier": getattr(gym, f"{who}_username"),
            "password": getattr(gym, f"{who}_password"),
            "client": "web",
        },
    )
    assert r.status_code == 200, r.text
    client.cookies.clear()
    return r.json()["refresh_token"]


GYM_ACCOUNTS = pytest.mark.parametrize("who", ["owner", "staff"])


@GYM_ACCOUNTS
async def test_gym_lost_refresh_answer_keeps_the_session(
    client: AsyncClient, gym_a: GymContext, db_session, who
):
    first = await _gym_login_token(client, gym_a, who)
    await _make_tokens_older(db_session, seconds=3600)
    lost = await _refresh(client, first)
    assert lost.status_code == 200

    again = await _refresh(client, first)
    assert again.status_code == 200, again.text
    claims = _claims(again.json()["access_token"])
    assert claims["role"] == who.upper()
    assert claims.get("userId") == (gym_a.staff_id if who == "staff" else None)
    assert (await _refresh(client, again.json()["refresh_token"])).status_code == 200


@pytest.mark.parametrize("who", ["owner", "staff", "superadmin"])
async def test_the_lost_token_itself_gets_no_grace_time(
    client: AsyncClient, gym_a: GymContext, seeded_superadmin, who
):
    if who == "superadmin":
        first = await _superadmin_login_token(client)
    else:
        first = await _gym_login_token(client, gym_a, who)
    lost = (await _refresh(client, first)).json()["refresh_token"]
    again = await _refresh(client, first)
    assert again.status_code == 200, again.text

    # A different person found the lost token. This use closes the session.
    assert (await _refresh(client, lost)).status_code == 401
    assert (await _refresh(client, again.json()["refresh_token"])).status_code == 401


@GYM_ACCOUNTS
async def test_gym_grace_time_ends(client: AsyncClient, gym_a: GymContext, db_session, who):
    first = await _gym_login_token(client, gym_a, who)
    second = (await _refresh(client, first)).json()["refresh_token"]
    await _make_tokens_older(db_session, seconds=31)
    assert (await _refresh(client, first)).status_code == 401
    assert (await _refresh(client, second)).status_code == 401


@GYM_ACCOUNTS
async def test_gym_older_token_gets_no_grace_time(
    client: AsyncClient, gym_a: GymContext, db_session, who
):
    stolen = await _gym_login_token(client, gym_a, who)
    second = (await _refresh(client, stolen)).json()["refresh_token"]
    await _make_tokens_older(db_session, seconds=1800)
    third = (await _refresh(client, second)).json()["refresh_token"]
    assert (await _refresh(client, stolen)).status_code == 401
    assert (await _refresh(client, third)).status_code == 401


@GYM_ACCOUNTS
async def test_gym_used_successor_gets_no_grace_time(
    client: AsyncClient, gym_a: GymContext, who
):
    first = await _gym_login_token(client, gym_a, who)
    second = (await _refresh(client, first)).json()["refresh_token"]
    third = (await _refresh(client, second)).json()["refresh_token"]
    assert (await _refresh(client, first)).status_code == 401
    assert (await _refresh(client, third)).status_code == 401


@GYM_ACCOUNTS
async def test_gym_no_grace_time_after_logout(client: AsyncClient, gym_a: GymContext, who):
    first = await _gym_login_token(client, gym_a, who)
    second = (await _refresh(client, first)).json()["refresh_token"]
    await client.post("/api/auth/logout", json={"refresh_token": second})
    client.cookies.clear()
    for token in (first, second):
        assert (await _refresh(client, token)).status_code == 401


@GYM_ACCOUNTS
async def test_gym_no_grace_time_after_password_change(
    client: AsyncClient, gym_a: GymContext, who
):
    first = await _gym_login_token(client, gym_a, who)
    second = (await _refresh(client, first)).json()["refresh_token"]
    changed = await client.post(
        "/api/auth/account/change-password",
        json={
            "currentPassword": getattr(gym_a, f"{who}_password"),
            "newPassword": "ChangedPass1x",
        },
        headers=getattr(gym_a, f"{who}_headers"),
    )
    assert changed.status_code == 200, changed.text
    client.cookies.clear()
    for token in (first, second):
        assert (await _refresh(client, token)).status_code == 401
    # The old family stays closed. The new session stays open.
    assert (await _refresh(client, changed.json()["refresh_token"])).status_code == 200


async def test_gym_no_grace_time_after_staff_is_disabled(
    client: AsyncClient, gym_a: GymContext
):
    first = await _gym_login_token(client, gym_a, "staff")
    second = (await _refresh(client, first)).json()["refresh_token"]
    r = await client.delete(f"/api/staff/{gym_a.staff_id}", headers=gym_a.owner_headers)
    assert r.status_code == 204, r.text
    client.cookies.clear()
    for token in (first, second):
        assert (await _refresh(client, token)).status_code == 401


@GYM_ACCOUNTS
async def test_gym_parallel_requests_leave_one_valid_token(
    client: AsyncClient, gym_a: GymContext, db_session, who
):
    first = await _gym_login_token(client, gym_a, who)
    answers = await asyncio.gather(
        *(client.post("/api/auth/refresh", json={"refresh_token": first}) for _ in range(2))
    )
    client.cookies.clear()
    assert [r.status_code for r in answers] == [200, 200]
    active = (
        await db_session.execute(
            select(RefreshToken).where(RefreshToken.isRevoked == False)
        )
    ).scalars().all()
    assert len(active) == 1


async def test_superadmin_refresh_rotates_and_reuse_revokes_family(
    client: AsyncClient, seeded_superadmin, db_session
):
    sa = seeded_superadmin
    r_login = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": SA_PASS, "client": "web"},
    )
    assert r_login.status_code == 200
    rt1 = r_login.json()["refresh_token"]
    client.cookies.clear()

    r_ref1 = await client.post("/api/auth/refresh", json={"refresh_token": rt1})
    assert r_ref1.status_code == 200, r_ref1.text
    assert "max-age=43200" in _cookie_header(r_ref1, "refresh_token").lower()
    client.cookies.clear()

    ref1_body = r_ref1.json()
    rt2 = ref1_body["refresh_token"]
    assert rt2 != rt1
    claims = _claims(ref1_body["access_token"])
    assert claims["scope"] == "superadmin"
    assert claims["sa"] == str(sa.id)
    assert "sub" not in claims
    assert "gymId" not in claims
    exp_delta = datetime.fromtimestamp(claims["exp"], tz=timezone.utc) - datetime.now(timezone.utc)
    assert timedelta(minutes=25) <= exp_delta <= timedelta(minutes=31)

    # After the grace time, replaying rt1 must revoke the whole family, including rt2.
    await _make_tokens_older(db_session, seconds=60)
    r_reuse = await client.post("/api/auth/refresh", json={"refresh_token": rt1})
    client.cookies.clear()
    assert r_reuse.status_code == 401

    r_after = await client.post("/api/auth/refresh", json={"refresh_token": rt2})
    client.cookies.clear()
    assert r_after.status_code == 401

    rows = (
        await db_session.execute(
            select(RefreshToken).where(RefreshToken.superAdminId == sa.id)
        )
    ).scalars().all()
    assert len(rows) == 2
    assert all(row.isRevoked is True for row in rows)


async def test_superadmin_refresh_fails_if_superadmin_deleted(
    client: AsyncClient, seeded_superadmin, db_session
):
    sa = seeded_superadmin
    r_login = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": SA_PASS, "client": "web"},
    )
    rt = r_login.json()["refresh_token"]
    client.cookies.clear()

    await db_session.execute(delete(SuperAdmin).where(SuperAdmin.id == sa.id))
    await db_session.commit()

    r_ref = await client.post("/api/auth/refresh", json={"refresh_token": rt})
    assert r_ref.status_code == 401


async def test_superadmin_logout_revokes_token_and_clears_cookies(
    client: AsyncClient, seeded_superadmin, db_session
):
    r_login = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": SA_PASS, "client": "web"},
    )
    assert r_login.status_code == 200
    rt = r_login.json()["refresh_token"]

    r_out = await client.post("/api/auth/logout")
    assert r_out.status_code == 200
    client.cookies.clear()

    r_ref = await client.post("/api/auth/refresh", json={"refresh_token": rt})
    assert r_ref.status_code == 401

    rt_row = (
        await db_session.execute(
            select(RefreshToken).where(
                RefreshToken.tokenHash == hashlib.sha256(rt.encode()).hexdigest()
            )
        )
    ).scalar_one()
    assert rt_row.isRevoked is True


async def test_refresh_expiry_12h_for_superadmin_and_6h_for_gym(
    client: AsyncClient, seeded_superadmin, gym_a: GymContext, db_session
):
    now = datetime.now(timezone.utc)

    r_sa = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": SA_PASS, "client": "web"},
    )
    assert r_sa.status_code == 200
    sa_rt_hash = hashlib.sha256(r_sa.json()["refresh_token"].encode()).hexdigest()
    client.cookies.clear()

    r_gym = await client.post(
        "/api/auth/login",
        json={"identifier": gym_a.owner_username, "password": gym_a.owner_password, "client": "web"},
    )
    assert r_gym.status_code == 200
    assert "max-age=21600" in _cookie_header(r_gym, "refresh_token").lower()
    gym_rt_hash = hashlib.sha256(r_gym.json()["refresh_token"].encode()).hexdigest()
    client.cookies.clear()

    sa_rt = (
        await db_session.execute(select(RefreshToken).where(RefreshToken.tokenHash == sa_rt_hash))
    ).scalar_one()
    gym_rt = (
        await db_session.execute(select(RefreshToken).where(RefreshToken.tokenHash == gym_rt_hash))
    ).scalar_one()

    sa_delta = sa_rt.expiresAt - now
    gym_delta = gym_rt.expiresAt - now
    assert timedelta(hours=11, minutes=55) <= sa_delta <= timedelta(hours=12, minutes=5)
    assert timedelta(hours=5, minutes=55) <= gym_delta <= timedelta(hours=6, minutes=5)


# ─── Isolation Between Gym and Superadmin ────────────────────────────────────

async def test_cross_scope_token_isolation(
    client: AsyncClient, seeded_superadmin, gym_a: GymContext
):
    r_sa = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": SA_PASS, "client": "web"},
    )
    assert r_sa.status_code == 200
    sa_token = r_sa.json()["access_token"]
    client.cookies.clear()

    for path in ("/api/members", "/api/staff", "/api/auth/me"):
        r_hdr = await client.get(path, headers={"Authorization": f"Bearer {sa_token}"})
        assert r_hdr.status_code == 401
        r_cookie = await client.get(path, headers={"Cookie": f"access_token={sa_token}"})
        assert r_cookie.status_code == 401

    # Superadmin routes read Authorization header only, never cookies.
    r_sa_cookie = await client.get(
        "/api/superadmin/me",
        headers={"Cookie": f"access_token={sa_token}"},
    )
    assert r_sa_cookie.status_code == 401

    for path in ("/api/superadmin/me", "/api/superadmin/gyms", "/api/superadmin/plans"):
        r_owner = await client.get(path, headers=gym_a.owner_headers)
        assert r_owner.status_code == 401


# ─── Uniqueness, Rename, Change Password, OTP ────────────────────────────────

async def test_signup_and_staff_create_reject_superadmin_name(
    client: AsyncClient, seeded_superadmin, gym_a: GymContext, db_session
):
    email = f"newgym_{uuid4().hex[:6]}@example.com"
    raw_tok = uuid4().hex
    db_session.add(
        OTPStore(
            email=email,
            otpHash=get_password_hash("123456"),
            lookupTokenHash=hashlib.sha256(raw_tok.encode()).hexdigest(),
            tokenType="otp",
            expiresAt=datetime.now(timezone.utc) + timedelta(minutes=10),
        )
    )
    await db_session.commit()

    r_signup = await client.post(
        "/api/auth/signup",
        json={
            "username": SA_USER.upper(),
            "password": "ValidPassword1",
            "GYMNAME": "Collision Gym",
            "EMAILID": email,
            "otp": "123456",
            "otp_token": raw_tok,
        },
    )
    assert r_signup.status_code == 409
    assert (await db_session.execute(select(Gym).where(Gym.email == email))).scalar_one_or_none() is None

    r_staff = await client.post(
        "/api/staff",
        json={"username": SA_USER.upper(), "password": "ValidPassword1", "role": "STAFF"},
        headers=gym_a.owner_headers,
    )
    assert r_staff.status_code == 409
    assert (
        await db_session.execute(select(User).where(User.username == SA_USER.lower()))
    ).scalar_one_or_none() is None


async def test_superadmin_rename_moves_identity_and_blocks_conflicts(
    client: AsyncClient, seeded_superadmin, gym_a: GymContext, db_session
):
    r_login = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": SA_PASS, "client": "web"},
    )
    sa_headers = {"Authorization": f"Bearer {r_login.json()['access_token']}"}
    client.cookies.clear()

    # Reject '@' in username.
    r_at = await client.patch(
        "/api/superadmin/me",
        json={"username": "admin@example.com"},
        headers=sa_headers,
    )
    assert r_at.status_code == 422

    # Conflict with gym owner or staff name returns 409.
    for taken in (gym_a.owner_username, gym_a.staff_username.upper()):
        r_409 = await client.patch(
            "/api/superadmin/me",
            json={"username": taken},
            headers=sa_headers,
        )
        assert r_409.status_code == 409
        assert r_409.json()["detail"] == "Username already taken"

    # Rename moves LoginIdentity to the new name and frees the old name.
    new_name = "renamed_platform_sa"
    r_ok = await client.patch(
        "/api/superadmin/me",
        json={"username": new_name},
        headers=sa_headers,
    )
    assert r_ok.status_code == 200
    assert r_ok.json() == {"username": new_name}

    old_li = (
        await db_session.execute(select(LoginIdentity).where(LoginIdentity.identifier == SA_USER))
    ).scalar_one_or_none()
    assert old_li is None
    new_li = (
        await db_session.execute(select(LoginIdentity).where(LoginIdentity.identifier == new_name))
    ).scalar_one()
    assert new_li.superAdminId == seeded_superadmin.id

    r_old_login = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": SA_PASS, "client": "web"},
    )
    assert r_old_login.status_code == 401

    r_new_login = await client.post(
        "/api/auth/login",
        json={"identifier": new_name, "password": SA_PASS, "client": "web"},
    )
    client.cookies.clear()
    assert r_new_login.status_code == 200

    # Freed old name can now be claimed by a gym staff user.
    r_staff = await client.post(
        "/api/staff",
        json={"username": SA_USER, "password": "ValidPassword1", "role": "STAFF"},
        headers=gym_a.owner_headers,
    )
    assert r_staff.status_code == 201


async def test_superadmin_change_password_revokes_old_and_returns_new_tokens(
    client: AsyncClient, seeded_superadmin
):
    r_login = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": SA_PASS, "client": "web"},
    )
    assert r_login.status_code == 200
    access_tok = r_login.json()["access_token"]
    old_rt = r_login.json()["refresh_token"]
    client.cookies.clear()

    new_pass = "NewSuperPass456!"
    r_cp = await client.post(
        "/api/superadmin/change-password",
        json={"currentPassword": SA_PASS, "newPassword": new_pass},
        headers={"Authorization": f"Bearer {access_tok}"},
    )
    assert r_cp.status_code == 200, r_cp.text
    cp_body = r_cp.json()
    assert cp_body["message"] == "Password updated successfully"
    assert cp_body["access_token"]
    assert cp_body["refresh_token"]
    assert cp_body["csrf_token"]
    assert "access_token" in r_cp.cookies
    assert "refresh_token" in r_cp.cookies
    assert "csrf_token" in r_cp.cookies
    client.cookies.clear()

    # The old access token stops at once. The new one works.
    for token, expected in ((access_tok, 401), (cp_body["access_token"], 200)):
        r_me = await client.get(
            "/api/superadmin/me", headers={"Authorization": f"Bearer {token}"}
        )
        assert r_me.status_code == expected, r_me.text

    # Old refresh token is revoked.
    r_old_ref = await client.post("/api/auth/refresh", json={"refresh_token": old_rt})
    client.cookies.clear()
    assert r_old_ref.status_code == 401

    # Returned new refresh token works.
    r_new_ref = await client.post(
        "/api/auth/refresh",
        json={"refresh_token": cp_body["refresh_token"]},
    )
    client.cookies.clear()
    assert r_new_ref.status_code == 200
    assert _claims(r_new_ref.json()["access_token"])["scope"] == "superadmin"

    # New password works for login; old password fails.
    r_old_pw = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": SA_PASS, "client": "web"},
    )
    assert r_old_pw.status_code == 401
    r_new_pw = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": new_pass, "client": "web"},
    )
    assert r_new_pw.status_code == 200


async def test_otp_request_for_superadmin_sends_nothing(
    client: AsyncClient, seeded_superadmin, db_session, monkeypatch
):
    import core.notification_utils as nu

    sent: list[tuple[str, str]] = []

    async def _fake_send(to_email: str, otp: str) -> bool:
        sent.append((to_email, otp))
        return True

    monkeypatch.setattr(nu, "send_otp_email", _fake_send)

    assert await identity.resolve(db_session, SA_USER) is None
    assert await identity.exists(db_session, SA_USER) is True

    r = await client.post("/api/auth/request_otp", json={"identifier": SA_USER.upper()})
    assert r.status_code == 200
    assert sent == []
    assert (await db_session.execute(select(OTPStore))).scalars().all() == []


# ─── Rate Limit & Legacy Route ───────────────────────────────────────────────

async def test_login_limit_is_the_same_for_all_names(
    client: AsyncClient, seeded_superadmin, gym_a: GymContext
):
    """A different limit would show which name is the superadmin."""
    for name in (SA_USER, gym_a.owner_username, "unknown_name"):
        codes = []
        for i in range(11):
            r = await client.post(
                "/api/auth/login",
                json={
                    "identifier": name.upper() if i % 2 else name,
                    "password": "WrongPassword!",
                    "client": "web",
                },
            )
            codes.append(r.status_code)
        assert codes == [401] * 10 + [429], name


async def test_parallel_refresh_leaves_one_active_token(
    client: AsyncClient, seeded_superadmin, db_session
):
    sa_id = seeded_superadmin.id
    login = await client.post(
        "/api/auth/login",
        json={"identifier": SA_USER, "password": SA_PASS, "client": "web"},
    )
    token = login.json()["refresh_token"]
    client.cookies.clear()

    # Hold the superadmin row, so that both requests read the token before one can use it.
    await db_session.execute(
        select(SuperAdmin.id).where(SuperAdmin.id == sa_id).with_for_update()
    )
    calls = [
        asyncio.create_task(client.post("/api/auth/refresh", json={"refresh_token": token}))
        for _ in range(2)
    ]
    await asyncio.sleep(1)
    assert not any(c.done() for c in calls)
    await db_session.rollback()

    replies = await asyncio.gather(*calls)
    assert [r.status_code for r in replies] == [200, 200]
    active = (
        await db_session.execute(
            select(RefreshToken).where(
                RefreshToken.superAdminId == sa_id, RefreshToken.isRevoked == False
            )
        )
    ).scalars().all()
    assert len(active) == 1


async def test_old_superadmin_login_route_is_gone(
    client: AsyncClient, seeded_superadmin
):
    r = await client.post(
        "/api/superadmin/login",
        json={"username": SA_USER, "password": SA_PASS},
    )
    assert r.status_code in (401, 403, 404, 405)
    assert "access_token" not in r.text


# ─── CLI Upsert & DB Owner Check Constraints ─────────────────────────────────

async def test_upsert_superadmin_script_claims_rejects_gym_and_revokes_tokens(
    client: AsyncClient, gym_a: GymContext, db_session
):
    with pytest.raises(ValueError):
        await _upsert_superadmin(gym_a.owner_username, get_password_hash("AdminPass1!"))

    sa_name = "cli_superadmin"
    action1 = await _upsert_superadmin(sa_name, get_password_hash("CliPass123!"))
    assert action1 == "created"

    r_login = await client.post(
        "/api/auth/login",
        json={"identifier": sa_name, "password": "CliPass123!", "client": "web"},
    )
    assert r_login.status_code == 200
    rt_before = r_login.json()["refresh_token"]
    client.cookies.clear()

    action2 = await _upsert_superadmin(sa_name, get_password_hash("CliPass456!"))
    assert action2 == "updated"

    r_ref = await client.post("/api/auth/refresh", json={"refresh_token": rt_before})
    assert r_ref.status_code == 401


async def test_owner_check_constraints_reject_invalid_rows(
    seeded_superadmin, gym_a: GymContext, db_session
):
    sa = seeded_superadmin
    gym_uuid = UUID(gym_a.id)
    staff_uuid = UUID(gym_a.staff_id)

    # LoginIdentity: neither owner set -> fails check
    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(LoginIdentity(identifier="bad_none", kind="username", gymId=None, superAdminId=None))
            await db_session.flush()

    # LoginIdentity: both owners set -> fails check
    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(LoginIdentity(identifier="bad_both", kind="username", gymId=gym_uuid, superAdminId=sa.id))
            await db_session.flush()

    # LoginIdentity: superAdminId with userId set -> fails check
    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                LoginIdentity(
                    identifier="bad_user",
                    kind="username",
                    gymId=None,
                    userId=staff_uuid,
                    superAdminId=sa.id,
                )
            )
            await db_session.flush()

    # RefreshToken: superAdminId with userId set -> fails check
    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                RefreshToken(
                    gymId=None,
                    userId=staff_uuid,
                    superAdminId=sa.id,
                    tokenHash="a" * 64,
                    tokenFamily=str(uuid4()),
                    expiresAt=datetime.now(timezone.utc) + timedelta(hours=1),
                )
            )
            await db_session.flush()
