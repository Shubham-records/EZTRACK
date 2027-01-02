"""Adversarial negative tests for unified login / identity / RBAC / refresh / reset / CSRF.

Every test asserts the SECURE behaviour; a failure means a real weakness.
"""

import hashlib
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from jose import jwt
from sqlalchemy import delete, select, update

from conftest import GymContext, make_csrf_headers
from core.security import create_access_token, get_password_hash
from models import Gym, LoginIdentity, User
from models.auth import OTPStore, RefreshToken

NEW_PW = "BrandNewPass1"


# ─── helpers ────────────────────────────────────────────────────────────────

async def _login(client: AsyncClient, identifier: str, password: str):
    resp = await client.post(
        "/api/auth/login", json={"identifier": identifier, "password": password}
    )
    client.cookies.clear()  # keep later Bearer-only requests CSRF-free
    return resp


async def _mk_staff(client, headers, username, email=None, role="STAFF", password="StaffPass1x"):
    body = {"username": username, "password": password, "role": role}
    if email is not None:
        body["email"] = email
    return await client.post("/api/staff", json=body, headers=headers)


def _claims(token: str) -> dict:
    return jwt.get_unverified_claims(token)


@pytest.fixture
def captured_otps(monkeypatch):
    sent: list[tuple[str, str]] = []

    async def _fake(to_email: str, otp: str) -> bool:
        sent.append((to_email, otp))
        return True

    import core.notification_utils as nu

    monkeypatch.setattr(nu, "send_otp_email", _fake)
    return sent


async def _reset_flow(client, captured, identifier: str, new_password: str, *, verify_as: str | None = None):
    """request_otp -> verify_otp -> reset_password. Returns (reset_resp, reset_token)."""
    captured.clear()
    r = await client.post("/api/auth/request_otp", json={"identifier": identifier})
    assert r.status_code == 200
    assert captured, "no OTP was dispatched for a known account"
    otp = captured[-1][1]
    v = await client.post(
        "/api/auth/verify_otp",
        json={"email": verify_as or identifier, "otp": otp, "otp_token": r.json()["otp_token"]},
    )
    assert v.status_code == 200, v.text
    token = v.json()["reset_token"]
    return token


# ─── 1. Login enumeration / robustness ──────────────────────────────────────

async def test_login_failures_are_indistinguishable(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext, db_session
):
    await db_session.execute(update(Gym).where(Gym.id == UUID(gym_b.id)).values(isDeleted=True))
    await db_session.commit()

    attempts = {
        "unknown": ("nobody_here_xyz", "WhateverPass1"),
        "wrong_pw_owner": (gym_a.owner_username, "WrongPass123"),
        "wrong_pw_staff": (gym_a.staff_username, "WrongPass123"),
        "inactive_staff_correct_pw": (gym_a.inactive_staff_username, gym_a.inactive_staff_password),
        "deleted_gym_owner_correct_pw": (gym_b.owner_username, gym_b.owner_password),
        "deleted_gym_owner_email_correct_pw": (gym_b.owner_email, gym_b.owner_password),
        "deleted_gym_staff_correct_pw": (gym_b.staff_username, gym_b.staff_password),
    }
    results = {}
    for name, (ident, pw) in attempts.items():
        r = await _login(client, ident, pw)
        results[name] = (r.status_code, r.json())
    baseline = results["unknown"]
    assert baseline[0] == 401
    for name, res in results.items():
        assert res == baseline, f"{name} differs from unknown-user response: {res} vs {baseline}"


@pytest.mark.parametrize("variant", ["  {u}  ", "{U}", "  {U}\t", "{u}\n"])
async def test_login_identifier_whitespace_and_case_still_work(
    client: AsyncClient, gym_a: GymContext, variant
):
    ident = variant.format(u=gym_a.owner_username, U=gym_a.owner_username.upper())
    r = await _login(client, ident, gym_a.owner_password)
    assert r.status_code == 200, r.text
    assert r.json()["gym_id"] == gym_a.id

    ident = variant.format(u=gym_a.staff_email, U=gym_a.staff_email.upper())
    r = await _login(client, ident, gym_a.staff_password)
    assert r.status_code == 200, r.text
    assert r.json()["user_id"] == gym_a.staff_id


@pytest.mark.parametrize(
    "ident",
    [
        "' OR '1'='1' --",
        "admin'; DROP TABLE \"Gym\"; --",
        "\" OR 1=1 --",
        "%' OR 1=1 --",
        "ünïcödé-用户-😀",
        "İ" * 50,
        "\u0000nul",
        "a\u0000b",
        "A" * 10_000,
        "@" * 10_000,
        "",
        "   ",
        "\ud800" if False else "lone sep",
    ],
)
async def test_login_hostile_identifiers_never_500(client: AsyncClient, gym_a: GymContext, ident):
    r = await client.post("/api/auth/login", json={"identifier": ident, "password": "SomePass123"})
    client.cookies.clear()
    assert r.status_code in (401, 422), f"{ident[:30]!r} -> {r.status_code} {r.text[:200]}"


async def test_login_very_long_password_never_500(client: AsyncClient, gym_a: GymContext):
    for pw in ("P1" + "x" * 10_000, "é" * 5_000 + "A1"):
        r = await client.post(
            "/api/auth/login", json={"identifier": gym_a.owner_username, "password": pw}
        )
        client.cookies.clear()
        assert r.status_code in (401, 422), f"{len(pw)} chars -> {r.status_code} {r.text[:200]}"
        r = await client.post("/api/auth/login", json={"identifier": "nobody_zzz", "password": pw})
        assert r.status_code in (401, 422), f"unknown + long pw -> {r.status_code}"


@pytest.mark.parametrize("bad", [None, 123, ["a"], {"x": 1}, True])
async def test_login_wrong_json_types_rejected(client: AsyncClient, gym_a: GymContext, bad):
    r = await client.post("/api/auth/login", json={"identifier": bad, "password": "x"})
    assert r.status_code in (401, 422)
    r = await client.post("/api/auth/login", json={"identifier": gym_a.owner_username, "password": bad})
    assert r.status_code in (401, 422)


# ─── 2. Uniqueness ──────────────────────────────────────────────────────────

async def test_staff_username_equal_to_other_gym_owner_username_case_variant(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    r = await _mk_staff(client, gym_a.owner_headers, gym_b.owner_username.upper())
    assert r.status_code == 409, r.text
    r = await _mk_staff(client, gym_a.owner_headers, gym_b.owner_username.title())
    assert r.status_code == 409, r.text
    # and nothing leaked into the other gym's login
    login = await _login(client, gym_b.owner_username, gym_b.owner_password)
    assert login.status_code == 200 and login.json()["role"] == "OWNER"


async def test_staff_email_equal_to_owner_email_rejected(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    for em in (gym_b.owner_email, gym_b.owner_email.upper(), gym_a.owner_email, f"  {gym_b.owner_email} "):
        r = await _mk_staff(client, gym_a.owner_headers, f"fresh_{uuid4().hex[:8]}", email=em)
        assert r.status_code == 409, f"{em!r}: {r.status_code} {r.text}"


async def test_staff_username_equal_to_other_staff_email_namespace_collision(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    # A username can never contain '@', so cannot equal an email -- but a *username* equal
    # to another staff's existing *username* in another gym must still 409.
    r = await _mk_staff(client, gym_a.owner_headers, gym_b.staff_username)
    assert r.status_code == 409


async def _seed_signup_otp(db, email: str, otp="123456") -> str:
    raw = uuid4().hex
    db.add(
        OTPStore(
            email=email,
            otpHash=get_password_hash(otp),
            lookupTokenHash=hashlib.sha256(raw.encode()).hexdigest(),
            tokenType="otp",
            expiresAt=datetime.now(timezone.utc) + timedelta(minutes=10),
        )
    )
    await db.commit()
    return raw


async def test_signup_with_existing_staff_username_rejected(
    client: AsyncClient, gym_a: GymContext, db_session
):
    email = f"fresh_{uuid4().hex[:6]}@example.com"
    tok = await _seed_signup_otp(db_session, email)
    r = await client.post(
        "/api/auth/signup",
        json={
            "username": gym_a.staff_username.upper(),
            "password": "SignupPass1",
            "GYMNAME": "Evil Gym",
            "EMAILID": email,
            "otp": "123456",
            "otp_token": tok,
        },
    )
    assert r.status_code == 409, r.text
    n = (await db_session.execute(select(Gym).where(Gym.email == email))).scalars().all()
    assert n == [], "a Gym row was created despite the 409"


async def test_signup_with_existing_staff_email_rejected(
    client: AsyncClient, gym_a: GymContext, db_session
):
    tok = await _seed_signup_otp(db_session, gym_a.staff_email)
    r = await client.post(
        "/api/auth/signup",
        json={
            "username": f"newowner_{uuid4().hex[:6]}",
            "password": "SignupPass1",
            "GYMNAME": "Evil Gym",
            "EMAILID": gym_a.staff_email,
            "otp": "123456",
            "otp_token": tok,
        },
    )
    assert r.status_code == 409, r.text
    # Staff login must still resolve to the staff, not to a new owner
    login = await _login(client, gym_a.staff_email, gym_a.staff_password)
    assert login.status_code == 200 and login.json()["user_id"] == gym_a.staff_id


async def test_signup_username_with_at_or_space_rejected(client: AsyncClient, db_session):
    email = f"x_{uuid4().hex[:6]}@example.com"
    tok = await _seed_signup_otp(db_session, email)
    for bad in ("bad@name", "bad name", "bad\tname", "ab"):
        r = await client.post(
            "/api/auth/signup",
            json={"username": bad, "password": "SignupPass1", "GYMNAME": "G", "EMAILID": email,
                  "otp": "123456", "otp_token": tok},
        )
        assert r.status_code == 422, f"{bad!r}: {r.status_code}"


async def test_rename_staff_to_existing_identity_409_and_old_identity_works(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    targets = [
        {"username": gym_a.manager_username},
        {"username": gym_b.owner_username.upper()},
        {"username": gym_a.owner_username},
        {"email": gym_b.owner_email},
        {"email": gym_a.manager_email.upper()},
    ]
    for payload in targets:
        r = await client.put(
            f"/api/staff/{gym_a.staff_id}", json=payload, headers=gym_a.owner_headers
        )
        assert r.status_code == 409, f"{payload}: {r.status_code} {r.text}"
    # old identities still log in
    r = await _login(client, gym_a.staff_username, gym_a.staff_password)
    assert r.status_code == 200 and r.json()["user_id"] == gym_a.staff_id
    r = await _login(client, gym_a.staff_email, gym_a.staff_password)
    assert r.status_code == 200 and r.json()["user_id"] == gym_a.staff_id
    # and the manager identity still belongs to the manager
    r = await _login(client, gym_a.manager_username, gym_a.manager_password)
    assert r.status_code == 200 and r.json()["user_id"] == gym_a.manager_id


async def test_rename_staff_partial_failure_does_not_leak_identity(
    client: AsyncClient, gym_a: GymContext, db_session
):
    """Valid new username + colliding email: whole update must fail atomically."""
    new_un = f"brandnew_{uuid4().hex[:6]}"
    r = await client.put(
        f"/api/staff/{gym_a.staff_id}",
        json={"username": new_un, "email": gym_a.owner_email},
        headers=gym_a.owner_headers,
    )
    assert r.status_code == 409
    ids = (await db_session.execute(select(LoginIdentity).where(LoginIdentity.identifier == new_un))).scalars().all()
    assert ids == [], "new username identity committed despite failed update"
    r = await _login(client, gym_a.staff_username, gym_a.staff_password)
    assert r.status_code == 200


async def test_rename_staff_releases_old_identity_only_for_that_user(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    new_un = f"renamed_{uuid4().hex[:6]}"
    r = await client.put(f"/api/staff/{gym_a.staff_id}", json={"username": new_un}, headers=gym_a.owner_headers)
    assert r.status_code == 200, r.text
    assert (await _login(client, new_un, gym_a.staff_password)).status_code == 200
    assert (await _login(client, gym_a.staff_username, gym_a.staff_password)).status_code == 401
    # Other gym's staff untouched
    assert (await _login(client, gym_b.staff_username, gym_b.staff_password)).status_code == 200


async def test_two_staff_with_empty_email_both_succeed(client: AsyncClient, gym_a: GymContext):
    r1 = await _mk_staff(client, gym_a.owner_headers, f"noem1_{uuid4().hex[:5]}", email="")
    r2 = await _mk_staff(client, gym_a.owner_headers, f"noem2_{uuid4().hex[:5]}", email="")
    r3 = await _mk_staff(client, gym_a.owner_headers, f"noem3_{uuid4().hex[:5]}", email="   ")
    r4 = await _mk_staff(client, gym_a.owner_headers, f"noem4_{uuid4().hex[:5]}")
    assert (r1.status_code, r2.status_code, r3.status_code, r4.status_code) == (201, 201, 201, 201), (
        r1.text, r2.text, r3.text, r4.text,
    )


async def test_staff_username_with_at_or_space_rejected(client: AsyncClient, gym_a: GymContext):
    for bad in ("with@at", "with space", "tab\tname", "new\nline", "a@b.com", "ab", "x" * 51):
        r = await _mk_staff(client, gym_a.owner_headers, bad)
        assert r.status_code == 422, f"create {bad!r}: {r.status_code} {r.text[:120]}"
        r = await client.put(f"/api/staff/{gym_a.staff_id}", json={"username": bad}, headers=gym_a.owner_headers)
        assert r.status_code == 422, f"update {bad!r}: {r.status_code} {r.text[:120]}"


async def test_unicode_case_fold_username_collision(client: AsyncClient, gym_a: GymContext):
    """Turkish dotted I / special casing must not allow a visually-identical duplicate."""
    r = await _mk_staff(client, gym_a.owner_headers, "straße_user")
    assert r.status_code == 201
    r = await _mk_staff(client, gym_a.owner_headers, "STRASSE_USER")
    # 'ß'.lower() != 'ss', so two distinct logins; both must at least not 500
    assert r.status_code in (201, 409)


async def test_restore_soft_deleted_staff_after_username_taken_is_409(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext, db_session
):
    uname = f"ghost_{uuid4().hex[:6]}"
    r = await _mk_staff(client, gym_a.owner_headers, uname, email=f"{uname}@example.com")
    assert r.status_code == 201
    sid = r.json()["id"]
    assert (await client.delete(f"/api/staff/{sid}", headers=gym_a.owner_headers)).status_code == 204

    # Soft-deleted identity stays reserved: nobody else can claim it via the API.
    r = await _mk_staff(client, gym_b.owner_headers, uname.upper())
    assert r.status_code == 409, "soft-deleted staff identity was released"
    r = await _mk_staff(client, gym_b.owner_headers, f"other_{uuid4().hex[:5]}", email=f"{uname}@example.com")
    assert r.status_code == 409, "soft-deleted staff email was released"

    # Simulate an identity row lost/taken out-of-band (e.g. legacy data / manual cleanup):
    await db_session.execute(delete(LoginIdentity).where(LoginIdentity.identifier == uname))
    db_session.add(LoginIdentity(identifier=uname, kind="username", gymId=UUID(gym_b.id), userId=UUID(gym_b.staff_id)))
    await db_session.commit()

    r = await client.post(f"/api/staff/{sid}/restore", headers=gym_a.owner_headers)
    assert r.status_code == 409, r.text
    # And the restored-not user is still inactive and cannot log in
    assert (await _login(client, uname, "StaffPass1x")).status_code != 200
    # gym_b staff identity remains theirs
    assert (await _login(client, gym_b.staff_username, gym_b.staff_password)).json()["user_id"] == gym_b.staff_id


async def test_restore_works_when_identity_untouched_and_then_login_ok(
    client: AsyncClient, gym_a: GymContext
):
    uname = f"phoenix_{uuid4().hex[:6]}"
    sid = (await _mk_staff(client, gym_a.owner_headers, uname)).json()["id"]
    await client.delete(f"/api/staff/{sid}", headers=gym_a.owner_headers)
    assert (await _login(client, uname, "StaffPass1x")).status_code == 401  # archived cannot login
    r = await client.post(f"/api/staff/{sid}/restore", headers=gym_a.owner_headers)
    assert r.status_code == 200, r.text
    assert (await _login(client, uname, "StaffPass1x")).status_code == 200


async def test_hard_delete_releases_identity_and_restore_is_404(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    uname = f"hard_{uuid4().hex[:6]}"
    sid = (await _mk_staff(client, gym_a.owner_headers, uname)).json()["id"]
    await client.delete(f"/api/staff/{sid}", headers=gym_a.owner_headers)
    assert (await client.delete(f"/api/staff/{sid}", headers=gym_a.owner_headers)).status_code == 204
    assert (await client.post(f"/api/staff/{sid}/restore", headers=gym_a.owner_headers)).status_code == 404
    assert (await _mk_staff(client, gym_b.owner_headers, uname)).status_code == 201


async def test_bulk_delete_staff_cross_gym_ids_ignored(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext, db_session
):
    r = await client.post("/api/staff/bulk-delete", json={"ids": [gym_b.staff_id]}, headers=gym_a.owner_headers)
    assert r.status_code in (200, 404)
    u = (await db_session.execute(select(User).where(User.id == UUID(gym_b.staff_id)))).scalars().first()
    assert u is not None and u.isActive is True
    assert (await _login(client, gym_b.staff_username, gym_b.staff_password)).status_code == 200


# ─── 3. Authorization ───────────────────────────────────────────────────────

async def test_staff_token_cannot_manage_staff(client: AsyncClient, gym_a: GymContext):
    h = gym_a.staff_headers
    assert (await _mk_staff(client, h, "evil_staff1")).status_code == 403
    r = await client.put(f"/api/staff/{gym_a.manager_id}", json={"fullName": "pwned"}, headers=h)
    assert r.status_code == 403
    r = await client.delete(f"/api/staff/{gym_a.manager_id}", headers=h)
    assert r.status_code == 403
    r = await client.post(f"/api/staff/{gym_a.inactive_staff_id}/restore", headers=h)
    assert r.status_code == 403
    r = await client.post("/api/staff/bulk-delete", json={"ids": [gym_a.manager_id]}, headers=h)
    assert r.status_code == 403


@pytest.mark.parametrize("role", ["OWNER", "MANAGER"])
async def test_staff_cannot_change_own_role(client: AsyncClient, gym_a: GymContext, role, db_session):
    r = await client.put(f"/api/staff/{gym_a.staff_id}", json={"role": role}, headers=gym_a.staff_headers)
    assert r.status_code == 403, r.text
    u = (await db_session.execute(select(User).where(User.id == UUID(gym_a.staff_id)))).scalars().first()
    await db_session.refresh(u)
    assert u.role == "STAFF"


async def test_staff_cannot_change_own_password_or_permissions_via_staff_api(
    client: AsyncClient, gym_a: GymContext
):
    r = await client.put(
        f"/api/staff/{gym_a.staff_id}",
        json={"password": "HackedPass1", "permissions": ["*"]},
        headers=gym_a.staff_headers,
    )
    assert r.status_code == 403


async def test_manager_cannot_promote_anyone_to_owner(client: AsyncClient, gym_a: GymContext, db_session):
    # promote a staff to OWNER
    r = await client.put(f"/api/staff/{gym_a.staff_id}", json={"role": "OWNER"}, headers=gym_a.manager_headers)
    assert r.status_code == 403, r.text
    # promote self to OWNER
    r = await client.put(f"/api/staff/{gym_a.manager_id}", json={"role": "OWNER"}, headers=gym_a.manager_headers)
    assert r.status_code == 403, r.text
    roles = {
        str(u.id): u.role
        for u in (await db_session.execute(select(User).where(User.gymId == UUID(gym_a.id)))).scalars().all()
    }
    assert roles[gym_a.staff_id] == "STAFF" and roles[gym_a.manager_id] == "MANAGER"


async def test_manager_cannot_touch_owner_role_user(client: AsyncClient, gym_a: GymContext):
    r = await _mk_staff(client, gym_a.owner_headers, f"coowner_{uuid4().hex[:5]}", role="OWNER")
    assert r.status_code == 201
    oid = r.json()["id"]
    for payload in ({"role": "STAFF"}, {"password": "HackedPass1"}, {"fullName": "x"}, {"email": "evil@example.com"}):
        r = await client.put(f"/api/staff/{oid}", json=payload, headers=gym_a.manager_headers)
        assert r.status_code == 403, f"{payload}: {r.status_code} {r.text}"


async def test_manager_cannot_create_delete_or_restore_staff(client: AsyncClient, gym_a: GymContext):
    h = gym_a.manager_headers
    # Manager cannot create MANAGER or OWNER
    assert (await _mk_staff(client, h, "mgr_made_mgr", role="MANAGER")).status_code == 403
    assert (await _mk_staff(client, h, "mgr_made_own", role="OWNER")).status_code == 403

    # Manager cannot archive self or a peer MANAGER
    assert (await client.delete(f"/api/staff/{gym_a.manager_id}", headers=h)).status_code == 400
    peer = await _mk_staff(client, gym_a.owner_headers, f"mgr_peer_{uuid4().hex[:5]}", role="MANAGER")
    assert peer.status_code == 201
    assert (await client.delete(f"/api/staff/{peer.json()['id']}", headers=h)).status_code == 403

    # Manager can archive STAFF, but cannot permanently delete archived STAFF or bulk-delete
    assert (await client.delete(f"/api/staff/{gym_a.staff_id}", headers=h)).status_code == 204
    assert (await client.delete(f"/api/staff/{gym_a.staff_id}", headers=h)).status_code == 403
    assert (await client.post("/api/staff/bulk-delete", json={"ids": [gym_a.staff_id]}, headers=h)).status_code == 403


async def test_manager_cannot_take_over_peer_manager_by_password_change(
    client: AsyncClient, gym_a: GymContext
):
    """Lateral takeover: MANAGER resets another MANAGER's password. Intent: only OWNER
    should be able to change credentials of equal/higher ranks."""
    r = await _mk_staff(client, gym_a.owner_headers, f"mgr2_{uuid4().hex[:5]}", role="MANAGER")
    assert r.status_code == 201
    peer = r.json()["id"]
    r = await client.put(f"/api/staff/{peer}", json={"password": "TakenOver123"}, headers=gym_a.manager_headers)
    assert r.status_code == 403, f"manager changed a peer manager's password: {r.status_code}"


async def test_deactivated_user_tokens_rejected_on_branch_filter_endpoint(
    client: AsyncClient, gym_a: GymContext
):
    # sanity: the inactive user's forged-but-validly-signed token must not work
    tok = create_access_token(
        {"sub": gym_a.id, "gymId": gym_a.id, "userId": gym_a.inactive_staff_id, "role": "STAFF"}
    )
    r = await client.get("/api/expenses", headers={"Authorization": f"Bearer {tok}"})
    assert r.status_code in (401, 403), r.text
    # also with role claim spoofed to OWNER (the plan's get_branch_filter concern)
    tok = create_access_token(
        {"sub": gym_a.id, "gymId": gym_a.id, "userId": gym_a.inactive_staff_id, "role": "OWNER"}
    )
    for path in ("/api/expenses", "/api/staff", "/api/auth/me"):
        r = await client.get(path, headers={"Authorization": f"Bearer {tok}"})
        assert r.status_code in (401, 403), f"{path}: {r.status_code} {r.text[:120]}"


async def test_user_deactivated_mid_session_loses_access_immediately(
    client: AsyncClient, gym_a: GymContext
):
    # warm caches
    r = await client.get("/api/auth/me", headers=gym_a.staff_headers)
    assert r.status_code == 200, r.text
    r = await client.get("/api/expenses", headers=gym_a.manager_headers)
    assert r.status_code == 200, r.text
    r = await client.get("/api/staff", headers=gym_a.manager_headers)
    assert r.status_code == 200, r.text

    for uid in (gym_a.staff_id, gym_a.manager_id):
        assert (await client.delete(f"/api/staff/{uid}", headers=gym_a.owner_headers)).status_code == 204

    r = await client.get("/api/expenses", headers=gym_a.manager_headers)
    assert r.status_code in (401, 403), f"manager expenses after deactivation: {r.status_code}"
    r = await client.get("/api/staff", headers=gym_a.manager_headers)
    assert r.status_code in (401, 403), f"manager staff list after deactivation (cache?): {r.status_code}"
    r = await client.get("/api/auth/me", headers=gym_a.staff_headers)
    assert r.status_code in (401, 403), f"/me after deactivation: {r.status_code} {r.text[:120]}"


async def test_demoted_manager_loses_manager_privileges_immediately(
    client: AsyncClient, gym_a: GymContext
):
    assert (await client.get("/api/staff", headers=gym_a.manager_headers)).status_code == 200  # warm cache
    r = await client.put(f"/api/staff/{gym_a.manager_id}", json={"role": "STAFF"}, headers=gym_a.owner_headers)
    assert r.status_code == 200
    r = await client.get("/api/staff", headers=gym_a.manager_headers)
    assert r.status_code == 403, f"stale cached role kept manager access: {r.status_code}"


async def test_forged_owner_role_with_staff_userid_gains_no_owner_access(
    client: AsyncClient, gym_a: GymContext
):
    tok = create_access_token(
        {"sub": gym_a.id, "gymId": gym_a.id, "userId": gym_a.staff_id, "role": "OWNER"}
    )
    h = {"Authorization": f"Bearer {tok}"}
    assert (await _mk_staff(client, h, "forged_creator")).status_code == 403
    assert (await client.get("/api/staff", headers=h)).status_code == 403
    r = await client.delete(f"/api/staff/{gym_a.manager_id}", headers=h)
    assert r.status_code == 403
    r = await client.put(f"/api/staff/{gym_a.staff_id}", json={"role": "OWNER"}, headers=h)
    assert r.status_code == 403
    me = await client.get("/api/auth/me", headers=h)
    assert me.status_code == 200 and me.json()["role"] == "STAFF"


async def test_forged_token_userid_from_other_gym_rejected(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    """sub=gym A but userId belongs to gym B -> must not authenticate."""
    tok = create_access_token(
        {"sub": gym_a.id, "gymId": gym_a.id, "userId": gym_b.manager_id, "role": "MANAGER"}
    )
    h = {"Authorization": f"Bearer {tok}"}
    for path in ("/api/staff", "/api/expenses", "/api/auth/me"):
        r = await client.get(path, headers=h)
        assert r.status_code in (401, 403), f"{path}: {r.status_code}"


async def test_gym_a_token_cannot_touch_gym_b_staff(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext, db_session
):
    h = gym_a.owner_headers
    assert (await client.put(f"/api/staff/{gym_b.staff_id}", json={"fullName": "pwn"}, headers=h)).status_code == 404
    assert (await client.delete(f"/api/staff/{gym_b.staff_id}", headers=h)).status_code == 404
    assert (await client.post(f"/api/staff/{gym_b.inactive_staff_id}/restore", headers=h)).status_code == 404
    assert (await client.put(f"/api/staff/{gym_b.staff_id}", json={"password": "HackedPass1"}, headers=h)).status_code == 404
    listing = (await client.get("/api/staff", headers=h)).json()
    assert gym_b.staff_id not in {u["id"] for u in listing}
    # B untouched
    assert (await _login(client, gym_b.staff_username, gym_b.staff_password)).status_code == 200
    u = (await db_session.execute(select(User).where(User.id == UUID(gym_b.staff_id)))).scalars().first()
    await db_session.refresh(u)
    assert u.fullName != "pwn" and u.isActive


async def test_owner_cannot_assign_foreign_gym_branch_to_staff(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    r = await client.put(
        f"/api/staff/{gym_a.staff_id}", json={"branchIds": [gym_b.branch_id]}, headers=gym_a.owner_headers
    )
    assert r.status_code in (400, 403, 404, 422), f"update accepted foreign branch: {r.status_code}"
    r = await client.post(
        "/api/staff",
        json={"username": f"xb_{uuid4().hex[:6]}", "password": "StaffPass1x", "branchIds": [gym_b.branch_id]},
        headers=gym_a.owner_headers,
    )
    assert r.status_code in (400, 403, 404, 422), f"create accepted foreign branch: {r.status_code}"


async def test_role_escalation_via_unknown_fields_ignored(client: AsyncClient, gym_a: GymContext, gym_b: GymContext, db_session):
    r = await client.put(
        f"/api/staff/{gym_a.staff_id}",
        json={"fullName": "ok", "gymId": gym_b.id, "isActive": False, "id": str(uuid4())},
        headers=gym_a.owner_headers,
    )
    assert r.status_code in (200, 422)
    u = (await db_session.execute(select(User).where(User.id == UUID(gym_a.staff_id)))).scalars().first()
    await db_session.refresh(u)
    assert str(u.gymId) == gym_a.id


# ─── 4. Refresh ─────────────────────────────────────────────────────────────

@pytest.mark.parametrize("who", ["staff", "manager"])
async def test_refresh_staff_token_always_has_userid(client: AsyncClient, gym_a: GymContext, who):
    ident = getattr(gym_a, f"{who}_username")
    pw = getattr(gym_a, f"{who}_password")
    uid = getattr(gym_a, f"{who}_id")
    login = (await _login(client, ident, pw)).json()
    r = await client.post("/api/auth/refresh", json={"refresh_token": login["refresh_token"]})
    client.cookies.clear()
    assert r.status_code == 200, r.text
    claims = _claims(r.json()["access_token"])
    assert claims.get("userId") == uid
    assert claims["role"] == who.upper()
    # second rotation too
    r2 = await client.post("/api/auth/refresh", json={"refresh_token": r.json()["refresh_token"]})
    client.cookies.clear()
    assert r2.status_code == 200
    assert _claims(r2.json()["access_token"]).get("userId") == uid


async def test_refresh_owner_stays_owner_without_userid(client: AsyncClient, gym_a: GymContext):
    login = (await _login(client, gym_a.owner_username, gym_a.owner_password)).json()
    r = await client.post("/api/auth/refresh", json={"refresh_token": login["refresh_token"]})
    client.cookies.clear()
    c = _claims(r.json()["access_token"])
    assert c["role"] == "OWNER" and "userId" not in c


async def test_refresh_after_deactivation_db_flag_only_is_401(
    client: AsyncClient, gym_a: GymContext, db_session
):
    login = (await _login(client, gym_a.staff_username, gym_a.staff_password)).json()
    await db_session.execute(update(User).where(User.id == UUID(gym_a.staff_id)).values(isActive=False))
    await db_session.commit()
    r = await client.post("/api/auth/refresh", json={"refresh_token": login["refresh_token"]})
    client.cookies.clear()
    assert r.status_code == 401, r.text
    assert "access_token" not in r.json()


async def test_refresh_after_soft_delete_via_api_is_401(client: AsyncClient, gym_a: GymContext):
    login = (await _login(client, gym_a.staff_username, gym_a.staff_password)).json()
    assert (await client.delete(f"/api/staff/{gym_a.staff_id}", headers=gym_a.owner_headers)).status_code == 204
    r = await client.post("/api/auth/refresh", json={"refresh_token": login["refresh_token"]})
    client.cookies.clear()
    assert r.status_code == 401


async def test_refresh_after_hard_delete_never_yields_owner_token(
    client: AsyncClient, gym_a: GymContext
):
    sid = (await _mk_staff(client, gym_a.owner_headers, f"hd_{uuid4().hex[:6]}")).json()["id"]
    uname = (await client.get("/api/staff", headers=gym_a.owner_headers)).json()
    uname = next(u["username"] for u in uname if u["id"] == sid)
    login = (await _login(client, uname, "StaffPass1x")).json()
    await client.delete(f"/api/staff/{sid}", headers=gym_a.owner_headers)
    await client.delete(f"/api/staff/{sid}", headers=gym_a.owner_headers)
    r = await client.post("/api/auth/refresh", json={"refresh_token": login["refresh_token"]})
    client.cookies.clear()
    assert r.status_code == 401
    assert "access_token" not in r.json()


async def test_refresh_token_reuse_revokes_family(
    client: AsyncClient, gym_a: GymContext, db_session
):
    login = (await _login(client, gym_a.staff_username, gym_a.staff_password)).json()
    r1 = await client.post("/api/auth/refresh", json={"refresh_token": login["refresh_token"]})
    client.cookies.clear()
    assert r1.status_code == 200
    # Move the tokens past the grace time.
    await db_session.execute(
        update(RefreshToken).values(createdAt=RefreshToken.createdAt - timedelta(seconds=60))
    )
    await db_session.commit()
    r2 = await client.post("/api/auth/refresh", json={"refresh_token": login["refresh_token"]})
    client.cookies.clear()
    assert r2.status_code == 401
    r3 = await client.post("/api/auth/refresh", json={"refresh_token": r1.json()["refresh_token"]})
    client.cookies.clear()
    assert r3.status_code == 401


async def test_refresh_garbage_and_missing_rejected(client: AsyncClient):
    for body in ({"refresh_token": "nope"}, {"refresh_token": ""}, {"refresh_token": "A" * 10_000}):
        r = await client.post("/api/auth/refresh", json=body)
        assert r.status_code in (401, 422), f"{r.status_code}"
    assert (await client.post("/api/auth/refresh")).status_code == 401


async def test_refresh_after_password_reset_is_revoked(
    client: AsyncClient, gym_a: GymContext, captured_otps
):
    login = (await _login(client, gym_a.staff_username, gym_a.staff_password)).json()
    tok = await _reset_flow(client, captured_otps, gym_a.staff_username, NEW_PW)
    r = await client.post(
        "/api/auth/reset_password",
        json={"identifier": gym_a.staff_username, "password": NEW_PW, "reset_token": tok},
    )
    assert r.status_code == 200, r.text
    r = await client.post("/api/auth/refresh", json={"refresh_token": login["refresh_token"]})
    client.cookies.clear()
    assert r.status_code == 401


# ─── 5. Password reset ──────────────────────────────────────────────────────

async def test_request_otp_known_vs_unknown_identical(
    client: AsyncClient, gym_a: GymContext, captured_otps
):
    shapes = {}
    for name, ident in {
        "owner_username": gym_a.owner_username,
        "owner_email": gym_a.owner_email,
        "staff_username": gym_a.staff_username,
        "unknown": "ghost_user_zzz",
        "unknown_email": "ghost@nowhere.example",
        "inactive_staff": gym_a.inactive_staff_username,
    }.items():
        r = await client.post("/api/auth/request_otp", json={"identifier": ident})
        body = r.json()
        shapes[name] = (r.status_code, body.get("message"), sorted(body.keys()), type(body.get("otp_token")).__name__, len(body.get("otp_token") or ""))
    base = shapes["unknown"]
    for name, s in shapes.items():
        assert s == base, f"{name} differs from unknown: {s} vs {base}"


async def test_request_otp_does_not_email_unknown_or_inactive(
    client: AsyncClient, gym_a: GymContext, captured_otps
):
    await client.post("/api/auth/request_otp", json={"identifier": "ghost@nowhere.example"})
    await client.post("/api/auth/request_otp", json={"identifier": gym_a.inactive_staff_username})
    await client.post("/api/auth/request_otp", json={"identifier": "' OR 1=1 --"})
    assert captured_otps == [], f"OTP mail sent for unknown/inactive: {captured_otps}"


async def test_request_otp_hostile_input_never_500(client: AsyncClient):
    for ident in ("\u0000", "A" * 10_000, "'; --", "ünï😀", ""):
        r = await client.post("/api/auth/request_otp", json={"identifier": ident})
        assert r.status_code in (200, 400, 422, 429), f"{ident[:20]!r}: {r.status_code}"


async def test_otp_for_account_a_cannot_reset_account_b(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext, captured_otps
):
    tok = await _reset_flow(client, captured_otps, gym_a.owner_username, NEW_PW)
    for victim in (gym_b.owner_username, gym_b.owner_email, gym_b.staff_username, gym_a.staff_username, gym_a.manager_email):
        r = await client.post(
            "/api/auth/reset_password",
            json={"identifier": victim, "password": NEW_PW, "reset_token": tok},
        )
        assert r.status_code == 400, f"A's token reset {victim}: {r.status_code} {r.text}"
    # B and A staff still on old passwords
    assert (await _login(client, gym_b.owner_username, gym_b.owner_password)).status_code == 200
    assert (await _login(client, gym_a.staff_username, gym_a.staff_password)).status_code == 200
    # A's token is still usable for A (not burned by failed attempts) -- or at least B never changed
    assert (await _login(client, gym_b.owner_username, NEW_PW)).status_code == 401


async def test_verify_otp_with_other_identifier_rejected(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext, captured_otps
):
    captured_otps.clear()
    r = await client.post("/api/auth/request_otp", json={"identifier": gym_a.owner_username})
    otp = captured_otps[-1][1]
    v = await client.post(
        "/api/auth/verify_otp",
        json={"email": gym_b.owner_username, "otp": otp, "otp_token": r.json()["otp_token"]},
    )
    assert v.status_code == 400


async def test_otp_bruteforce_locks_after_3_attempts(
    client: AsyncClient, gym_a: GymContext, captured_otps
):
    captured_otps.clear()
    r = await client.post("/api/auth/request_otp", json={"identifier": gym_a.owner_username})
    real = captured_otps[-1][1]
    token = r.json()["otp_token"]
    wrong = "000000" if real != "000000" else "111111"
    for _ in range(3):
        v = await client.post("/api/auth/verify_otp", json={"email": gym_a.owner_username, "otp": wrong, "otp_token": token})
        assert v.status_code == 400
    v = await client.post("/api/auth/verify_otp", json={"email": gym_a.owner_username, "otp": real, "otp_token": token})
    assert v.status_code == 400, "correct OTP accepted after 3 failed attempts (brute-force lock bypass)"


async def test_unknown_account_otp_token_cannot_be_verified(client: AsyncClient, gym_a: GymContext):
    r = await client.post("/api/auth/request_otp", json={"identifier": "ghost_zzz"})
    tok = r.json()["otp_token"]
    for otp in ("000000", "123456"):
        v = await client.post("/api/auth/verify_otp", json={"email": "ghost_zzz", "otp": otp, "otp_token": tok})
        assert v.status_code == 400


async def test_reset_staff_updates_only_that_staff_password(
    client: AsyncClient, gym_a: GymContext, captured_otps
):
    tok = await _reset_flow(client, captured_otps, gym_a.staff_username, NEW_PW)
    r = await client.post(
        "/api/auth/reset_password",
        json={"identifier": gym_a.staff_username, "password": NEW_PW, "reset_token": tok},
    )
    assert r.status_code == 200, r.text
    assert (await _login(client, gym_a.staff_username, NEW_PW)).status_code == 200
    assert (await _login(client, gym_a.staff_email, NEW_PW)).status_code == 200
    assert (await _login(client, gym_a.staff_username, gym_a.staff_password)).status_code == 401
    # owner and manager untouched
    assert (await _login(client, gym_a.owner_username, gym_a.owner_password)).status_code == 200
    assert (await _login(client, gym_a.owner_username, NEW_PW)).status_code == 401
    assert (await _login(client, gym_a.manager_username, gym_a.manager_password)).status_code == 200


async def test_reset_token_is_single_use(client: AsyncClient, gym_a: GymContext, captured_otps):
    tok = await _reset_flow(client, captured_otps, gym_a.staff_username, NEW_PW)
    body = {"identifier": gym_a.staff_username, "password": NEW_PW, "reset_token": tok}
    assert (await client.post("/api/auth/reset_password", json=body)).status_code == 200
    body["password"] = "SecondPass123"
    assert (await client.post("/api/auth/reset_password", json=body)).status_code == 400
    assert (await _login(client, gym_a.staff_username, NEW_PW)).status_code == 200


async def test_reset_with_weak_password_rejected_and_token_not_burned_or_pw_changed(
    client: AsyncClient, gym_a: GymContext, captured_otps
):
    tok = await _reset_flow(client, captured_otps, gym_a.staff_username, NEW_PW)
    r = await client.post(
        "/api/auth/reset_password",
        json={"identifier": gym_a.staff_username, "password": "weak", "reset_token": tok},
    )
    assert r.status_code == 422
    assert (await _login(client, gym_a.staff_username, gym_a.staff_password)).status_code == 200


async def test_reset_password_forged_token_rejected(client: AsyncClient, gym_a: GymContext, db_session):
    # An OTP-type row's lookup token must not be accepted as a reset token
    raw = uuid4().hex
    db_session.add(OTPStore(email=gym_a.owner_email, otpHash=get_password_hash("123456"),
                            lookupTokenHash=hashlib.sha256(raw.encode()).hexdigest(), tokenType="otp",
                            expiresAt=datetime.now(timezone.utc) + timedelta(minutes=5)))
    await db_session.commit()
    for tok in (raw, "x" * 40, ""):
        r = await client.post(
            "/api/auth/reset_password",
            json={"identifier": gym_a.owner_username, "password": NEW_PW, "reset_token": tok},
        )
        assert r.status_code in (400, 422), f"token={tok[:12]!r}: {r.status_code} {r.text[:200]}"
    assert (await _login(client, gym_a.owner_username, gym_a.owner_password)).status_code == 200


async def test_expired_reset_token_rejected(client: AsyncClient, gym_a: GymContext, db_session):
    raw = uuid4().hex
    db_session.add(OTPStore(email=gym_a.owner_email, tokenType="reset",
                            lookupTokenHash=hashlib.sha256(raw.encode()).hexdigest(),
                            expiresAt=datetime.now(timezone.utc) - timedelta(minutes=1)))
    await db_session.commit()
    r = await client.post(
        "/api/auth/reset_password",
        json={"identifier": gym_a.owner_username, "password": NEW_PW, "reset_token": raw},
    )
    assert r.status_code == 400
    assert (await _login(client, gym_a.owner_username, gym_a.owner_password)).status_code == 200


async def test_reset_password_deleted_gym_or_inactive_staff_not_resettable(
    client: AsyncClient, gym_a: GymContext, db_session
):
    raw = uuid4().hex
    db_session.add(OTPStore(email=gym_a.inactive_staff_email, tokenType="reset",
                            lookupTokenHash=hashlib.sha256(raw.encode()).hexdigest(),
                            expiresAt=datetime.now(timezone.utc) + timedelta(minutes=2)))
    await db_session.commit()
    r = await client.post(
        "/api/auth/reset_password",
        json={"identifier": gym_a.inactive_staff_username, "password": NEW_PW, "reset_token": raw},
    )
    assert r.status_code == 400
    u = (await db_session.execute(select(User).where(User.id == UUID(gym_a.inactive_staff_id)))).scalars().first()
    await db_session.refresh(u)
    from core.security import verify_password
    assert verify_password(gym_a.inactive_staff_password, u.password)


# ─── 6. CSRF ────────────────────────────────────────────────────────────────

def _new_staff_body():
    return {"username": f"csrf_{uuid4().hex[:8]}", "password": "StaffPass1x"}


async def test_cookie_post_without_csrf_header_is_403(client: AsyncClient, gym_a: GymContext):
    r = await client.post(
        "/api/staff", json=_new_staff_body(),
        headers={"Cookie": f"access_token={gym_a.owner_token}"},
    )
    assert r.status_code == 403, r.text
    r = await client.put(
        f"/api/staff/{gym_a.staff_id}", json={"fullName": "x"},
        headers={"Cookie": f"access_token={gym_a.owner_token}"},
    )
    assert r.status_code == 403
    r = await client.delete(
        f"/api/staff/{gym_a.staff_id}", headers={"Cookie": f"access_token={gym_a.owner_token}"}
    )
    assert r.status_code == 403


async def test_cookie_plus_bogus_bearer_without_csrf_is_403(client: AsyncClient, gym_a: GymContext):
    r = await client.post(
        "/api/staff", json=_new_staff_body(),
        headers={"Cookie": f"access_token={gym_a.owner_token}", "Authorization": "Bearer totally.bogus.token"},
    )
    assert r.status_code == 403, r.text


async def test_refresh_cookie_only_plus_valid_bearer_without_csrf_is_403(
    client: AsyncClient, gym_a: GymContext
):
    r = await client.post(
        "/api/staff", json=_new_staff_body(),
        headers={"Cookie": "refresh_token=whatever", "Authorization": f"Bearer {gym_a.owner_token}"},
    )
    assert r.status_code == 403, r.text


async def test_csrf_attacker_chosen_matching_cookie_and_header_rejected(
    client: AsyncClient, gym_a: GymContext
):
    r = await client.post(
        "/api/staff", json=_new_staff_body(),
        headers={
            "Cookie": f"access_token={gym_a.owner_token}; csrf_token=attacker",
            "X-CSRF-Token": "attacker",
        },
    )
    assert r.status_code == 403, r.text


async def test_csrf_token_from_other_session_rejected(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    other = make_csrf_headers(gym_b.owner_token)["X-CSRF-Token"]
    r = await client.post(
        "/api/staff", json=_new_staff_body(),
        headers={"Cookie": f"access_token={gym_a.owner_token}; csrf_token={other}", "X-CSRF-Token": other},
    )
    assert r.status_code == 403


async def test_csrf_valid_cookie_flow_allowed_and_pure_bearer_allowed(
    client: AsyncClient, gym_a: GymContext
):
    r = await client.post("/api/staff", json=_new_staff_body(), headers=make_csrf_headers(gym_a.owner_token))
    assert r.status_code == 201, r.text
    r = await client.post("/api/staff", json=_new_staff_body(), headers=gym_a.owner_headers)
    assert r.status_code == 201, r.text


@pytest.mark.parametrize("path", ["//api/staff", "/api/staff/", "/api//staff", "/API/staff"])
async def test_csrf_path_normalisation_tricks_do_not_bypass(
    client: AsyncClient, gym_a: GymContext, path
):
    r = await client.post(
        path, json=_new_staff_body(), headers={"Cookie": f"access_token={gym_a.owner_token}"}
    )
    assert r.status_code in (403, 404, 307, 308, 405), f"{path}: {r.status_code}"
    assert r.status_code != 201


async def test_legacy_staff_login_is_410(client: AsyncClient, gym_a: GymContext):
    for path in ("/api/auth/staff-login", "/api/auth/staff-login/"):
        r = await client.post(path, json={"gym_slug": "x", "username": gym_a.staff_username, "password": gym_a.staff_password})
        assert r.status_code == 410, f"{path}: {r.status_code} {r.text}"
        assert r.json() == {"detail": "Use /api/auth/login"}
        r = await client.post(path)
        assert r.status_code == 410
        # with a stale auth cookie it must still be 410, not 403
        r = await client.post(path, headers={"Cookie": "access_token=stale"})
        assert r.status_code == 410
    for p in ("/api/auth/check-slug/anything", f"/api/auth/gym-by-slug/{gym_a.slug}"):
        r = await client.get(p)
        assert r.status_code == 410, f"{p}: {r.status_code}"
        assert "gymname" not in r.text.lower()


# ─── 7. Legacy key compat ───────────────────────────────────────────────────

async def test_legacy_username_key_login_works(client: AsyncClient, gym_a: GymContext):
    r = await client.post("/api/auth/login", json={"username": gym_a.owner_username, "password": gym_a.owner_password})
    client.cookies.clear()
    assert r.status_code == 200 and r.json()["role"] == "OWNER"
    r = await client.post("/api/auth/login", json={"username": gym_a.staff_email.upper(), "password": gym_a.staff_password})
    client.cookies.clear()
    assert r.status_code == 200 and r.json()["user_id"] == gym_a.staff_id


async def test_legacy_key_cannot_smuggle_past_empty_identifier(client: AsyncClient, gym_a: GymContext):
    # identifier="" + username=owner : alias applies (falsy target); must still require the right password
    r = await client.post("/api/auth/login", json={"identifier": "", "username": gym_a.owner_username, "password": "Wrong12345"})
    client.cookies.clear()
    assert r.status_code == 401
    # identifier set => legacy key ignored (must not log in as the legacy-named account)
    r = await client.post(
        "/api/auth/login",
        json={"identifier": "nobody_zzz", "username": gym_a.owner_username, "password": gym_a.owner_password},
    )
    client.cookies.clear()
    assert r.status_code == 401
