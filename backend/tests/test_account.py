"""Tests for self-service account endpoints and updated staff RBAC rules."""

from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from jose import jwt
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext
from models import AuditQueue, Branch, Gym, User
from models.auth import OTPStore


async def _login(client: AsyncClient, identifier: str, password: str):
    resp = await client.post(
        "/api/auth/login",
        json={"identifier": identifier, "password": password},
    )
    client.cookies.clear()
    return resp


@pytest.fixture
def captured_otps(monkeypatch):
    sent: list[tuple[str, str]] = []

    async def _fake_send_otp(to_email: str, otp: str) -> bool:
        sent.append((to_email, otp))
        return True

    import core.notification_utils as nu

    monkeypatch.setattr(nu, "send_otp_email", _fake_send_otp)
    return sent


# ─── Gym Profile (gymName) ──────────────────────────────────────────────────

async def test_patch_profile_updates_gymname_for_primary_owner_only(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    # Non-primary-owner accounts get 403
    for hdrs in (gym_a.staff_headers, gym_a.manager_headers):
        r = await client.patch(
            "/api/auth/account/profile",
            json={"gymName": "Blocked Name"},
            headers=hdrs,
        )
        assert r.status_code == 403

    # Co-owner (User row with role OWNER) also gets 403
    co = await client.post(
        "/api/staff",
        json={"username": f"coowner_{uuid4().hex[:6]}", "password": "CoOwnerPass1", "role": "OWNER"},
        headers=gym_a.owner_headers,
    )
    assert co.status_code == 201
    co_login = (await _login(client, co.json()["username"], "CoOwnerPass1")).json()
    r_co = await client.patch(
        "/api/auth/account/profile",
        json={"gymName": "CoOwner Blocked"},
        headers={"Authorization": f"Bearer {co_login['access_token']}"},
    )
    assert r_co.status_code == 403

    # Invalid lengths get 422
    for bad_name in ("", "   ", "X" * 101):
        r_bad = await client.patch(
            "/api/auth/account/profile",
            json={"gymName": bad_name},
            headers=gym_a.owner_headers,
        )
        assert r_bad.status_code == 422

    # Valid trimmed update succeeds without changing Branch
    r_ok = await client.patch(
        "/api/auth/account/profile",
        json={"gymName": "  New Gym Name  "},
        headers=gym_a.owner_headers,
    )
    assert r_ok.status_code == 200, r_ok.text
    assert r_ok.json()["gymName"] == "New Gym Name"

    gym = (await db_session.execute(select(Gym).where(Gym.id == UUID(gym_a.id)))).scalar_one()
    assert gym.gymname == "New Gym Name"

    branch = (
        await db_session.execute(select(Branch).where(Branch.id == UUID(gym_a.branch_id)))
    ).scalar_one()
    assert branch.name != "New Gym Name"
    assert branch.displayName != "New Gym Name"

    me = await client.get("/api/auth/me", headers=gym_a.owner_headers)
    assert me.status_code == 200
    assert me.json()["gymname"] == "New Gym Name"


# ─── Change Password ────────────────────────────────────────────────────────

@pytest.mark.parametrize("account_kind", ["owner", "staff"])
async def test_change_password_flow_for_owner_and_staff(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, account_kind: str
):
    if account_kind == "owner":
        identifier = gym_a.owner_username
        old_pw = gym_a.owner_password
        headers = gym_a.owner_headers
        expected_role = "OWNER"
        expected_uid = None
    else:
        identifier = gym_a.staff_username
        old_pw = gym_a.staff_password
        headers = gym_a.staff_headers
        expected_role = "STAFF"
        expected_uid = gym_a.staff_id

    # Seed an active refresh token from an earlier login
    old_login = await _login(client, identifier, old_pw)
    assert old_login.status_code == 200
    old_refresh = old_login.json()["refresh_token"]

    # Wrong current password returns 400 (never 401)
    r_wrong = await client.post(
        "/api/auth/account/change-password",
        json={"currentPassword": "WrongPassword1", "newPassword": "NewValidPass1"},
        headers=headers,
    )
    assert r_wrong.status_code == 400
    assert r_wrong.json()["detail"] == "Current password is incorrect."

    # Same password returns 400
    r_same = await client.post(
        "/api/auth/account/change-password",
        json={"currentPassword": old_pw, "newPassword": old_pw},
        headers=headers,
    )
    assert r_same.status_code == 400
    assert r_same.json()["detail"] == "New password must be different."

    # Weak or empty new password returns 422
    for weak in ("", "short1A", "alllowercase1", "NoDigitsHere"):
        r_weak = await client.post(
            "/api/auth/account/change-password",
            json={"currentPassword": old_pw, "newPassword": weak},
            headers=headers,
        )
        assert r_weak.status_code == 422

    # Valid password change rotates tokens and revokes old refresh tokens
    new_pw = f"FreshPass1_{account_kind}"
    r_ok = await client.post(
        "/api/auth/account/change-password",
        json={"currentPassword": old_pw, "newPassword": new_pw, "refresh_token": old_refresh},
        headers=headers,
    )
    assert r_ok.status_code == 200, r_ok.text
    body = r_ok.json()
    assert body["message"]
    assert body["access_token"]
    assert body["refresh_token"]
    assert body["token_type"] == "bearer"
    assert body["csrf_token"]
    assert "access_token" in r_ok.cookies
    assert "refresh_token" in r_ok.cookies
    assert "csrf_token" in r_ok.cookies
    client.cookies.clear()

    claims = jwt.get_unverified_claims(body["access_token"])
    assert claims["sub"] == gym_a.id
    assert claims["gymId"] == gym_a.id
    assert claims["role"] == expected_role
    assert claims.get("userId") == expected_uid

    # Old refresh token fails; new refresh token works
    r_old_rt = await client.post("/api/auth/refresh", json={"refresh_token": old_refresh})
    client.cookies.clear()
    assert r_old_rt.status_code == 401

    r_new_rt = await client.post("/api/auth/refresh", json={"refresh_token": body["refresh_token"]})
    client.cookies.clear()
    assert r_new_rt.status_code == 200

    # Old password fails; new password logs in
    assert (await _login(client, identifier, old_pw)).status_code == 401
    r_new_login = await _login(client, identifier, new_pw)
    assert r_new_login.status_code == 200
    assert r_new_login.json()["role"] == expected_role
    assert r_new_login.json().get("user_id") == expected_uid

    # Audit row never stores raw password
    audit_rows = (await db_session.execute(select(AuditQueue))).scalars().all()
    assert any(row.payload.get("action") == "CHANGE_PASSWORD" for row in audit_rows)
    for row in audit_rows:
        assert new_pw not in str(row.payload)
        assert old_pw not in str(row.payload)


# ─── Change Username ────────────────────────────────────────────────────────

async def test_change_username_flow(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    # Staff gets 403
    r_staff = await client.post(
        "/api/auth/account/change-username",
        json={"currentPassword": gym_a.staff_password, "newUsername": "staff_new_un"},
        headers=gym_a.staff_headers,
    )
    assert r_staff.status_code == 403

    # Wrong password gets 400
    r_wrong = await client.post(
        "/api/auth/account/change-username",
        json={"currentPassword": "WrongPassword1", "newUsername": "valid_new_owner"},
        headers=gym_a.owner_headers,
    )
    assert r_wrong.status_code == 400
    assert r_wrong.json()["detail"] == "Current password is incorrect."

    # Same username gets 400
    r_same = await client.post(
        "/api/auth/account/change-username",
        json={"currentPassword": gym_a.owner_password, "newUsername": gym_a.owner_username.upper()},
        headers=gym_a.owner_headers,
    )
    assert r_same.status_code == 400
    assert r_same.json()["detail"] == "New username must be different."

    # Taken username gets 409
    r_taken = await client.post(
        "/api/auth/account/change-username",
        json={"currentPassword": gym_a.owner_password, "newUsername": gym_b.owner_username},
        headers=gym_a.owner_headers,
    )
    assert r_taken.status_code == 409

    # Valid username change succeeds
    new_un = f"owner_renamed_{uuid4().hex[:6]}"
    r_ok = await client.post(
        "/api/auth/account/change-username",
        json={"currentPassword": gym_a.owner_password, "newUsername": f"  {new_un.upper()}  "},
        headers=gym_a.owner_headers,
    )
    assert r_ok.status_code == 200, r_ok.text
    assert r_ok.json()["username"] == new_un

    # Old username fails login and is free for another gym to claim
    assert (await _login(client, gym_a.owner_username, gym_a.owner_password)).status_code == 401
    r_login_new = await _login(client, new_un, gym_a.owner_password)
    assert r_login_new.status_code == 200
    assert r_login_new.json()["gym_id"] == gym_a.id
    assert r_login_new.json()["role"] == "OWNER"

    r_reuse = await client.post(
        "/api/staff",
        json={"username": gym_a.owner_username, "password": "ValidPassword1", "role": "STAFF"},
        headers=gym_b.owner_headers,
    )
    assert r_reuse.status_code == 201


# ─── Change Email ───────────────────────────────────────────────────────────

async def test_change_email_flow_and_token_isolation(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
    gym_b: GymContext,
    captured_otps,
):
    new_email = f"new_owner_{uuid4().hex[:6]}@example.com"

    # Staff gets 403
    r_staff = await client.post(
        "/api/auth/account/change-email/request",
        json={"currentPassword": gym_a.staff_password, "newEmail": new_email},
        headers=gym_a.staff_headers,
    )
    assert r_staff.status_code == 403

    # Wrong password gets 400
    r_wrong_pw = await client.post(
        "/api/auth/account/change-email/request",
        json={"currentPassword": "WrongPassword1", "newEmail": new_email},
        headers=gym_a.owner_headers,
    )
    assert r_wrong_pw.status_code == 400

    # Same email gets 400
    r_same = await client.post(
        "/api/auth/account/change-email/request",
        json={"currentPassword": gym_a.owner_password, "newEmail": gym_a.owner_email.upper()},
        headers=gym_a.owner_headers,
    )
    assert r_same.status_code == 400

    # Taken email gets 409
    r_taken = await client.post(
        "/api/auth/account/change-email/request",
        json={"currentPassword": gym_a.owner_password, "newEmail": gym_b.owner_email},
        headers=gym_a.owner_headers,
    )
    assert r_taken.status_code == 409

    # Confirm without OTP fails
    r_no_otp = await client.post(
        "/api/auth/account/change-email/confirm",
        json={"otp": "", "otp_token": "missing"},
        headers=gym_a.owner_headers,
    )
    assert r_no_otp.status_code == 422

    # Request OTP to new email
    captured_otps.clear()
    r_req = await client.post(
        "/api/auth/account/change-email/request",
        json={"currentPassword": gym_a.owner_password, "newEmail": f"  {new_email.upper()}  "},
        headers=gym_a.owner_headers,
    )
    assert r_req.status_code == 200, r_req.text
    otp_token = r_req.json()["otp_token"]
    assert otp_token
    assert len(captured_otps) == 1
    assert captured_otps[0][0] == new_email
    otp_code = captured_otps[0][1]

    # Token cannot be used in /api/auth/verify_otp
    r_verify_other = await client.post(
        "/api/auth/verify_otp",
        json={"email": new_email, "otp": otp_code, "otp_token": otp_token},
    )
    assert r_verify_other.status_code == 400

    # Token with scope as prefix also gets 400 on /api/auth/verify_otp
    r_verify_prefixed = await client.post(
        "/api/auth/verify_otp",
        json={
            "email": new_email,
            "otp": otp_code,
            "otp_token": f"email_change:{gym_a.id}:{otp_token}",
        },
    )
    assert r_verify_prefixed.status_code == 400

    # Token of gym_a fails when confirmed by gym_b
    r_cross_gym = await client.post(
        "/api/auth/account/change-email/confirm",
        json={"otp": otp_code, "otp_token": otp_token},
        headers=gym_b.owner_headers,
    )
    assert r_cross_gym.status_code == 400

    # Wrong OTP returns 400; 3 wrong OTPs lock out even the right OTP
    bad_otp = "000000" if otp_code != "000000" else "111111"
    r_bad_otp = await client.post(
        "/api/auth/account/change-email/confirm",
        json={"otp": bad_otp, "otp_token": otp_token},
        headers=gym_a.owner_headers,
    )
    assert r_bad_otp.status_code == 400

    # Confirm with right OTP succeeds and leaves Branch.email unchanged
    r_conf = await client.post(
        "/api/auth/account/change-email/confirm",
        json={"otp": otp_code, "otp_token": otp_token},
        headers=gym_a.owner_headers,
    )
    assert r_conf.status_code == 200, r_conf.text
    assert r_conf.json()["email"] == new_email

    gym = (await db_session.execute(select(Gym).where(Gym.id == UUID(gym_a.id)))).scalar_one()
    assert gym.email == new_email
    branch = (
        await db_session.execute(select(Branch).where(Branch.id == UUID(gym_a.branch_id)))
    ).scalar_one()
    assert branch.email == gym_a.owner_email

    # Old email fails login; new email logs in
    assert (await _login(client, gym_a.owner_email, gym_a.owner_password)).status_code == 401
    r_new_login = await _login(client, new_email, gym_a.owner_password)
    assert r_new_login.status_code == 200
    assert r_new_login.json()["gym_id"] == gym_a.id

    # 3 wrong OTPs lock out a new email-change token
    second_email = f"second_owner_{uuid4().hex[:6]}@example.com"
    captured_otps.clear()
    r_req2 = await client.post(
        "/api/auth/account/change-email/request",
        json={"currentPassword": gym_a.owner_password, "newEmail": second_email},
        headers=gym_a.owner_headers,
    )
    assert r_req2.status_code == 200
    tok2 = r_req2.json()["otp_token"]
    otp2 = captured_otps[0][1]
    bad2 = "000000" if otp2 != "000000" else "111111"
    for _ in range(3):
        r_fail = await client.post(
            "/api/auth/account/change-email/confirm",
            json={"otp": bad2, "otp_token": tok2},
            headers=gym_a.owner_headers,
        )
        assert r_fail.status_code == 400
    r_lock = await client.post(
        "/api/auth/account/change-email/confirm",
        json={"otp": otp2, "otp_token": tok2},
        headers=gym_a.owner_headers,
    )
    assert r_lock.status_code == 400


async def test_change_email_request_returns_503_when_delivery_returns_false(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
    monkeypatch,
):
    import core.notification_utils as nu

    new_email = f"fail_deliver_{uuid4().hex[:6]}@example.com"

    async def _fail_send_otp(to_email: str, otp: str) -> bool:
        return False

    monkeypatch.setattr(nu, "send_otp_email", _fail_send_otp)

    r_fail = await client.post(
        "/api/auth/account/change-email/request",
        json={"currentPassword": gym_a.owner_password, "newEmail": new_email},
        headers=gym_a.owner_headers,
    )
    assert r_fail.status_code == 503
    assert (
        r_fail.json()["detail"]
        == "The email could not be sent. Your email was not changed. Please try again later."
    )

    otp_rows = (
        await db_session.execute(select(OTPStore).where(OTPStore.email == new_email))
    ).scalars().all()
    assert otp_rows == []

    gym = (await db_session.execute(select(Gym).where(Gym.id == UUID(gym_a.id)))).scalar_one()
    assert gym.email == gym_a.owner_email

    # Retry at once with a working sender to confirm the 60s throttle did not stick.
    sent: list[tuple[str, str]] = []

    async def _ok_send_otp(to_email: str, otp: str) -> bool:
        sent.append((to_email, otp))
        return True

    monkeypatch.setattr(nu, "send_otp_email", _ok_send_otp)

    r_ok = await client.post(
        "/api/auth/account/change-email/request",
        json={"currentPassword": gym_a.owner_password, "newEmail": new_email},
        headers=gym_a.owner_headers,
    )
    assert r_ok.status_code == 200, r_ok.text
    assert len(sent) == 1
    assert sent[0][0] == new_email


async def test_change_email_request_returns_503_when_delivery_raises(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
    monkeypatch,
):
    import core.notification_utils as nu

    new_email = f"raise_deliver_{uuid4().hex[:6]}@example.com"

    async def _raise_send_otp(to_email: str, otp: str) -> bool:
        raise RuntimeError("SMTP error")

    monkeypatch.setattr(nu, "send_otp_email", _raise_send_otp)

    r_fail = await client.post(
        "/api/auth/account/change-email/request",
        json={"currentPassword": gym_a.owner_password, "newEmail": new_email},
        headers=gym_a.owner_headers,
    )
    assert r_fail.status_code == 503
    assert (
        r_fail.json()["detail"]
        == "The email could not be sent. Your email was not changed. Please try again later."
    )

    otp_rows = (
        await db_session.execute(select(OTPStore).where(OTPStore.email == new_email))
    ).scalars().all()
    assert otp_rows == []


async def test_request_signup_otp_returns_200_when_delivery_returns_false(
    client: AsyncClient,
    monkeypatch,
):
    import core.notification_utils as nu

    async def _fail_send_otp(to_email: str, otp: str) -> bool:
        return False

    monkeypatch.setattr(nu, "send_otp_email", _fail_send_otp)

    email = f"signup_fail_{uuid4().hex[:6]}@example.com"
    r = await client.post(
        "/api/auth/request_signup_otp",
        json={"identifier": email},
    )
    assert r.status_code == 200, r.text
    assert r.json()["otp_token"]


async def test_signup_with_wrong_otp_token_returns_400_and_creates_no_gym(
    client: AsyncClient,
    db_session: AsyncSession,
):
    email = f"signup_bad_tok_{uuid4().hex[:6]}@example.com"
    r = await client.post(
        "/api/auth/signup",
        json={
            "username": f"newgym_{uuid4().hex[:6]}",
            "password": "ValidPass1",
            "GYMNAME": "Test Signup Gym",
            "EMAILID": email,
            "otp": "123456",
            "otp_token": "wrong-otp-token",
        },
    )
    assert r.status_code == 400

    gym_row = (
        await db_session.execute(select(Gym).where(Gym.email == email))
    ).scalar_one_or_none()
    assert gym_row is None


# ─── Password Guess Rate Limit (429 after 5 wrong guesses) ──────────────────

async def test_wrong_password_rate_limit_429_after_5_attempts(
    client: AsyncClient, gym_a: GymContext
):
    # 5 wrong attempts return 400; 6th returns 429 even with the right password
    for i in range(5):
        r = await client.post(
            "/api/auth/account/change-password",
            json={"currentPassword": f"WrongPass{i}", "newPassword": "NewValidPass1"},
            headers=gym_a.owner_headers,
        )
        assert r.status_code == 400

    r_locked = await client.post(
        "/api/auth/account/change-password",
        json={"currentPassword": gym_a.owner_password, "newPassword": "NewValidPass1"},
        headers=gym_a.owner_headers,
    )
    assert r_locked.status_code == 429

    # Staff account uses its own counter; correct password clears prior failures
    for i in range(3):
        r_w = await client.post(
            "/api/auth/account/change-password",
            json={"currentPassword": f"BadStaff{i}", "newPassword": "StaffNewPass1"},
            headers=gym_a.staff_headers,
        )
        assert r_w.status_code == 400

    r_staff = await client.post(
        "/api/auth/account/change-password",
        json={"currentPassword": gym_a.staff_password, "newPassword": "StaffNewPass1"},
        headers=gym_a.staff_headers,
    )
    assert r_staff.status_code == 200
    client.cookies.clear()  # Use the Bearer header only; a session cookie needs a CSRF header.

    # After reset, 5 more wrong attempts are allowed before 429
    for i in range(5):
        r_w2 = await client.post(
            "/api/auth/account/change-password",
            json={"currentPassword": f"BadStaffAfter{i}", "newPassword": "StaffNewPass2"},
            headers=gym_a.staff_headers,
        )
        assert r_w2.status_code == 400
    r_staff_429 = await client.post(
        "/api/auth/account/change-password",
        json={"currentPassword": "StaffNewPass1", "newPassword": "StaffNewPass2"},
        headers=gym_a.staff_headers,
    )
    assert r_staff_429.status_code == 429


# ─── Staff List & RBAC Rules ────────────────────────────────────────────────

async def test_staff_list_include_owner_and_staff_forbidden(
    client: AsyncClient, gym_a: GymContext
):
    # STAFF gets 403 on GET /api/staff
    assert (await client.get("/api/staff", headers=gym_a.staff_headers)).status_code == 403
    assert (
        await client.get("/api/staff?includeOwner=true", headers=gym_a.staff_headers)
    ).status_code == 403

    # Default list excludes primary owner
    r_default = await client.get("/api/staff", headers=gym_a.owner_headers)
    assert r_default.status_code == 200
    default_ids = [item["id"] for item in r_default.json()]
    assert gym_a.id not in default_ids
    assert all(item["isPrimaryOwner"] is False for item in r_default.json())

    # includeOwner=true puts primary owner first
    r_with_owner = await client.get("/api/staff?includeOwner=true", headers=gym_a.owner_headers)
    assert r_with_owner.status_code == 200, r_with_owner.text
    items = r_with_owner.json()
    assert len(items) == len(default_ids) + 1
    first = items[0]
    assert first["id"] == gym_a.id
    assert first["gymId"] == gym_a.id
    assert first["username"] == gym_a.owner_username
    assert first["email"] == gym_a.owner_email
    assert first["role"] == "OWNER"
    assert first["fullName"] is None
    assert first["permissions"] == []
    assert first["branchIds"] == []
    assert first["isActive"] is True
    assert first["createdAt"]
    assert first["isPrimaryOwner"] is True

    # Calling without includeOwner afterwards still omits owner (cache not mutated)
    r_after = await client.get("/api/staff", headers=gym_a.manager_headers)
    assert r_after.status_code == 200
    assert [item["id"] for item in r_after.json()] == default_ids

    # Archived list never includes owner even when includeOwner=true
    r_arch = await client.get(
        "/api/staff?archived=true&includeOwner=true", headers=gym_a.owner_headers
    )
    assert r_arch.status_code == 200
    assert all(item["id"] != gym_a.id for item in r_arch.json())


async def test_manager_staff_permissions_and_self_checks(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    # Manager creates STAFF -> 201 and audit records manager username
    new_staff_un = f"mgr_staff_{uuid4().hex[:6]}"
    r_create_staff = await client.post(
        "/api/staff",
        json={"username": new_staff_un, "password": "StaffPass1x", "role": "STAFF"},
        headers=gym_a.manager_headers,
    )
    assert r_create_staff.status_code == 201, r_create_staff.text
    created_staff_id = r_create_staff.json()["id"]

    audit_rows = (await db_session.execute(select(AuditQueue))).scalars().all()
    assert any(
        row.payload.get("action") == "CREATE"
        and row.payload.get("userName") == gym_a.manager_username
        for row in audit_rows
    )

    # Manager creates MANAGER -> 403
    r_create_mgr = await client.post(
        "/api/staff",
        json={"username": f"mgr_fail_{uuid4().hex[:6]}", "password": "StaffPass1x", "role": "MANAGER"},
        headers=gym_a.manager_headers,
    )
    assert r_create_mgr.status_code == 403

    # Self archive returns 400
    r_self_arch = await client.delete(
        f"/api/staff/{gym_a.manager_id}",
        headers=gym_a.manager_headers,
    )
    assert r_self_arch.status_code == 400
    assert r_self_arch.json()["detail"] == "Cannot archive yourself"

    # Manager archives peer MANAGER -> 403
    peer_mgr = await client.post(
        "/api/staff",
        json={"username": f"peer_mgr_{uuid4().hex[:6]}", "password": "StaffPass1x", "role": "MANAGER"},
        headers=gym_a.owner_headers,
    )
    assert peer_mgr.status_code == 201
    r_arch_mgr = await client.delete(
        f"/api/staff/{peer_mgr.json()['id']}",
        headers=gym_a.manager_headers,
    )
    assert r_arch_mgr.status_code == 403

    # Manager archives STAFF -> 204
    r_arch_staff = await client.delete(
        f"/api/staff/{created_staff_id}",
        headers=gym_a.manager_headers,
    )
    assert r_arch_staff.status_code == 204

    # Manager permanent delete of archived STAFF -> 403
    r_perm_del = await client.delete(
        f"/api/staff/{created_staff_id}",
        headers=gym_a.manager_headers,
    )
    assert r_perm_del.status_code == 403

    # Manager restores archived STAFF -> 200
    r_restore = await client.post(
        f"/api/staff/{created_staff_id}/restore",
        headers=gym_a.manager_headers,
    )
    assert r_restore.status_code == 200

    # Nobody can change their own role -> 400
    r_own_role = await client.put(
        f"/api/staff/{gym_a.manager_id}",
        json={"role": "STAFF"},
        headers=gym_a.manager_headers,
    )
    assert r_own_role.status_code == 400
    assert r_own_role.json()["detail"] == "Cannot change your own role"

    # Updating staff password revokes all refresh tokens of that user
    staff_login = await _login(client, gym_a.staff_username, gym_a.staff_password)
    assert staff_login.status_code == 200
    staff_rt = staff_login.json()["refresh_token"]

    r_pw_upd = await client.put(
        f"/api/staff/{gym_a.staff_id}",
        json={"password": "AdminResetPass1"},
        headers=gym_a.owner_headers,
    )
    assert r_pw_upd.status_code == 200
    r_rt_after = await client.post("/api/auth/refresh", json={"refresh_token": staff_rt})
    client.cookies.clear()
    assert r_rt_after.status_code == 401

    # Co-owner cannot include own account in bulk-delete
    co = await client.post(
        "/api/staff",
        json={"username": f"co_bulk_{uuid4().hex[:6]}", "password": "CoOwnerPass1", "role": "OWNER"},
        headers=gym_a.owner_headers,
    )
    assert co.status_code == 201
    co_id = co.json()["id"]
    co_tok = (await _login(client, co.json()["username"], "CoOwnerPass1")).json()["access_token"]
    r_bulk_self = await client.post(
        "/api/staff/bulk-delete",
        json={"ids": [co_id]},
        headers={"Authorization": f"Bearer {co_tok}"},
    )
    assert r_bulk_self.status_code == 400


async def test_manager_cannot_delete_owner_or_peer_manager_document(
    client: AsyncClient, gym_a: GymContext
):
    co = await client.post(
        "/api/staff",
        json={"username": f"co_doc_{uuid4().hex[:6]}", "password": "CoOwnerPass1", "role": "OWNER"},
        headers=gym_a.owner_headers,
    )
    assert co.status_code == 201

    peer_mgr = await client.post(
        "/api/staff",
        json={"username": f"mgr_doc_{uuid4().hex[:6]}", "password": "ManagerPass1", "role": "MANAGER"},
        headers=gym_a.owner_headers,
    )
    assert peer_mgr.status_code == 201

    r_co = await client.delete(
        f"/api/staff/{co.json()['id']}/document",
        headers=gym_a.manager_headers,
    )
    assert r_co.status_code == 403

    r_mgr = await client.delete(
        f"/api/staff/{peer_mgr.json()['id']}/document",
        headers=gym_a.manager_headers,
    )
    assert r_mgr.status_code == 403
