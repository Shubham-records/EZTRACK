"""The /health answer shows the commit of the running server."""

import pytest

import main
from core.version import parse_version


@pytest.mark.parametrize(
    "raw, expected",
    [
        ("05cc57c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7", "05cc57c"),
        (None, "local"),
        ("", "local"),
        ("not-a-commit", "local"),
        ("05cc57c<script>", "local"),
        ("05cc57c\n", "local"),
    ],
)
def test_parse_version(raw, expected):
    assert parse_version(raw) == expected


async def test_health_shows_version(client, monkeypatch):
    monkeypatch.setattr(main, "APP_VERSION", "05cc57c")
    response = await client.get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["version"] == "05cc57c"
