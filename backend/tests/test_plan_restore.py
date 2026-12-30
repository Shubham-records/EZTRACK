"""Regression test: a deleted plan that is added again must show in the price matrix."""

import pytest
from httpx import AsyncClient

from conftest import GymContext


@pytest.mark.parametrize("kind", ["member-matrix", "pt-matrix"])
async def test_deleted_plan_added_again_is_active(client: AsyncClient, gym_a: GymContext, kind: str):
    url = f"/api/settings/pricing/{kind}"
    headers = gym_a.owner_headers

    async def save(matrix):
        resp = await client.post(f"{url}/bulk", headers=headers, json={"matrix": matrix})
        assert resp.status_code == 200, resp.text

    async def load():
        resp = await client.get(url, headers=headers)
        assert resp.status_code == 200, resp.text
        return resp.json()

    await save({"Gold": {"Monthly": 1000, "Yearly": 9000}})
    resp = await client.delete(f"{url}/Gold", headers=headers)
    assert resp.status_code == 200, resp.text
    assert "Gold" not in await load()

    await save({"Gold": {"Monthly": 1200}})
    matrix = await load()
    # Only the duration that was added again shows.
    assert list(matrix["Gold"]) == ["Monthly"]
    assert float(matrix["Gold"]["Monthly"]["price"]) == 1200
