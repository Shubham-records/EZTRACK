"""CSRF middleware tests (cookie-auth enforcement vs pure Bearer exemptions)."""

import pytest
from httpx import AsyncClient

from conftest import GymContext
from core.csrf import generate_csrf_token

_EXPENSE_PAYLOAD = {
    "category": "Rent",
    "description": "CSRF test expense",
    "amount": 100.0,
    "date": "2026-01-15",
    "paymentMode": "CASH",
}


async def test_cookie_auth_mutation_without_csrf_header_returns_403(
    client: AsyncClient, gym_a: GymContext
):
    csrf = generate_csrf_token(gym_a.owner_token)
    resp = await client.post(
        "/api/expenses",
        headers={"Cookie": f"access_token={gym_a.owner_token}; csrf_token={csrf}"},
        json=_EXPENSE_PAYLOAD,
    )
    assert resp.status_code == 403


async def test_cookie_auth_mutation_with_mismatched_csrf_header_returns_403(
    client: AsyncClient, gym_a: GymContext
):
    csrf = generate_csrf_token(gym_a.owner_token)
    resp = await client.post(
        "/api/expenses",
        headers={
            "Cookie": f"access_token={gym_a.owner_token}; csrf_token={csrf}",
            "X-CSRF-Token": "wrong-csrf-token",
        },
        json=_EXPENSE_PAYLOAD,
    )
    assert resp.status_code == 403


async def test_cookie_auth_plus_bearer_without_csrf_still_returns_403(
    client: AsyncClient, gym_a: GymContext
):
    csrf = generate_csrf_token(gym_a.owner_token)
    resp = await client.post(
        "/api/expenses",
        headers={
            "Authorization": f"Bearer {gym_a.owner_token}",
            "Cookie": f"access_token={gym_a.owner_token}; csrf_token={csrf}",
        },
        json=_EXPENSE_PAYLOAD,
    )
    assert resp.status_code == 403


async def test_cookie_auth_mutation_with_valid_csrf_header_succeeds(
    client: AsyncClient, gym_a: GymContext
):
    csrf = generate_csrf_token(gym_a.owner_token)
    resp = await client.post(
        "/api/expenses",
        headers={
            "Cookie": f"access_token={gym_a.owner_token}; csrf_token={csrf}",
            "X-CSRF-Token": csrf,
        },
        json=_EXPENSE_PAYLOAD,
    )
    assert resp.status_code == 201


async def test_pure_bearer_mutation_without_cookies_not_403(
    client: AsyncClient, gym_a: GymContext
):
    client.cookies.clear()
    resp = await client.post(
        "/api/expenses",
        headers={"Authorization": f"Bearer {gym_a.owner_token}"},
        json=_EXPENSE_PAYLOAD,
    )
    assert resp.status_code != 403
    assert resp.status_code == 201
