"""Regression tests for pending balance and expense list ordering."""

from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, set_rls_gym
from models import Expense, Invoice


async def _seed_pending_invoices(
    db_session: AsyncSession,
    gym_a: GymContext,
    due_date: date,
    count: int,
    insert_order: list[int] | None = None,
) -> dict[int, str]:
    """Insert unpaid invoices with distinct createdAt timestamps."""
    base_time = datetime(2026, 5, 10, 9, 0, 0, tzinfo=timezone.utc)
    order = insert_order if insert_order is not None else list(range(count))

    await set_rls_gym(db_session, gym_a.id)
    id_by_rank: dict[int, str] = {}
    for rank in order:
        inv_id = uuid4()
        ts = base_time + timedelta(minutes=rank)
        db_session.add(
            Invoice(
                id=inv_id,
                gymId=UUID(gym_a.id),
                branchId=UUID(gym_a.branch_id),
                customerName=f"Customer {rank}",
                invoiceDate=due_date,
                dueDate=due_date,
                subTotal=Decimal("100.00"),
                tax=Decimal("0.00"),
                discount=Decimal("0.00"),
                total=Decimal("100.00"),
                paidAmount=Decimal("0.00"),
                status="PENDING",
                paymentMode="CASH",
                isDeleted=False,
                createdAt=ts,
                updatedAt=ts,
            )
        )
        await db_session.flush()
        id_by_rank[rank] = str(inv_id)
    await db_session.commit()
    return id_by_rank


async def test_pending_balances_order_same_due_date_across_pages(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
):
    same_due_date = date(2026, 5, 20)
    # Insert out of createdAt order to test SQL sorting.
    id_by_rank = await _seed_pending_invoices(
        db_session,
        gym_a,
        same_due_date,
        count=5,
        insert_order=[2, 0, 4, 1, 3],
    )
    expected_ids = [id_by_rank[rank] for rank in range(5)]

    collected_ids: list[str] = []
    page = 1
    while True:
        resp = await client.get(
            "/api/invoices/pending",
            headers=gym_a.owner_headers,
            params={"page": page, "page_size": 2},
        )
        assert resp.status_code == 200, resp.text
        rows = resp.json()
        assert isinstance(rows, list)
        collected_ids.extend(item["id"] for item in rows)
        if len(rows) < 2:
            break
        page += 1

    assert len(collected_ids) == len(expected_ids)
    assert len(set(collected_ids)) == len(expected_ids)
    assert set(collected_ids) == set(expected_ids)
    assert collected_ids == expected_ids


async def test_overdue_balances_order_same_due_date_across_pages(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
):
    past_due_date = date.today() - timedelta(days=7)
    # Insert out of createdAt order to test SQL sorting.
    id_by_rank = await _seed_pending_invoices(
        db_session,
        gym_a,
        past_due_date,
        count=5,
        insert_order=[2, 0, 4, 1, 3],
    )
    expected_ids = [id_by_rank[rank] for rank in range(5)]

    collected_ids: list[str] = []
    page = 1
    while True:
        resp = await client.get(
            "/api/invoices/pending/overdue",
            headers=gym_a.owner_headers,
            params={"page": page, "page_size": 2},
        )
        assert resp.status_code == 200, resp.text
        rows = resp.json()
        assert isinstance(rows, list)
        collected_ids.extend(item["id"] for item in rows)
        if len(rows) < 2:
            break
        page += 1

    assert len(collected_ids) == len(expected_ids)
    assert len(set(collected_ids)) == len(expected_ids)
    assert set(collected_ids) == set(expected_ids)
    assert collected_ids == expected_ids


async def test_pending_balances_default_page_size_returns_all_60(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
):
    id_by_rank = await _seed_pending_invoices(
        db_session,
        gym_a,
        date(2026, 6, 1),
        count=60,
    )
    expected_ids = set(id_by_rank.values())

    resp = await client.get(
        "/api/invoices/pending",
        headers=gym_a.owner_headers,
    )
    assert resp.status_code == 200, resp.text
    rows = resp.json()
    assert isinstance(rows, list)
    returned_ids = [item["id"] for item in rows]
    assert len(returned_ids) == 60
    assert len(set(returned_ids)) == 60
    assert set(returned_ids) == expected_ids


async def test_expense_list_orders_same_date_newest_first_across_pages(
    client: AsyncClient,
    db_session: AsyncSession,
    gym_a: GymContext,
):
    same_date = date(2026, 5, 10)
    base_time = datetime(2026, 5, 10, 9, 0, 0, tzinfo=timezone.utc)
    # Build timestamps from oldest (0) to newest (4).
    created_times = [base_time + timedelta(hours=i) for i in range(5)]
    # Insert out of createdAt order to verify explicit SQL sorting.
    insert_order = [2, 0, 4, 1, 3]

    await set_rls_gym(db_session, gym_a.id)
    id_by_rank: dict[int, str] = {}
    for rank in insert_order:
        exp_id = uuid4()
        ts = created_times[rank]
        db_session.add(
            Expense(
                id=exp_id,
                gymId=UUID(gym_a.id),
                branchId=UUID(gym_a.branch_id),
                category="Utilities",
                description=f"Expense {rank}",
                amount=Decimal("50.00"),
                date=same_date,
                paymentMode="CASH",
                entryType="EXPENSE",
                isDeleted=False,
                createdAt=ts,
                updatedAt=ts,
            )
        )
        await db_session.flush()
        id_by_rank[rank] = str(exp_id)
    await db_session.commit()

    expected_ids = [id_by_rank[rank] for rank in reversed(range(5))]

    collected_ids: list[str] = []
    page = 1
    while True:
        resp = await client.get(
            "/api/expenses",
            headers=gym_a.owner_headers,
            params={"page": page, "page_size": 2},
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["total"] == 5
        assert body["page"] == page
        assert body["pageSize"] == 2
        assert body["totalPages"] == 3
        collected_ids.extend(item["id"] for item in body["data"])
        if page >= body["totalPages"]:
            break
        page += 1

    assert len(collected_ids) == len(expected_ids)
    assert len(set(collected_ids)) == len(expected_ids)
    assert set(collected_ids) == set(expected_ids)
    assert collected_ids == expected_ids
