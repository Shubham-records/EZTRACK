"""Tests for plan checkout with superadmin-managed coupons."""

import asyncio
from datetime import datetime, timedelta, timezone

import pytest
from httpx import AsyncClient
from sqlalchemy import select, update

from conftest import GymContext
from core.gym_access import invalidate_gym_access_cache
from core.security import get_password_hash
from core.superadmin_auth import create_superadmin_token
from models import Coupon, CouponRedemption, GymSubscription, PlanPayment, PlanTier, SuperAdmin

PRICE = 100000  # paise


@pytest.fixture
async def sa_headers(db_session):
    sa = SuperAdmin(username="coupon_admin", password=get_password_hash("SuperAdminPass123!"))
    db_session.add(sa)
    await db_session.commit()
    await db_session.refresh(sa)
    return {"Authorization": f"Bearer {create_superadmin_token(sa.id)}"}


@pytest.fixture
async def tier(db_session):
    t = PlanTier(code="cpn_plan", name="Coupon Plan", priceMonthlyPaise=PRICE, maxMembers=500, maxStaff=5, maxBranches=2)
    db_session.add(t)
    await db_session.commit()
    await db_session.refresh(t)
    return t


@pytest.fixture
async def other_tier(db_session):
    t = PlanTier(code="cpn_other", name="Other Plan", priceMonthlyPaise=PRICE * 2)
    db_session.add(t)
    await db_session.commit()
    await db_session.refresh(t)
    return t


async def _mk(client, sa_headers, **kw):
    body = {"code": "save10", "discountType": "percent", "discountValue": 10}
    body.update(kw)
    r = await client.post("/api/superadmin/coupons", json=body, headers=sa_headers)
    assert r.status_code == 201, r.text
    return r.json()


async def _quote(client, gym, tier, code=None):
    body = {"planTierId": str(tier.id)}
    if code is not None:
        body["couponCode"] = code
    return await client.post("/api/subscription/quote", json=body, headers=gym.owner_headers)


async def _checkout(client, gym, tier, code=None):
    body = {"planTierId": str(tier.id)}
    if code is not None:
        body["couponCode"] = code
    return await client.post("/api/subscription/checkout", json=body, headers=gym.owner_headers)


async def _make_read_only(db_session, gym: GymContext):
    await db_session.execute(
        update(GymSubscription)
        .where(GymSubscription.gymId == gym.id)
        .values(
            status="trial",
            trialEndsAt=datetime.now(timezone.utc) - timedelta(days=1),
            purgeAfter=datetime.now(timezone.utc) + timedelta(days=5),
            readOnlyReason="trial_ended",
        )
    )
    await db_session.commit()
    invalidate_gym_access_cache(gym.id)


# --- price math ------------------------------------------------------------

async def test_quote_without_coupon(client, gym_a, tier):
    r = await _quote(client, gym_a, tier)
    assert r.status_code == 200, r.text
    assert r.json() == {"amount": PRICE, "discount": 0, "finalAmount": PRICE, "months": 1, "coupon": None}


async def test_quote_percent_and_flat(client, gym_a, tier, sa_headers):
    await _mk(client, sa_headers, code="p25", discountType="percent", discountValue=25, durationMonths=2)
    await _mk(client, sa_headers, code="flat500", discountType="flat", discountValue=50000)
    await _mk(client, sa_headers, code="hugeflat", discountType="flat", discountValue=PRICE * 10)

    r = (await _quote(client, gym_a, tier, "p25")).json()
    assert (r["amount"], r["discount"], r["finalAmount"], r["months"]) == (PRICE * 2, PRICE // 2, PRICE * 2 - PRICE // 2, 2)

    r = (await _quote(client, gym_a, tier, " Flat500 ")).json()  # case/whitespace insensitive
    assert (r["amount"], r["discount"], r["finalAmount"]) == (PRICE, 50000, PRICE - 50000)

    r = (await _quote(client, gym_a, tier, "hugeflat")).json()
    assert r["discount"] == PRICE and r["finalAmount"] == 0


# --- checkout --------------------------------------------------------------

async def test_full_discount_activates_and_lifts_read_only(client, gym_a, tier, sa_headers, db_session):
    tier_id, tier_code = tier.id, tier.code
    await _make_read_only(db_session, gym_a)
    state = (await client.get("/api/auth/access-state", headers=gym_a.owner_headers)).json()
    assert state["readOnly"] is True

    blocked = await client.post("/api/proteins", json={}, headers=gym_a.owner_headers)
    assert blocked.status_code == 423

    await _mk(client, sa_headers, code="FREE100", discountValue=100, durationMonths=3)

    # checkout is allowed while read-only
    r = await _checkout(client, gym_a, tier, "free100")
    assert r.status_code == 200, r.text
    assert r.json()["activated"] is True

    state = (await client.get("/api/auth/access-state", headers=gym_a.owner_headers)).json()
    assert state["readOnly"] is False

    not_blocked = await client.post("/api/proteins", json={}, headers=gym_a.owner_headers)
    assert not_blocked.status_code != 423

    db_session.expire_all()
    sub = (await db_session.execute(select(GymSubscription).where(GymSubscription.gymId == gym_a.id))).scalars().one()
    assert sub.status == "active" and sub.planTierId == tier_id and sub.plan == tier_code
    assert sub.purgeAfter is None and sub.readOnlyReason is None
    assert sub.maxMembers == 500
    days = (sub.currentPeriodEnd - datetime.now(timezone.utc)).days
    assert 88 <= days <= 92

    pay = (await db_session.execute(select(PlanPayment))).scalars().one()
    assert pay.provider == "coupon" and pay.status == "paid" and pay.finalAmount == 0
    assert pay.amount == PRICE * 3 and pay.discount == PRICE * 3 and pay.months == 3
    red = (await db_session.execute(select(CouponRedemption))).scalars().one()
    assert red.amountBefore == PRICE * 3 and red.amountAfter == 0
    c = (await db_session.execute(select(Coupon))).scalars().one()
    assert c.redeemedCount == 1


async def test_renewal_extends_from_future_period_end(client, gym_a, tier, sa_headers, db_session):
    future = datetime.now(timezone.utc) + timedelta(days=10)
    await db_session.execute(
        update(GymSubscription).where(GymSubscription.gymId == gym_a.id).values(status="active", currentPeriodEnd=future)
    )
    await db_session.commit()
    await _mk(client, sa_headers, code="RENEW", discountValue=100, perGymLimit=None)
    r = await _checkout(client, gym_a, tier, "RENEW")
    assert r.status_code == 200, r.text
    db_session.expire_all()
    sub = (await db_session.execute(select(GymSubscription).where(GymSubscription.gymId == gym_a.id))).scalars().one()
    delta = sub.currentPeriodEnd - future
    assert 27 <= delta.days <= 31


async def test_non_zero_checkout_returns_402_and_creates_nothing(client, gym_a, tier, sa_headers, db_session):
    await _mk(client, sa_headers, code="TEN", discountValue=10)
    for code in (None, "TEN"):
        r = await _checkout(client, gym_a, tier, code)
        assert r.status_code == 402
        assert r.json()["code"] == "PAYMENT_UNAVAILABLE"
    assert (await db_session.execute(select(PlanPayment))).scalars().all() == []
    assert (await db_session.execute(select(CouponRedemption))).scalars().all() == []
    c = (await db_session.execute(select(Coupon))).scalars().one()
    assert c.redeemedCount == 0


# --- validation rules ------------------------------------------------------

async def test_coupon_rejections(client, gym_a, tier, other_tier, sa_headers, db_session):
    now = datetime.now(timezone.utc)
    await _mk(client, sa_headers, code="INACTIVE", active=False)
    await _mk(client, sa_headers, code="FUTURE", validFrom=(now + timedelta(days=2)).isoformat())
    await _mk(client, sa_headers, code="OLD", validFrom=(now - timedelta(days=5)).isoformat(),
              validUntil=(now - timedelta(days=1)).isoformat())
    await _mk(client, sa_headers, code="ONLYOTHER", planTierIds=[str(other_tier.id)])

    cases = {
        "NOPE": "Invalid coupon",
        "INACTIVE": "inactive",
        "FUTURE": "not valid yet",
        "OLD": "expired",
        "ONLYOTHER": "selected plan",
    }
    for code, text in cases.items():
        r = await _quote(client, gym_a, tier, code)
        assert r.status_code == 400, (code, r.text)
        assert text in r.json()["detail"], (code, r.json())
        r = await _checkout(client, gym_a, tier, code)
        assert r.status_code == 400

    ok = await _quote(client, gym_a, other_tier, "ONLYOTHER")
    assert ok.status_code == 200


async def test_inactive_plan_rejected(client, gym_a, tier, db_session):
    await db_session.execute(update(PlanTier).where(PlanTier.id == tier.id).values(isActive=False))
    await db_session.commit()
    assert (await _quote(client, gym_a, tier)).status_code == 400


async def test_per_gym_limit_and_max_redemptions(client, gym_a, gym_b, tier, sa_headers):
    await _mk(client, sa_headers, code="ONCE", discountValue=100, maxRedemptions=1)
    assert (await _checkout(client, gym_a, tier, "ONCE")).status_code == 200
    r = await _quote(client, gym_a, tier, "ONCE")
    assert r.status_code == 400 and "already been used" in r.json()["detail"] or "usage limit" in r.json()["detail"]
    r = await _quote(client, gym_b, tier, "ONCE")
    assert r.status_code == 400 and "usage limit" in r.json()["detail"]

    await _mk(client, sa_headers, code="TWICE", discountValue=100, perGymLimit=2)
    assert (await _checkout(client, gym_a, tier, "TWICE")).status_code == 200
    assert (await _checkout(client, gym_a, tier, "TWICE")).status_code == 200
    r = await _checkout(client, gym_a, tier, "TWICE")
    assert r.status_code == 400 and "already been used" in r.json()["detail"]


async def test_concurrent_checkouts_do_not_over_redeem(client, gym_a, gym_b, tier, sa_headers, db_session):
    await _mk(client, sa_headers, code="RACE", discountValue=100, maxRedemptions=1)
    results = await asyncio.gather(
        _checkout(client, gym_a, tier, "RACE"), _checkout(client, gym_b, tier, "RACE")
    )
    assert sorted(r.status_code for r in results) == [200, 400]
    c = (await db_session.execute(select(Coupon))).scalars().one()
    assert c.redeemedCount == 1
    assert len((await db_session.execute(select(CouponRedemption))).scalars().all()) == 1


# --- access control --------------------------------------------------------

async def test_staff_and_manager_forbidden(client, gym_a, tier):
    for headers in (gym_a.staff_headers, gym_a.manager_headers):
        assert (await client.get("/api/subscription", headers=headers)).status_code == 403
        body = {"planTierId": str(tier.id)}
        assert (await client.post("/api/subscription/quote", json=body, headers=headers)).status_code == 403
        assert (await client.post("/api/subscription/checkout", json=body, headers=headers)).status_code == 403


async def test_unauthenticated_and_gym_token_on_superadmin(client, gym_a):
    assert (await client.get("/api/subscription")).status_code in (401, 403)
    assert (await client.get("/api/superadmin/coupons", headers=gym_a.owner_headers)).status_code in (401, 403)


async def test_get_subscription_lists_active_plans(client, gym_a, tier, db_session):
    db_session.add(PlanTier(code="hidden", name="Hidden", priceMonthlyPaise=1, isActive=False))
    await db_session.commit()
    r = await client.get("/api/subscription", headers=gym_a.owner_headers)
    assert r.status_code == 200
    j = r.json()
    codes = [p["code"] for p in j["plans"]]
    assert "cpn_plan" in codes and "hidden" not in codes
    assert j["status"] == "active" and j["readOnly"] is False


# --- superadmin CRUD -------------------------------------------------------

async def test_superadmin_coupon_crud(client, gym_a, tier, sa_headers):
    c = await _mk(client, sa_headers, code="  crud-1 ", discountValue=20, description="d")
    assert c["code"] == "CRUD-1" and c["redeemedCount"] == 0 and c["perGymLimit"] == 1

    dup = await client.post("/api/superadmin/coupons", json={"code": "crud-1", "discountType": "flat", "discountValue": 5}, headers=sa_headers)
    assert dup.status_code == 409

    r = await client.patch(f"/api/superadmin/coupons/{c['id']}", json={"active": False, "maxRedemptions": 5}, headers=sa_headers)
    assert r.status_code == 200 and r.json()["active"] is False and r.json()["maxRedemptions"] == 5
    assert len((await client.get("/api/superadmin/coupons", headers=sa_headers)).json()) == 1

    # redeemed coupons cannot be deleted
    used = await _mk(client, sa_headers, code="USED", discountValue=100)
    assert (await _checkout(client, gym_a, tier, "USED")).status_code == 200
    red = await client.get(f"/api/superadmin/coupons/{used['id']}/redemptions", headers=sa_headers)
    assert red.status_code == 200 and len(red.json()) == 1
    assert red.json()[0]["gymName"] == gym_a.gymname and red.json()[0]["amountAfter"] == 0
    assert (await client.delete(f"/api/superadmin/coupons/{used['id']}", headers=sa_headers)).status_code == 409
    # cannot lower maxRedemptions below redeemedCount
    low = await client.patch(f"/api/superadmin/coupons/{used['id']}", json={"maxRedemptions": 1}, headers=sa_headers)
    assert low.status_code == 200
    # unused coupon deletes
    assert (await client.delete(f"/api/superadmin/coupons/{c['id']}", headers=sa_headers)).status_code == 200
    assert (await client.delete(f"/api/superadmin/coupons/{c['id']}", headers=sa_headers)).status_code == 404

    pays = await client.get(f"/api/superadmin/payments?gym_id={gym_a.id}", headers=sa_headers)
    assert pays.status_code == 200 and len(pays.json()) == 1 and pays.json()[0]["couponCode"] == "USED"
    other = await client.get(f"/api/superadmin/payments?gym_id={'0' * 8}-0000-0000-0000-{'0' * 12}", headers=sa_headers)
    assert other.status_code == 200 and other.json() == []


async def test_superadmin_coupon_validation(client, sa_headers, tier):
    bad_bodies = [
        {"code": "x", "discountType": "percent", "discountValue": 0},
        {"code": "x", "discountType": "percent", "discountValue": 101},
        {"code": "x", "discountType": "flat", "discountValue": -5},
        {"code": "x", "discountType": "weird", "discountValue": 5},
        {"code": "bad code!", "discountType": "flat", "discountValue": 5},
        {"code": "", "discountType": "flat", "discountValue": 5},
        {"code": "x", "discountType": "flat", "discountValue": 5, "durationMonths": 0},
        {"code": "x", "discountType": "flat", "discountValue": 5, "maxRedemptions": 0},
        {"code": "x", "discountType": "flat", "discountValue": 5, "validFrom": "2030-01-02T00:00:00Z", "validUntil": "2030-01-01T00:00:00Z"},
        {"code": "x", "discountType": "flat", "discountValue": 5, "extra": 1},
        {"code": "x", "discountType": "flat", "discountValue": 5, "planTierIds": ["not-a-uuid"]},
    ]
    for b in bad_bodies:
        r = await client.post("/api/superadmin/coupons", json=b, headers=sa_headers)
        assert r.status_code == 422, (b, r.status_code)
    r = await client.post(
        "/api/superadmin/coupons",
        json={"code": "x", "discountType": "flat", "discountValue": 5, "planTierIds": ["00000000-0000-0000-0000-000000000001"]},
        headers=sa_headers,
    )
    assert r.status_code == 422

    c = await _mk(client, sa_headers, code="UPD", discountValue=10)
    r = await client.patch(f"/api/superadmin/coupons/{c['id']}", json={"discountValue": 150}, headers=sa_headers)
    assert r.status_code == 422
    r = await client.patch(f"/api/superadmin/coupons/{c['id']}", json={"active": None}, headers=sa_headers)
    assert r.status_code == 422
    assert (await client.patch("/api/superadmin/coupons/not-a-uuid", json={"active": True}, headers=sa_headers)).status_code == 404


async def test_superadmin_endpoints_require_auth(client):
    for method, path in (("get", "/api/superadmin/coupons"), ("post", "/api/superadmin/coupons"), ("get", "/api/superadmin/payments")):
        r = await getattr(client, method)(path)
        assert r.status_code in (401, 403)
