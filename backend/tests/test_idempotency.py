"""Tests for backend Idempotency-Key replay, isolation, conflicts, and cleanup."""

import asyncio
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

import pytest
from fastapi import APIRouter, FastAPI, HTTPException, Response
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, set_rls_gym
from core.idempotency import (
    IdempotentRoute,
    STATUS_COMPLETED,
    STATUS_FAILED_UNKNOWN,
    cleanup_expired_idempotency_keys,
    compute_request_hash,
)
from models import Expense, Gym, IdempotencyKey, Invoice, Member, ProteinLot, ProteinStock, User


async def _seed_protein(db: AsyncSession, gym: GymContext, quantity: int = 10) -> ProteinStock:
    gid = UUID(gym.id)
    bid = UUID(gym.branch_id)
    await set_rls_gym(db, gym.id)

    protein = ProteinStock(
        id=uuid4(),
        gymId=gid,
        Brand="Optimum",
        ProductName="Gold Standard Whey",
        Quantity=quantity,
        MRPPrice=3500,
        LandingPrice=2400,
        SellingPrice=3000,
        branchId=bid,
        isDeleted=False,
    )
    db.add(protein)
    await db.flush()

    lot = ProteinLot(
        id=uuid4(),
        gymId=gid,
        proteinId=protein.id,
        lotNumber="LOT-1",
        quantity=quantity,
        isDeleted=False,
    )
    db.add(lot)
    await db.commit()
    return protein


# ---------------------------------------------------------------------------
# Replay: members, re-admission, expenses, supplement sale
# ---------------------------------------------------------------------------

async def test_member_create_replay_creates_single_row(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    key = str(uuid4())
    headers = {**gym_a.staff_headers, "Idempotency-Key": key}
    payload = {"Name": "Offline Member", "Mobile": "+919876543211", "PlanType": "Monthly"}

    r1 = await client.post("/api/members", json=payload, headers=headers)
    assert r1.status_code == 201, r1.text
    assert "Idempotent-Replay" not in r1.headers

    r2 = await client.post("/api/members", json=payload, headers=headers)
    assert r2.status_code == 201
    assert r2.headers.get("Idempotent-Replay") == "true"
    assert r2.json() == r1.json()

    await set_rls_gym(db_session, gym_a.id)
    count = await db_session.scalar(
        select(func.count(Member.id)).where(
            Member.gymId == UUID(gym_a.id),
            Member.Name == "Offline Member",
            Member.isDeleted == False,
        )
    )
    assert count == 1


async def test_member_readmission_replay_executes_once(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)
    member = Member(
        id=uuid4(),
        gymId=gid,
        Name="Lapsed Member",
        MembershipReceiptnumber=2001,
        Mobile="+919876500001",
        branchId=UUID(gym_a.branch_id),
        status_computed="Expired",
        isDeleted=False,
    )
    db_session.add(member)
    await db_session.commit()

    key = str(uuid4())
    headers = {**gym_a.staff_headers, "Idempotency-Key": key}
    payload = {
        "Name": "Lapsed Member",
        "MembershipReceiptnumber": 2001,
        "PlanType": "Monthly",
        "PlanPeriod": "1 Month",
        "LastPaymentAmount": 1200.0,
        "paymentMode": "CASH",
    }

    r1 = await client.post("/api/members/re-admission", json=payload, headers=headers)
    assert r1.status_code == 200, r1.text
    assert "Idempotent-Replay" not in r1.headers

    r2 = await client.post("/api/members/re-admission", json=payload, headers=headers)
    assert r2.status_code == 200
    assert r2.headers.get("Idempotent-Replay") == "true"
    assert r2.json() == r1.json()

    inv_count = await db_session.scalar(
        select(func.count(Invoice.id)).where(
            Invoice.gymId == gid,
            Invoice.memberId == member.id,
        )
    )
    assert inv_count == 1


async def test_expense_create_replay_creates_single_row(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    key = str(uuid4())
    headers = {**gym_a.owner_headers, "Idempotency-Key": key}
    payload = {
        "category": "Maintenance",
        "description": "AC service",
        "amount": 1500.0,
        "date": "2026-11-30",
        "paymentMode": "CASH",
    }

    r1 = await client.post("/api/expenses", json=payload, headers=headers)
    assert r1.status_code == 201, r1.text
    assert "Idempotent-Replay" not in r1.headers

    r2 = await client.post("/api/expenses", json=payload, headers=headers)
    assert r2.status_code == 201
    assert r2.headers.get("Idempotent-Replay") == "true"
    assert r2.json() == r1.json()

    await set_rls_gym(db_session, gym_a.id)
    count = await db_session.scalar(
        select(func.count(Expense.id)).where(
            Expense.gymId == UUID(gym_a.id),
            Expense.description == "AC service",
            Expense.isDeleted == False,
        )
    )
    assert count == 1


async def test_protein_adjust_stock_sale_replay_deducts_once(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    protein = await _seed_protein(db_session, gym_a, quantity=10)
    protein_id = protein.id
    key = str(uuid4())
    headers = {**gym_a.staff_headers, "Idempotency-Key": key}
    payload = {"adjustment": -3, "reason": "Supplement sale"}

    r1 = await client.post(
        f"/api/proteins/{protein_id}/adjust-stock", json=payload, headers=headers
    )
    assert r1.status_code == 200, r1.text
    assert r1.json()["newQuantity"] == 7
    assert "Idempotent-Replay" not in r1.headers

    r2 = await client.post(
        f"/api/proteins/{protein_id}/adjust-stock", json=payload, headers=headers
    )
    assert r2.status_code == 200
    assert r2.headers.get("Idempotent-Replay") == "true"
    assert r2.json() == r1.json()

    db_session.expire_all()
    refreshed = await db_session.scalar(
        select(ProteinStock).where(
            ProteinStock.id == protein_id,
            ProteinStock.gymId == UUID(gym_a.id),
        )
    )
    assert refreshed is not None
    assert refreshed.Quantity == 7


async def test_supplement_invoice_replay_creates_single_invoice(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    key = str(uuid4())
    headers = {**gym_a.staff_headers, "Idempotency-Key": key}
    payload = {
        "customerName": "Walk-in Buyer",
        "items": [{"description": "Whey 1kg", "quantity": 1, "rate": 3000, "amount": 3000}],
        "status": "PAID",
        "paymentMode": "UPI",
        "invoiceType": "SUPPLEMENT",
        "paidAmount": 3000,
    }

    r1 = await client.post("/api/invoices", json=payload, headers=headers)
    assert r1.status_code == 201, r1.text
    assert "Idempotent-Replay" not in r1.headers

    r2 = await client.post("/api/invoices", json=payload, headers=headers)
    assert r2.status_code == 201
    assert r2.headers.get("Idempotent-Replay") == "true"
    assert r2.json() == r1.json()

    await set_rls_gym(db_session, gym_a.id)
    inv_count = await db_session.scalar(
        select(func.count(Invoice.id)).where(
            Invoice.gymId == UUID(gym_a.id),
            Invoice.customerName == "Walk-in Buyer",
        )
    )
    assert inv_count == 1


# ---------------------------------------------------------------------------
# Conflict / mismatch / isolation / missing header / unauthenticated
# ---------------------------------------------------------------------------

async def test_same_key_different_body_returns_422(
    client: AsyncClient, gym_a: GymContext
):
    key = str(uuid4())
    headers = {**gym_a.owner_headers, "Idempotency-Key": key}

    r1 = await client.post(
        "/api/expenses",
        json={"category": "Rent", "description": "Oct", "amount": 5000, "date": "2026-11-01"},
        headers=headers,
    )
    assert r1.status_code == 201

    r2 = await client.post(
        "/api/expenses",
        json={"category": "Rent", "description": "Oct", "amount": 6000, "date": "2026-11-01"},
        headers=headers,
    )
    assert r2.status_code == 422
    assert r2.json()["detail"] == "Idempotency-Key reused with different request"


async def test_same_key_different_gym_is_independent(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, gym_b: GymContext
):
    shared_key = str(uuid4())
    payload = {
        "category": "Utilities",
        "description": "Electricity",
        "amount": 2200.0,
        "date": "2026-11-30",
        "paymentMode": "UPI",
    }

    ra = await client.post(
        "/api/expenses",
        json=payload,
        headers={**gym_a.owner_headers, "Idempotency-Key": shared_key},
    )
    rb = await client.post(
        "/api/expenses",
        json=payload,
        headers={**gym_b.owner_headers, "Idempotency-Key": shared_key},
    )
    assert ra.status_code == 201
    assert rb.status_code == 201
    assert "Idempotent-Replay" not in ra.headers
    assert "Idempotent-Replay" not in rb.headers
    assert ra.json()["id"] != rb.json()["id"]


async def test_without_idempotency_header_behaves_unchanged(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    payload = {
        "category": "Snacks",
        "description": "Water bottles",
        "amount": 300.0,
        "date": "2026-11-30",
    }

    r1 = await client.post("/api/expenses", json=payload, headers=gym_a.owner_headers)
    r2 = await client.post("/api/expenses", json=payload, headers=gym_a.owner_headers)
    assert r1.status_code == 201
    assert r2.status_code == 201
    assert r1.json()["id"] != r2.json()["id"]

    await set_rls_gym(db_session, gym_a.id)
    count = await db_session.scalar(
        select(func.count(Expense.id)).where(
            Expense.gymId == UUID(gym_a.id),
            Expense.description == "Water bottles",
        )
    )
    assert count == 2


async def test_unauthenticated_request_with_header_returns_401(
    client: AsyncClient, db_session: AsyncSession
):
    key = str(uuid4())
    # Invalid bearer token reaches route auth and returns 401 as today
    resp_bearer = await client.post(
        "/api/expenses",
        json={"category": "Rent", "amount": 100, "date": "2026-11-30"},
        headers={"Authorization": "Bearer invalid.jwt.token", "Idempotency-Key": key},
    )
    assert resp_bearer.status_code == 401

    # No auth at all hits CSRF middleware (403), identical to requests without the header
    resp_bare = await client.post(
        "/api/expenses",
        json={"category": "Rent", "amount": 100, "date": "2026-11-30"},
        headers={"Idempotency-Key": key},
    )
    resp_baseline = await client.post(
        "/api/expenses",
        json={"category": "Rent", "amount": 100, "date": "2026-11-30"},
    )
    assert resp_bare.status_code == resp_baseline.status_code

    stored = await db_session.scalar(
        select(func.count(IdempotencyKey.id)).where(IdempotencyKey.key == key)
    )
    assert stored == 0


async def test_in_progress_request_returns_409(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    import json as _json

    key = str(uuid4())
    payload = {"category": "Rent", "description": "Pending", "amount": 1000.0, "date": "2026-11-30"}
    body_bytes = _json.dumps(payload).encode("utf-8")
    req_hash = compute_request_hash("", body_bytes)

    db_session.add(
        IdempotencyKey(
            id=uuid4(),
            key=key,
            gymId=UUID(gym_a.id),
            userId=None,
            method="POST",
            path="/api/expenses",
            requestHash=req_hash,
            status="in_progress",
            statusCode=None,
            responseBody=None,
        )
    )
    await db_session.commit()

    resp = await client.post(
        "/api/expenses",
        content=body_bytes,
        headers={
            **gym_a.owner_headers,
            "Content-Type": "application/json",
            "Idempotency-Key": key,
        },
    )
    assert resp.status_code == 409


async def test_stale_in_progress_over_120s_reclaimed_atomically(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    import json as _json

    key = str(uuid4())
    payload = {"category": "Rent", "description": "Stale Reclaim", "amount": 1100.0, "date": "2026-11-30"}
    body_bytes = _json.dumps(payload).encode("utf-8")
    req_hash = compute_request_hash("", body_bytes)

    stale_row_id = uuid4()
    db_session.add(
        IdempotencyKey(
            id=stale_row_id,
            key=key,
            gymId=UUID(gym_a.id),
            userId=None,
            method="POST",
            path="/api/expenses",
            requestHash=req_hash,
            status="in_progress",
            statusCode=None,
            responseBody=None,
            createdAt=datetime.now(timezone.utc) - timedelta(seconds=121),
        )
    )
    await db_session.commit()

    r1 = await client.post(
        "/api/expenses",
        content=body_bytes,
        headers={
            **gym_a.owner_headers,
            "Content-Type": "application/json",
            "Idempotency-Key": key,
        },
    )
    assert r1.status_code == 201, r1.text
    assert "Idempotent-Replay" not in r1.headers

    r2 = await client.post(
        "/api/expenses",
        content=body_bytes,
        headers={
            **gym_a.owner_headers,
            "Content-Type": "application/json",
            "Idempotency-Key": key,
        },
    )
    assert r2.status_code == 201
    assert r2.headers.get("Idempotent-Replay") == "true"
    assert r2.json() == r1.json()

    await set_rls_gym(db_session, gym_a.id)
    exp_count = await db_session.scalar(
        select(func.count(Expense.id)).where(
            Expense.gymId == UUID(gym_a.id),
            Expense.description == "Stale Reclaim",
        )
    )
    assert exp_count == 1


async def test_400_stored_and_replayed(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    protein = await _seed_protein(db_session, gym_a, quantity=2)
    key_400 = str(uuid4())
    headers_400 = {**gym_a.staff_headers, "Idempotency-Key": key_400}
    bad_payload = {"adjustment": -5, "reason": "Too many"}

    r1 = await client.post(
        f"/api/proteins/{protein.id}/adjust-stock", json=bad_payload, headers=headers_400
    )
    assert r1.status_code == 400

    r2 = await client.post(
        f"/api/proteins/{protein.id}/adjust-stock", json=bad_payload, headers=headers_400
    )
    assert r2.status_code == 400
    assert r2.headers.get("Idempotent-Replay") == "true"
    assert r2.json() == r1.json()


async def test_post_commit_exception_marks_failed_unknown_and_prevents_duplicate_write(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, monkeypatch
):
    import routers.expenses as expenses_router

    orig_invalidate = expenses_router.invalidate_expense_cache

    async def _boom_invalidate(gym_id):
        raise RuntimeError("transient cache failure")

    monkeypatch.setattr(expenses_router, "invalidate_expense_cache", _boom_invalidate)

    key = str(uuid4())
    headers = {**gym_a.owner_headers, "Idempotency-Key": key}
    exp_payload = {"category": "Supplies", "description": "SingleCommitOnly", "amount": 400.0, "date": "2026-11-30"}

    with pytest.raises(RuntimeError, match="transient cache failure"):
        await client.post("/api/expenses", json=exp_payload, headers=headers)

    monkeypatch.setattr(expenses_router, "invalidate_expense_cache", orig_invalidate)

    stored = await db_session.scalar(
        select(IdempotencyKey).where(
            IdempotencyKey.gymId == UUID(gym_a.id),
            IdempotencyKey.key == key,
        )
    )
    assert stored is not None
    assert stored.status == STATUS_FAILED_UNKNOWN
    assert stored.statusCode is None

    # Retry with same key must NOT re-execute and must NOT create a second row.
    r_retry = await client.post("/api/expenses", json=exp_payload, headers=headers)
    assert r_retry.status_code == 409

    await set_rls_gym(db_session, gym_a.id)
    exp_count = await db_session.scalar(
        select(func.count(Expense.id)).where(
            Expense.gymId == UUID(gym_a.id),
            Expense.description == "SingleCommitOnly",
        )
    )
    assert exp_count == 1


async def test_client_disconnect_after_commit_marks_failed_unknown(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, monkeypatch
):
    import routers.expenses as expenses_router

    async def _disconnect_after_commit(gym_id):
        raise asyncio.CancelledError()

    monkeypatch.setattr(expenses_router, "invalidate_expense_cache", _disconnect_after_commit)

    key = str(uuid4())
    headers = {**gym_a.owner_headers, "Idempotency-Key": key}
    exp_payload = {"category": "Supplies", "description": "DisconnectedWrite", "amount": 250.0, "date": "2026-11-30"}

    # Starlette's BaseHTTPMiddleware translates inner task cancellation into EndOfStream.
    with pytest.raises(BaseException):
        await client.post("/api/expenses", json=exp_payload, headers=headers)

    stored = await db_session.scalar(
        select(IdempotencyKey).where(
            IdempotencyKey.gymId == UUID(gym_a.id),
            IdempotencyKey.key == key,
        )
    )
    assert stored is not None
    assert stored.status == STATUS_FAILED_UNKNOWN

    r_retry = await client.post("/api/expenses", json=exp_payload, headers=headers)
    assert r_retry.status_code == 409

    await set_rls_gym(db_session, gym_a.id)
    exp_count = await db_session.scalar(
        select(func.count(Expense.id)).where(
            Expense.gymId == UUID(gym_a.id),
            Expense.description == "DisconnectedWrite",
        )
    )
    assert exp_count == 1


async def test_finalize_failure_does_not_delete_claim_or_break_response(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, monkeypatch
):
    import core.database as core_database
    import core.idempotency as idem_mod
    from core.gym_access import get_gym_access_state

    orig_session_local = core_database.AsyncSessionLocal
    calls = {"n": 0}

    class _FailingFinalizeSession:
        async def __aenter__(self):
            raise RuntimeError("db unavailable on finalize")

        async def __aexit__(self, exc_type, exc, tb):
            return False

    orig_mark = idem_mod._mark_failed_unknown

    async def _safe_mark(record_id, gym_uuid):
        monkeypatch.setattr(core_database, "AsyncSessionLocal", orig_session_local)
        await orig_mark(record_id, gym_uuid)

    monkeypatch.setattr(idem_mod, "_mark_failed_unknown", _safe_mark)

    def _session_factory_wrapper():
        calls["n"] += 1
        # 1st call is claim; 2nd call is finalize -> fail finalize
        if calls["n"] == 2:
            return _FailingFinalizeSession()
        return orig_session_local()

    monkeypatch.setattr(core_database, "AsyncSessionLocal", _session_factory_wrapper)

    # Warm the GymReadOnlyMiddleware access-state cache so it does not consume a session call.
    await get_gym_access_state(db_session, gym_a.id)
    calls["n"] = 0

    key = str(uuid4())
    headers = {**gym_a.owner_headers, "Idempotency-Key": key}
    exp_payload = {"category": "Supplies", "description": "FinalizeGlitch", "amount": 320.0, "date": "2026-11-30"}

    r1 = await client.post("/api/expenses", json=exp_payload, headers=headers)
    assert r1.status_code == 201

    stored = await db_session.scalar(
        select(IdempotencyKey).where(
            IdempotencyKey.gymId == UUID(gym_a.id),
            IdempotencyKey.key == key,
        )
    )
    assert stored is not None
    assert stored.status == STATUS_FAILED_UNKNOWN

    r_retry = await client.post("/api/expenses", json=exp_payload, headers=headers)
    assert r_retry.status_code == 409

    await set_rls_gym(db_session, gym_a.id)
    exp_count = await db_session.scalar(
        select(func.count(Expense.id)).where(
            Expense.gymId == UUID(gym_a.id),
            Expense.description == "FinalizeGlitch",
        )
    )
    assert exp_count == 1


async def test_403_and_429_are_not_cached_and_release_claim(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, monkeypatch
):
    import core.dependencies as deps_mod
    import core.rate_limit as rl_mod

    # 1. 403 Forbidden (STAFF calling MANAGER+ endpoint) is NOT cached and releases claim
    key_403 = str(uuid4())
    exp_payload = {"category": "Supplies", "description": "AfterPromote", "amount": 150.0, "date": "2026-11-30"}
    r_403 = await client.post(
        "/api/expenses",
        json=exp_payload,
        headers={**gym_a.staff_headers, "Idempotency-Key": key_403},
    )
    assert r_403.status_code == 403

    row_403 = await db_session.scalar(
        select(IdempotencyKey).where(
            IdempotencyKey.gymId == UUID(gym_a.id),
            IdempotencyKey.key == key_403,
        )
    )
    assert row_403 is None

    # Promote the staff user to MANAGER and retry with the same key -> now executes & returns 201
    await db_session.execute(
        update(User).where(User.id == UUID(gym_a.staff_id)).values(role="MANAGER")
    )
    await db_session.commit()
    deps_mod.invalidate_user_role_cache(gym_a.staff_id)

    r_after_promote = await client.post(
        "/api/expenses",
        json=exp_payload,
        headers={**gym_a.staff_headers, "Idempotency-Key": key_403},
    )
    assert r_after_promote.status_code == 201
    assert "Idempotent-Replay" not in r_after_promote.headers

    # 2. 429 Too Many Requests is NOT cached and releases claim
    monkeypatch.setattr(rl_mod.limiter, "enabled", True)
    rl_mod.limiter._storage.reset()

    for _ in range(5):
        ok = await client.post(
            "/api/expenses/bulk-create",
            json={"expenses": []},
            headers=gym_a.owner_headers,
        )
        assert ok.status_code == 200

    key_429 = str(uuid4())
    r_429 = await client.post(
        "/api/expenses/bulk-create",
        json={"expenses": []},
        headers={**gym_a.owner_headers, "Idempotency-Key": key_429},
    )
    assert r_429.status_code == 429

    row_429 = await db_session.scalar(
        select(IdempotencyKey).where(
            IdempotencyKey.gymId == UUID(gym_a.id),
            IdempotencyKey.key == key_429,
        )
    )
    assert row_429 is None

    rl_mod.limiter._storage.reset()
    r_after_429 = await client.post(
        "/api/expenses/bulk-create",
        json={"expenses": []},
        headers={**gym_a.owner_headers, "Idempotency-Key": key_429},
    )
    assert r_after_429.status_code == 200
    assert "Idempotent-Replay" not in r_after_429.headers


async def test_staff_cannot_get_owner_replay_returns_422(
    client: AsyncClient, gym_a: GymContext
):
    key = str(uuid4())
    payload = {"category": "Utilities", "description": "OwnerOnly", "amount": 900.0, "date": "2026-11-30"}

    r_owner = await client.post(
        "/api/expenses",
        json=payload,
        headers={**gym_a.owner_headers, "Idempotency-Key": key},
    )
    assert r_owner.status_code == 201

    r_manager = await client.post(
        "/api/expenses",
        json=payload,
        headers={**gym_a.manager_headers, "Idempotency-Key": key},
    )
    assert r_manager.status_code == 422
    assert r_manager.json()["detail"] == "Idempotency-Key reused with different request"
    assert "Idempotent-Replay" not in r_manager.headers


async def test_deactivated_user_and_deleted_gym_cannot_get_replay(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    key_mgr = str(uuid4())
    payload = {"category": "Supplies", "description": "MgrExpense", "amount": 500.0, "date": "2026-11-30"}

    r1 = await client.post(
        "/api/expenses",
        json=payload,
        headers={**gym_a.manager_headers, "Idempotency-Key": key_mgr},
    )
    assert r1.status_code == 201

    # Deactivate manager directly in DB without touching caches
    await db_session.execute(
        update(User).where(User.id == UUID(gym_a.manager_id)).values(isActive=False)
    )
    await db_session.commit()

    r_deactivated = await client.post(
        "/api/expenses",
        json=payload,
        headers={**gym_a.manager_headers, "Idempotency-Key": key_mgr},
    )
    assert r_deactivated.status_code == 401
    assert "Idempotent-Replay" not in r_deactivated.headers

    # Owner gets replay while gym is active, then gets 401 once gym is deleted
    key_owner = str(uuid4())
    r_owner_1 = await client.post(
        "/api/expenses",
        json=payload,
        headers={**gym_a.owner_headers, "Idempotency-Key": key_owner},
    )
    assert r_owner_1.status_code == 201

    await db_session.execute(
        update(Gym).where(Gym.id == UUID(gym_a.id)).values(isDeleted=True)
    )
    await db_session.commit()

    r_deleted_gym = await client.post(
        "/api/expenses",
        json=payload,
        headers={**gym_a.owner_headers, "Idempotency-Key": key_owner},
    )
    assert r_deleted_gym.status_code == 401
    assert "Idempotent-Replay" not in r_deleted_gym.headers


async def test_query_string_included_in_request_hash(
    client: AsyncClient, gym_a: GymContext
):
    key = str(uuid4())
    headers = {**gym_a.owner_headers, "Idempotency-Key": key}
    payload = {"category": "Supplies", "description": "QueryHash", "amount": 200.0, "date": "2026-11-30"}

    r1 = await client.post("/api/expenses?source=mobile", json=payload, headers=headers)
    assert r1.status_code == 201

    r_diff_query = await client.post("/api/expenses?source=web", json=payload, headers=headers)
    assert r_diff_query.status_code == 422
    assert r_diff_query.json()["detail"] == "Idempotency-Key reused with different request"

    r_same_query = await client.post("/api/expenses?source=mobile", json=payload, headers=headers)
    assert r_same_query.status_code == 201
    assert r_same_query.headers.get("Idempotent-Replay") == "true"
    assert r_same_query.json() == r1.json()


async def test_multipart_upload_skips_idempotency_and_stores_nothing(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, monkeypatch
):
    import core.storage as storage_mod

    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)
    member = Member(
        id=uuid4(),
        gymId=gid,
        Name="Photo Member",
        MembershipReceiptnumber=3001,
        Mobile="+919876511111",
        branchId=UUID(gym_a.branch_id),
        status_computed="Active",
        isDeleted=False,
    )
    db_session.add(member)
    await db_session.commit()

    async def _fake_upload(data: bytes, folder: str, mime_type: str | None = None) -> str:
        return f"{folder}/fake-key"

    def _fake_signed_url(storage_key: str, expiry_seconds: int = 3600) -> str:
        return f"https://storage.test/{storage_key}"

    monkeypatch.setattr(storage_mod, "upload_image", _fake_upload)
    monkeypatch.setattr(storage_mod, "get_signed_url", _fake_signed_url)
    monkeypatch.setattr(storage_mod, "delete_image", lambda storage_key: None)

    key = str(uuid4())
    png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
    r1 = await client.post(
        f"/api/members/{member.id}/image",
        files={"file": ("photo.png", png_bytes, "image/png")},
        headers={**gym_a.owner_headers, "Idempotency-Key": key},
    )
    assert r1.status_code == 200, r1.text
    assert "Idempotent-Replay" not in r1.headers

    # Repeating with the same key also executes normally instead of replaying or 422.
    r2 = await client.post(
        f"/api/members/{member.id}/image",
        files={"file": ("photo.png", png_bytes, "image/png")},
        headers={**gym_a.owner_headers, "Idempotency-Key": key},
    )
    assert r2.status_code == 200
    assert "Idempotent-Replay" not in r2.headers

    stored_count = await db_session.scalar(
        select(func.count(IdempotencyKey.id)).where(
            IdempotencyKey.gymId == gid,
            IdempotencyKey.key == key,
        )
    )
    assert stored_count == 0


async def test_non_utf8_and_non_json_responses_release_claim_without_breaking(
    db_session: AsyncSession, gym_a: GymContext
):
    mini_app = FastAPI()
    mini_router = APIRouter(route_class=IdempotentRoute)

    @mini_router.post("/non-utf8")
    async def non_utf8_endpoint():
        return Response(content=b"\xff\xfe\xfd", status_code=200, media_type="application/json")

    @mini_router.post("/non-json")
    async def non_json_endpoint():
        return Response(content=b"plain-text-body", status_code=200, media_type="text/plain")

    @mini_router.post("/invalid-json")
    async def invalid_json_endpoint():
        return Response(content=b"{not-valid-json", status_code=200, media_type="application/json")

    mini_app.include_router(mini_router)

    async with AsyncClient(
        transport=ASGITransport(app=mini_app),
        base_url="http://testserver",
    ) as mini_client:
        for path, expected_bytes in (
            ("/non-utf8", b"\xff\xfe\xfd"),
            ("/non-json", b"plain-text-body"),
            ("/invalid-json", b"{not-valid-json"),
        ):
            key = str(uuid4())
            resp = await mini_client.post(
                path,
                json={"ok": True},
                headers={**gym_a.owner_headers, "Idempotency-Key": key},
            )
            assert resp.status_code == 200
            assert resp.content == expected_bytes
            assert "Idempotent-Replay" not in resp.headers

            stored = await db_session.scalar(
                select(IdempotencyKey).where(
                    IdempotencyKey.gymId == UUID(gym_a.id),
                    IdempotencyKey.key == key,
                )
            )
            assert stored is None


async def test_cleanup_expired_idempotency_keys_7_day_retention(
    db_session: AsyncSession, gym_a: GymContext
):
    now = datetime.now(timezone.utc)
    old_key = IdempotencyKey(
        id=uuid4(),
        key="old-key",
        gymId=UUID(gym_a.id),
        method="POST",
        path="/api/expenses",
        requestHash="a" * 64,
        status=STATUS_COMPLETED,
        statusCode=201,
        responseBody="{}",
        createdAt=now - timedelta(days=8),
    )
    fresh_key = IdempotencyKey(
        id=uuid4(),
        key="fresh-key",
        gymId=UUID(gym_a.id),
        method="POST",
        path="/api/expenses",
        requestHash="b" * 64,
        status=STATUS_COMPLETED,
        statusCode=201,
        responseBody="{}",
        createdAt=now - timedelta(days=2),
    )
    db_session.add_all([old_key, fresh_key])
    await db_session.commit()

    deleted = await cleanup_expired_idempotency_keys(db_session, retention_days=7)
    await db_session.commit()
    assert deleted == 1

    remaining_keys = (
        await db_session.scalars(
            select(IdempotencyKey.key).where(IdempotencyKey.gymId == UUID(gym_a.id))
        )
    ).all()
    assert remaining_keys == ["fresh-key"]


async def test_periodic_idempotency_cleanup_schedule_and_own_transaction(
    db_session: AsyncSession, gym_a: GymContext, monkeypatch
):
    import core.lifespan as lifespan_mod

    now = datetime.now(timezone.utc)
    db_session.add_all(
        [
            IdempotencyKey(
                id=uuid4(),
                key="expired-bg",
                gymId=UUID(gym_a.id),
                method="POST",
                path="/api/expenses",
                requestHash="c" * 64,
                status=STATUS_COMPLETED,
                statusCode=201,
                responseBody="{}",
                createdAt=now - timedelta(days=8),
            ),
            IdempotencyKey(
                id=uuid4(),
                key="recent-bg",
                gymId=UUID(gym_a.id),
                method="POST",
                path="/api/expenses",
                requestHash="d" * 64,
                status=STATUS_COMPLETED,
                statusCode=201,
                responseBody="{}",
                createdAt=now - timedelta(days=1),
            ),
        ]
    )
    await db_session.commit()

    sleeps: list[int] = []

    async def _fake_sleep(seconds: int):
        sleeps.append(seconds)
        if len(sleeps) >= 2:
            raise asyncio.CancelledError()

    monkeypatch.setattr(lifespan_mod.asyncio, "sleep", _fake_sleep)

    await lifespan_mod._periodic_idempotency_cleanup()
    assert sleeps == [60, 24 * 3600]

    remaining = (
        await db_session.scalars(
            select(IdempotencyKey.key).where(IdempotencyKey.gymId == UUID(gym_a.id))
        )
    ).all()
    assert remaining == ["recent-bg"]


async def test_cors_allows_idempotency_key_and_exposes_idempotent_replay(
    client: AsyncClient, gym_a: GymContext
):
    preflight = await client.options(
        "/api/expenses",
        headers={
            "Origin": "http://localhost:3000",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "Authorization, Content-Type, Idempotency-Key",
        },
    )
    assert preflight.status_code == 200
    allow_headers = preflight.headers.get("access-control-allow-headers", "").lower()
    assert "idempotency-key" in allow_headers

    key = str(uuid4())
    payload = {"category": "Supplies", "description": "CorsReplay", "amount": 180.0, "date": "2026-11-30"}
    headers = {**gym_a.owner_headers, "Origin": "http://localhost:3000", "Idempotency-Key": key}

    r1 = await client.post("/api/expenses", json=payload, headers=headers)
    assert r1.status_code == 201

    r2 = await client.post("/api/expenses", json=payload, headers=headers)
    assert r2.status_code == 201
    assert r2.headers.get("Idempotent-Replay") == "true"
    assert r2.headers.get("content-type", "").startswith("application/json")
    assert r2.json() == r1.json()
    expose_headers = r2.headers.get("access-control-expose-headers", "").lower()
    assert "idempotent-replay" in expose_headers
