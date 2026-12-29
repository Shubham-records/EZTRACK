"""Tests for PUT /api/proteins/{id} pricing updates and audit logging."""

from decimal import Decimal
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, set_rls_gym
from models import AuditQueue, ProteinStock
from routers.proteins import (
    _apply_protein_update,
    calculate_profit_amount,
    calculate_selling_price,
    recalculate_computed_fields,
)


async def _seed_protein(
    db_session: AsyncSession,
    gym_id: str,
    *,
    name: str = "Test Whey",
    landing: Decimal = Decimal("1000.00"),
    margin: Decimal | None = Decimal("500.00"),
    offer: Decimal | None = Decimal("0.00"),
    selling: Decimal = Decimal("1500.00"),
    mrp: Decimal = Decimal("2000.00"),
    qty: int = 5,
) -> ProteinStock:
    await set_rls_gym(db_session, gym_id)
    p = ProteinStock(
        id=uuid4(),
        gymId=UUID(gym_id),
        ProductName=name,
        Quantity=qty,
        LandingPrice=landing,
        MarginPrice=margin,
        OfferPrice=offer,
        SellingPrice=selling,
        MRPPrice=mrp,
        ProfitAmount=selling - landing,
        StockThreshold=5,
        isDeleted=False,
    )
    db_session.add(p)
    await db_session.commit()
    return p


async def test_put_protein_price_changes_return_200_and_write_audit_rows(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    protein = await _seed_protein(db_session, gym_a.id)

    for payload, expected_field in (
        ({"LandingPrice": 1100}, "LandingPrice"),
        ({"MarginPrice": 600}, "MarginPrice"),
        ({"MRPPrice": 2200}, "MRPPrice"),
    ):
        res = await client.put(
            f"/api/proteins/{protein.id}",
            headers=gym_a.owner_headers,
            json=payload,
        )
        assert res.status_code == 200, res.text

        audit_rows = (
            await db_session.execute(
                select(AuditQueue).order_by(AuditQueue.id.desc())
            )
        ).scalars().all()
        matched = [
            row
            for row in audit_rows
            if row.payload.get("entityType") == "ProteinStock"
            and row.payload.get("entityId") == str(protein.id)
            and row.payload.get("action") == "UPDATE"
            and expected_field in (row.payload.get("changes") or {})
        ]
        assert len(matched) == 1


async def test_put_protein_first_landing_price_preserves_selling_price_and_allows_negative_profit(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    # Unknown purchase price on import: LandingPrice=0, MarginPrice=None, OfferPrice=None.
    protein = await _seed_protein(
        db_session,
        gym_a.id,
        name="Imported Zero Cost",
        landing=Decimal("0.00"),
        margin=None,
        offer=None,
        selling=Decimal("1500.00"),
        qty=0,
    )

    # First LandingPrice above SellingPrice -> SellingPrice stays 1500, negative MarginPrice/ProfitAmount.
    res1 = await client.put(
        f"/api/proteins/{protein.id}",
        headers=gym_a.owner_headers,
        json={"LandingPrice": 1800},
    )
    assert res1.status_code == 200, res1.text
    b1 = res1.json()
    assert b1["SellingPrice"] == 1500.0
    assert b1["MarginPrice"] == -300.0
    assert b1["ProfitAmount"] == -300.0

    # Subsequent edit uses the normal rule: SellingPrice = Landing + Margin - Offer.
    res2 = await client.put(
        f"/api/proteins/{protein.id}",
        headers=gym_a.owner_headers,
        json={"LandingPrice": 2000},
    )
    assert res2.status_code == 200, res2.text
    b2 = res2.json()
    assert b2["SellingPrice"] == 1700.0
    assert b2["MarginPrice"] == -300.0
    assert b2["ProfitAmount"] == -300.0


async def test_put_protein_first_landing_with_offer_and_explicit_price_override(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    p_offer = await _seed_protein(
        db_session,
        gym_a.id,
        name="With Offer",
        landing=Decimal("0.00"),
        margin=None,
        offer=Decimal("100.00"),
        selling=Decimal("2000.00"),
        qty=0,
    )
    res_offer = await client.put(
        f"/api/proteins/{p_offer.id}",
        headers=gym_a.owner_headers,
        json={"LandingPrice": 1500},
    )
    assert res_offer.status_code == 200, res_offer.text
    assert res_offer.json()["SellingPrice"] == 2000.0
    assert res_offer.json()["MarginPrice"] == 600.0

    # Explicit SellingPrice overrides the keep-SellingPrice rule.
    p_explicit = await _seed_protein(
        db_session,
        gym_a.id,
        name="Explicit Selling",
        landing=Decimal("0.00"),
        margin=None,
        offer=None,
        selling=Decimal("2000.00"),
        qty=0,
    )
    res_exp = await client.put(
        f"/api/proteins/{p_explicit.id}",
        headers=gym_a.owner_headers,
        json={"LandingPrice": 1500, "SellingPrice": 2400},
    )
    assert res_exp.status_code == 200, res_exp.text
    assert res_exp.json()["SellingPrice"] == 2400.0
    assert res_exp.json()["ProfitAmount"] == 900.0


async def test_put_protein_margin_only_and_offer_only_recalculate_selling_price(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    # Change only MarginPrice: SellingPrice = 1700 + 600 - 0 = 2300.
    p_margin = await _seed_protein(
        db_session,
        gym_a.id,
        name="Margin Only",
        landing=Decimal("1700.00"),
        margin=Decimal("500.00"),
        offer=Decimal("0.00"),
        selling=Decimal("2200.00"),
    )
    res_margin = await client.put(
        f"/api/proteins/{p_margin.id}",
        headers=gym_a.owner_headers,
        json={"MarginPrice": 600},
    )
    assert res_margin.status_code == 200, res_margin.text
    m_body = res_margin.json()
    assert m_body["MarginPrice"] == 600.0
    assert m_body["SellingPrice"] == 2300.0
    assert m_body["ProfitAmount"] == 600.0

    # Change only OfferPrice: SellingPrice = 1700 + 500 - 150 = 2050.
    p_offer = await _seed_protein(
        db_session,
        gym_a.id,
        name="Offer Only",
        landing=Decimal("1700.00"),
        margin=Decimal("500.00"),
        offer=Decimal("0.00"),
        selling=Decimal("2200.00"),
    )
    res_offer = await client.put(
        f"/api/proteins/{p_offer.id}",
        headers=gym_a.owner_headers,
        json={"OfferPrice": 150},
    )
    assert res_offer.status_code == 200, res_offer.text
    o_body = res_offer.json()
    assert o_body["OfferPrice"] == 150.0
    assert o_body["SellingPrice"] == 2050.0
    assert o_body["ProfitAmount"] == 350.0


async def test_price_helpers_handle_decimal_none_rounding_and_invalid_values():
    assert calculate_selling_price(1800.0, Decimal("500.00"), None) == 2300.0
    assert calculate_selling_price(100.125, Decimal("10.129"), Decimal("0.001")) == 110.25
    assert calculate_profit_amount(2300.0, Decimal("1800.00")) == 500.0
    assert calculate_profit_amount(None, Decimal("100.00")) == -100.0

    for bad in ("invalid", "", True, float("nan"), float("inf")):
        with pytest.raises((ValueError, TypeError)):
            calculate_selling_price(bad, 500, 0)
        with pytest.raises((ValueError, TypeError)):
            calculate_profit_amount(bad, 100)

    # Keep old ProfitAmount when an input is invalid.
    p_bad = SimpleNamespace(
        LandingPrice="invalid",
        SellingPrice=Decimal("2200.00"),
        ProfitAmount=Decimal("500.00"),
    )
    recalculate_computed_fields(p_bad)
    assert p_bad.ProfitAmount == Decimal("500.00")

    # Keep old SellingPrice when an update passes an invalid pricing value.
    p_update = SimpleNamespace(
        id=uuid4(),
        LandingPrice=Decimal("1700.00"),
        MarginPrice=Decimal("500.00"),
        OfferPrice=Decimal("0.00"),
        SellingPrice=Decimal("2200.00"),
        MRPPrice=Decimal("2500.00"),
        ProfitAmount=Decimal("500.00"),
    )
    gym = SimpleNamespace(id=uuid4(), username="owner")
    dummy_db = SimpleNamespace(add=lambda *_args, **_kwargs: None)
    await _apply_protein_update(p_update, {"MarginPrice": "invalid"}, gym, dummy_db)
    assert p_update.SellingPrice == 2200.0
    assert p_update.ProfitAmount == Decimal("500.00")
