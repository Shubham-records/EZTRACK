"""Tests for PUT /api/members/{id} update path."""

from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, make_csrf_headers, set_rls_gym
from models import Member


async def test_put_member_returns_200_and_changed_field(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    gid = UUID(gym_a.id)
    member_id = uuid4()
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        Member(
            id=member_id,
            gymId=gid,
            Name="Original Member",
            MembershipReceiptnumber=1001,
            Mobile="+919876543210",
            Address="Old Address",
            branchId=UUID(gym_a.branch_id),
            status_computed="Active",
            isDeleted=False,
        )
    )
    await db_session.commit()

    resp = await client.put(
        f"/api/members/{member_id}",
        headers=make_csrf_headers(gym_a.owner_token),
        json={"Address": "42 Updated Street", "Name": "Updated Member"},
    )
    assert resp.status_code == 200, resp.text

    body = resp.json()
    assert body["id"] == str(member_id)
    assert body["Address"] == "42 Updated Street"
    assert body["Name"] == "Updated Member"
    assert body["updatedAt"]

    db_session.expire_all()
    refreshed = (
        await db_session.execute(select(Member).where(Member.id == member_id))
    ).scalar_one()
    assert refreshed.Address == "42 Updated Street"
    assert refreshed.Name == "Updated Member"


async def test_member_search_not_served_from_unfiltered_list_cache(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    """A cached unfiltered page must not be returned for a search."""
    gid = UUID(gym_a.id)
    await set_rls_gym(db_session, gym_a.id)
    for i, name in enumerate(["Alpha Searchable", "Beta Other", "Gamma Other"]):
        db_session.add(
            Member(
                id=uuid4(),
                gymId=gid,
                Name=name,
                MembershipReceiptnumber=2000 + i,
                Mobile=f"+91987650000{i}",
                branchId=UUID(gym_a.branch_id),
                status_computed="Active",
                isDeleted=False,
            )
        )
    await db_session.commit()
    headers = {"Authorization": f"Bearer {gym_a.owner_token}"}

    # Warm the list cache with the unfiltered page.
    full = await client.get("/api/members/?page=1&page_size=25", headers=headers)
    assert full.status_code == 200, full.text
    assert len(full.json()["data"]) == 3

    found = await client.get("/api/members/?page=1&page_size=25&search=Alpha", headers=headers)
    assert found.status_code == 200, found.text
    assert [m["Name"] for m in found.json()["data"]] == ["Alpha Searchable"]

    none = await client.get("/api/members/?page=1&page_size=25&search=zzzz", headers=headers)
    assert none.json()["data"] == []

    # Archived list must not reuse the live list's cache entry either.
    archived = await client.get(
        "/api/members/?page=1&page_size=25&show_deleted=true", headers=headers
    )
    assert archived.json()["data"] == []
