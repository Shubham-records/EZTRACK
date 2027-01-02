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


async def test_edit_to_taken_number_gives_409_and_changes_nothing(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    m1_id = uuid4()
    m2_id = uuid4()
    await set_rls_gym(db_session, gym_a.id)
    db_session.add_all(
        [
            Member(
                id=m1_id,
                gymId=gid,
                Name="Member One",
                MembershipReceiptnumber=1,
                branchId=UUID(gym_a.branch_id),
                status_computed="Active",
                isDeleted=False,
            ),
            Member(
                id=m2_id,
                gymId=gid,
                Name="Member Two",
                MembershipReceiptnumber=2,
                branchId=UUID(gym_a.branch_id),
                status_computed="Active",
                isDeleted=False,
            ),
        ]
    )
    await db_session.commit()

    resp = await client.put(
        f"/api/members/{m2_id}",
        headers=gym_a.owner_headers,
        json={"Name": "Changed Name", "MembershipReceiptnumber": 1},
    )
    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"] == "Client number 1 is already in use."

    db_session.expire_all()
    await set_rls_gym(db_session, gym_a.id)
    saved = (
        await db_session.execute(select(Member).where(Member.id == m2_id))
    ).scalar_one()
    assert saved.Name == "Member Two"
    assert saved.MembershipReceiptnumber == 2


async def test_edit_to_soft_deleted_number_gives_409(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    active_id = uuid4()
    await set_rls_gym(db_session, gym_a.id)
    db_session.add_all(
        [
            Member(
                id=uuid4(),
                gymId=gid,
                Name="Deleted Seven",
                MembershipReceiptnumber=7,
                branchId=UUID(gym_a.branch_id),
                status_computed="Archived",
                isDeleted=True,
            ),
            Member(
                id=active_id,
                gymId=gid,
                Name="Active Eight",
                MembershipReceiptnumber=8,
                branchId=UUID(gym_a.branch_id),
                status_computed="Active",
                isDeleted=False,
            ),
        ]
    )
    await db_session.commit()

    resp = await client.put(
        f"/api/members/{active_id}",
        headers=gym_a.owner_headers,
        json={"MembershipReceiptnumber": 7},
    )
    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"] == "Client number 7 is already in use."

    db_session.expire_all()
    await set_rls_gym(db_session, gym_a.id)
    saved = (
        await db_session.execute(select(Member).where(Member.id == active_id))
    ).scalar_one()
    assert saved.MembershipReceiptnumber == 8


async def test_edit_to_free_number_is_saved(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    member_id = uuid4()
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        Member(
            id=member_id,
            gymId=gid,
            Name="Member Three",
            MembershipReceiptnumber=3,
            branchId=UUID(gym_a.branch_id),
            status_computed="Active",
            isDeleted=False,
        )
    )
    await db_session.commit()

    resp = await client.put(
        f"/api/members/{member_id}",
        headers=gym_a.owner_headers,
        json={"MembershipReceiptnumber": 15},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["MembershipReceiptnumber"] == 15

    db_session.expire_all()
    await set_rls_gym(db_session, gym_a.id)
    saved = (
        await db_session.execute(select(Member).where(Member.id == member_id))
    ).scalar_one()
    assert saved.MembershipReceiptnumber == 15


async def test_edit_with_same_number_gives_200_and_does_not_lock(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    member_id = uuid4()
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        Member(
            id=member_id,
            gymId=gid,
            Name="Member Five",
            MembershipReceiptnumber=5,
            branchId=UUID(gym_a.branch_id),
            status_computed="Active",
            isDeleted=False,
        )
    )
    await db_session.commit()

    resp = await client.put(
        f"/api/members/{member_id}",
        headers=gym_a.owner_headers,
        json={"Name": "Member Five Updated", "MembershipReceiptnumber": 5},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["MembershipReceiptnumber"] == 5
    assert resp.json()["Name"] == "Member Five Updated"

    db_session.expire_all()
    await set_rls_gym(db_session, gym_a.id)
    counter = (
        await db_session.execute(
            select(GymMemberCounter).where(GymMemberCounter.gymId == gid)
        )
    ).scalar_one_or_none()
    assert counter is None


async def test_edit_to_number_of_different_gym_is_permitted(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, gym_b: GymContext
):
    gid_a = UUID(gym_a.id)
    gid_b = UUID(gym_b.id)
    member_a_id = uuid4()

    await set_rls_gym(db_session, gym_b.id)
    db_session.add(
        Member(
            id=uuid4(),
            gymId=gid_b,
            Name="Gym B Member",
            MembershipReceiptnumber=42,
            branchId=UUID(gym_b.branch_id),
            status_computed="Active",
            isDeleted=False,
        )
    )
    await db_session.commit()

    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        Member(
            id=member_a_id,
            gymId=gid_a,
            Name="Gym A Member",
            MembershipReceiptnumber=10,
            branchId=UUID(gym_a.branch_id),
            status_computed="Active",
            isDeleted=False,
        )
    )
    await db_session.commit()

    resp = await client.put(
        f"/api/members/{member_a_id}",
        headers=gym_a.owner_headers,
        json={"MembershipReceiptnumber": 42},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["MembershipReceiptnumber"] == 42


async def test_out_of_range_client_number_gives_4xx_in_create_and_edit(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    member_id = uuid4()
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        Member(
            id=member_id,
            gymId=gid,
            Name="Existing Twelve",
            MembershipReceiptnumber=12,
            branchId=UUID(gym_a.branch_id),
            status_computed="Active",
            isDeleted=False,
        )
    )
    await db_session.commit()

    r_create_large = await client.post(
        "/api/members",
        headers=gym_a.owner_headers,
        json=_member_payload(
            "Too Large",
            MembershipReceiptnumber=9999999999,
            clientNumberTyped=True,
        ),
    )
    assert r_create_large.status_code in (400, 422), r_create_large.text
    assert "Client number is too large." in r_create_large.text

    r_create_neg = await client.post(
        "/api/members",
        headers=gym_a.owner_headers,
        json=_member_payload("Negative", MembershipReceiptnumber=-1, clientNumberTyped=True),
    )
    assert r_create_neg.status_code in (400, 422), r_create_neg.text
    assert "Client number must be 0 or more." in r_create_neg.text

    r_edit_large = await client.put(
        f"/api/members/{member_id}",
        headers=gym_a.owner_headers,
        json={"MembershipReceiptnumber": 9999999999},
    )
    assert r_edit_large.status_code == 422, r_edit_large.text
    assert r_edit_large.json()["detail"] == "Client number is too large."

    r_edit_neg = await client.put(
        f"/api/members/{member_id}",
        headers=gym_a.owner_headers,
        json={"MembershipReceiptnumber": -1},
    )
    assert r_edit_neg.status_code == 422, r_edit_neg.text
    assert r_edit_neg.json()["detail"] == "Client number must be 0 or more."


async def test_largest_number_does_not_block_the_next_admission(
    client: AsyncClient, gym_a: GymContext
):
    async def add(name: str, **extra) -> int:
        r = await client.post(
            "/api/members", headers=gym_a.owner_headers, json=_member_payload(name, **extra)
        )
        assert r.status_code == 201, r.text
        return r.json()["MembershipReceiptnumber"]

    assert await add("Largest", MembershipReceiptnumber=999999999, clientNumberTyped=True) == 999999999
    assert await add("Next") == 1000000000
    # An old app sends the preview number without the flag.
    assert await add("Old App", MembershipReceiptnumber=1000000001) == 1000000001
    assert await add("Old App Large", MembershipReceiptnumber=9999999999) == 1000000002


async def test_edit_values_of_old_rows(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    """The web table sends the full row, so an old number must not block an edit."""
    member_id = uuid4()
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        Member(
            id=member_id,
            gymId=UUID(gym_a.id),
            Name="Old Row",
            MembershipReceiptnumber=-1,
            branchId=UUID(gym_a.branch_id),
            status_computed="Active",
            isDeleted=False,
        )
    )
    await db_session.commit()

    async def edit(**body) -> dict:
        r = await client.put(
            f"/api/members/{member_id}", headers=gym_a.owner_headers, json=body
        )
        assert r.status_code == 200, r.text
        return r.json()

    assert (await edit(Name="New Name", MembershipReceiptnumber=-1))["Name"] == "New Name"
    assert (await edit(MembershipReceiptnumber=6))["MembershipReceiptnumber"] == 6
    assert (await edit(MembershipReceiptnumber=None))["MembershipReceiptnumber"] is None
