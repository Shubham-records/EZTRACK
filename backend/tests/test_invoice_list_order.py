"""Regression test for paginated invoice list ordering on the same day."""

from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, set_rls_gym
from models import Invoice


async def test_invoice_list_orders_same_day_newest_first_across_pages(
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
        inv_id = uuid4()
        ts = created_times[rank]
        db_session.add(
            Invoice(
                id=inv_id,
                gymId=UUID(gym_a.id),
                branchId=UUID(gym_a.branch_id),
                customerName=f"Customer {rank}",
                invoiceDate=same_date,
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

    expected_ids = [id_by_rank[rank] for rank in reversed(range(5))]

    collected_ids: list[str] = []
    page = 1
    while True:
        resp = await client.get(
            "/api/invoices",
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
