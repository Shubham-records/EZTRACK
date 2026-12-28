"""A failed logo upload keeps the old logo. A good upload deletes the old logo after the save."""

import pytest
from fastapi import HTTPException
from httpx import AsyncClient

from conftest import GymContext
from routers import branch_details

PNG = ("logo.png", b"\x89PNG\r\n\x1a\n", "image/png")


@pytest.mark.asyncio
async def test_logo_is_replaced_only_after_a_good_upload(
    client: AsyncClient, gym_a: GymContext, monkeypatch
):
    headers = gym_a.owner_headers
    deleted: list[str] = []
    keys = iter(["logos/first", "logos/second"])

    async def upload_ok(*_args, **_kwargs):
        return next(keys)

    async def upload_fail(*_args, **_kwargs):
        raise HTTPException(status_code=500, detail="Image storage is not available. Please try again.")

    async def signed(key, *_args, **_kwargs):
        return f"https://storage.test/{key}"

    monkeypatch.setattr(branch_details, "delete_image", deleted.append)
    monkeypatch.setattr(branch_details, "async_get_signed_url", signed)
    monkeypatch.setattr(branch_details, "upload_image", upload_ok)

    branches = (await client.get("/api/branch-details/all", headers=headers)).json()
    branch_url = f"/api/branch-details/branch/{branches[0]['id']}/logo"

    first = await client.post("/api/branch-details/logo", headers=headers, files={"file": PNG})
    assert first.status_code == 200, first.text
    assert deleted == []

    monkeypatch.setattr(branch_details, "upload_image", upload_fail)
    for url in ("/api/branch-details/logo", branch_url):
        failed = await client.post(url, headers=headers, files={"file": PNG})
        assert failed.status_code == 500
        assert failed.json()["detail"].startswith("Image storage")
    assert deleted == []
    current = await client.get("/api/branch-details/logo", headers=headers)
    assert current.json()["logoUrl"].endswith("logos/first")

    monkeypatch.setattr(branch_details, "upload_image", upload_ok)
    second = await client.post(branch_url, headers=headers, files={"file": PNG})
    assert second.status_code == 200, second.text
    assert deleted == ["logos/first"]
