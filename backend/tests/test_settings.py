"""Tests for GET /api/settings defaults when a gym has no GymSettings row."""

from uuid import UUID

from httpx import AsyncClient
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext
from models import GymSettings
from schemas.settings import GymSettingsBase


async def test_get_settings_without_row_returns_200_defaults(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await db_session.execute(
        delete(GymSettings).where(GymSettings.gymId == UUID(gym_a.id))
    )
    await db_session.commit()

    resp = await client.get("/api/settings", headers=gym_a.owner_headers)
    assert resp.status_code == 200, resp.text

    body = resp.json()
    assert body["gymId"] == gym_a.id
    assert body["id"]
    assert body["createdAt"]
    assert body["updatedAt"]

    defaults = GymSettingsBase().model_dump()
    for key, expected in defaults.items():
        assert body[key] == expected

    # Confirm GET did not lazily insert a GymSettings row (INIT-FIX-01)
    row = (
        await db_session.execute(
            select(GymSettings).where(GymSettings.gymId == UUID(gym_a.id))
        )
    ).scalars().first()
    assert row is None
