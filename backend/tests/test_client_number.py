"""Tests for new admission client number assignment and conflict handling."""

import asyncio
from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, set_rls_gym
from models import GymMemberCounter, Invoice, Member


def _member_payload(name: str, **extra) -> dict:
    payload = {
        "Name": name,
        "PlanType": "Gold",
        "PlanPeriod": "Monthly",
    }
    payload.update(extra)
    return payload


async def test_no_number_gives_max_plus_one(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        Member(
            id=uuid4(),
            gymId=gid,
            Name="Existing Five",
            MembershipReceiptnumber=5,
            branchId=UUID(gym_a.branch_id),
            status_computed="Active",
            isDeleted=False,
        )
    )
    await db_session.commit()

    r1 = await client.post(
        "/api/members",
        headers=gym_a.owner_headers,
        json=_member_payload("Auto Six"),
    )
    assert r1.status_code == 201, r1.text
    assert r1.json()["MembershipReceiptnumber"] == 6

    # Zero also triggers automatic number assignment.
    r2 = await client.post(
        "/api/members",
        headers=gym_a.owner_headers,
        json=_member_payload("Auto Seven", MembershipReceiptnumber=0),
    )
    assert r2.status_code == 201, r2.text
    assert r2.json()["MembershipReceiptnumber"] == 7


async def test_free_number_is_kept_and_next_follows_it(
    client: AsyncClient, gym_a: GymContext
):
    r1 = await client.post(
        "/api/members",
        headers=gym_a.owner_headers,
        json=_member_payload(
            "Typed Free",
            MembershipReceiptnumber=10,
            clientNumberTyped=True,
        ),
    )
    assert r1.status_code == 201, r1.text
    assert r1.json()["MembershipReceiptnumber"] == 10

    r2 = await client.post(
        "/api/members",
        headers=gym_a.owner_headers,
        json=_member_payload("Follow Eleven"),
    )
    assert r2.status_code == 201, r2.text
    assert r2.json()["MembershipReceiptnumber"] == 11


async def test_taken_number_without_flag_gives_201_and_links_invoice(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        Member(
            id=uuid4(),
            gymId=gid,
            Name="First Member",
            MembershipReceiptnumber=1,
            branchId=UUID(gym_a.branch_id),
            status_computed="Active",
            isDeleted=False,
        )
    )
    await db_session.commit()

    resp = await client.post(
        "/api/members",
        headers=gym_a.owner_headers,
        json=_member_payload(
            "Second Member",
            MembershipReceiptnumber=1,
            clientNumberTyped=False,
            LastPaymentAmount=1000.0,
            paidAmount=1000.0,
            paymentMode="CASH",
        ),
    )
    assert resp.status_code == 201, resp.text
    body = resp.json()
    assert body["MembershipReceiptnumber"] == 2
    assert body["createdInvoiceId"]

    db_session.expire_all()
    await set_rls_gym(db_session, gym_a.id)
    invoice = (
        await db_session.execute(
            select(Invoice).where(Invoice.id == UUID(body["createdInvoiceId"]))
        )
    ).scalar_one()
    assert invoice.memberId == UUID(body["id"])


async def test_taken_number_with_flag_gives_409_and_saves_nothing(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        Member(
            id=uuid4(),
            gymId=gid,
            Name="First Member",
            MembershipReceiptnumber=1,
            branchId=UUID(gym_a.branch_id),
            status_computed="Active",
            isDeleted=False,
        )
    )
    await db_session.commit()

    resp = await client.post(
        "/api/members",
        headers=gym_a.owner_headers,
        json=_member_payload(
            "Conflict Member",
            MembershipReceiptnumber=1,
            clientNumberTyped=True,
            LastPaymentAmount=1000.0,
            paidAmount=1000.0,
            paymentMode="CASH",
        ),
    )
    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"] == "Client number 1 is already in use."

    db_session.expire_all()
    await set_rls_gym(db_session, gym_a.id)
    member_count = await db_session.scalar(
        select(func.count(Member.id)).where(Member.gymId == gid)
    )
    invoice_count = await db_session.scalar(
        select(func.count(Invoice.id)).where(Invoice.gymId == gid)
    )
    assert member_count == 1
    assert invoice_count == 0


async def test_soft_deleted_member_number_counts_as_taken(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        Member(
            id=uuid4(),
            gymId=gid,
            Name="Deleted Seven",
            MembershipReceiptnumber=7,
            branchId=UUID(gym_a.branch_id),
            status_computed="Archived",
            isDeleted=True,
        )
    )
    await db_session.commit()

    r_typed = await client.post(
        "/api/members",
        headers=gym_a.owner_headers,
        json=_member_payload(
            "Typed Seven",
            MembershipReceiptnumber=7,
            clientNumberTyped=True,
        ),
    )
    assert r_typed.status_code == 409, r_typed.text
    assert r_typed.json()["detail"] == "Client number 7 is already in use."

    r_auto = await client.post(
        "/api/members",
        headers=gym_a.owner_headers,
        json=_member_payload(
            "Auto Eight",
            MembershipReceiptnumber=7,
            clientNumberTyped=False,
        ),
    )
    assert r_auto.status_code == 201, r_auto.text
    assert r_auto.json()["MembershipReceiptnumber"] == 8


async def test_parallel_saves_with_same_number_both_succeed_with_different_numbers(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(GymMemberCounter(gymId=gid, nextSeq=1))
    await db_session.commit()

    # Hold the counter row, so that both saves are open at the same time.
    await set_rls_gym(db_session, gym_a.id)
    await db_session.execute(
        select(GymMemberCounter).where(GymMemberCounter.gymId == gid).with_for_update()
    )
    saves = [
        asyncio.create_task(
            client.post(
                "/api/members",
                headers=gym_a.owner_headers,
                json=_member_payload(name, MembershipReceiptnumber=5),
            )
        )
        for name in ("Parallel One", "Parallel Two")
    ]
    done, _ = await asyncio.wait(saves, timeout=3)
    await db_session.commit()
    replies = await asyncio.gather(*saves)
    assert not done, "A save did not wait for the counter row."

    assert [r.status_code for r in replies] == [201, 201], [r.text for r in replies]
    assert {r.json()["MembershipReceiptnumber"] for r in replies} == {5, 6}


async def test_counter_behind_the_highest_number(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    """An import can add high numbers and does not move the counter."""
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(GymMemberCounter(gymId=gid, nextSeq=2))
    db_session.add(
        Member(
            id=uuid4(),
            gymId=gid,
            Name="Imported Nine",
            MembershipReceiptnumber=9,
            branchId=UUID(gym_a.branch_id),
            status_computed="Active",
            isDeleted=False,
        )
    )
    await db_session.commit()

    r = await client.post(
        "/api/members",
        headers=gym_a.owner_headers,
        json=_member_payload("Auto Ten", MembershipReceiptnumber=9),
    )
    assert r.status_code == 201, r.text
    assert r.json()["MembershipReceiptnumber"] == 10


async def test_same_number_in_two_gyms_is_permitted(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    ra = await client.post(
        "/api/members",
        headers=gym_a.owner_headers,
        json=_member_payload(
            "Gym A Member",
            MembershipReceiptnumber=42,
            clientNumberTyped=True,
        ),
    )
    rb = await client.post(
        "/api/members",
        headers=gym_b.owner_headers,
        json=_member_payload(
            "Gym B Member",
            MembershipReceiptnumber=42,
            clientNumberTyped=True,
        ),
    )
    assert ra.status_code == 201, ra.text
    assert rb.status_code == 201, rb.text
    assert ra.json()["MembershipReceiptnumber"] == 42
    assert rb.json()["MembershipReceiptnumber"] == 42


async def test_preview_does_not_move_counter(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)

    p1 = await client.get("/api/members/generate-client-number", headers=gym_a.owner_headers)
    p2 = await client.get("/api/members/generate-client-number", headers=gym_a.owner_headers)
    assert p1.status_code == 200
    assert p2.status_code == 200
    assert p1.json()["clientNumber"] == 1
    assert p2.json()["clientNumber"] == 1

    await set_rls_gym(db_session, gym_a.id)
    counter_before = (
        await db_session.execute(
            select(GymMemberCounter).where(GymMemberCounter.gymId == gid)
        )
    ).scalar_one_or_none()
    assert counter_before is None

    c1 = await client.post(
        "/api/members",
        headers=gym_a.owner_headers,
        json=_member_payload("Member One"),
    )
    assert c1.status_code == 201, c1.text
    assert c1.json()["MembershipReceiptnumber"] == 1

    p3 = await client.get("/api/members/generate-client-number", headers=gym_a.owner_headers)
    p4 = await client.get("/api/members/generate-client-number", headers=gym_a.owner_headers)
    assert p3.status_code == 200
    assert p4.status_code == 200
    assert p3.json()["clientNumber"] == 2
    assert p4.json()["clientNumber"] == 2

    db_session.expire_all()
    await set_rls_gym(db_session, gym_a.id)
    counter_after = (
        await db_session.execute(
            select(GymMemberCounter).where(GymMemberCounter.gymId == gid)
        )
    ).scalar_one()
    assert counter_after.nextSeq == 2

    c2 = await client.post(
        "/api/members",
        headers=gym_a.owner_headers,
        json=_member_payload("Member Two"),
    )
    assert c2.status_code == 201, c2.text
    assert c2.json()["MembershipReceiptnumber"] == 2
