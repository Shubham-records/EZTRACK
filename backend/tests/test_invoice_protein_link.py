"""Supplement invoice line items link to ProteinStock; deleting restores stock exactly once."""
from uuid import UUID, uuid4

from httpx import AsyncClient
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, make_csrf_headers
from models import InvoiceLineItem, ProteinStock


async def _product(db: AsyncSession, gym: GymContext, qty: int = 10) -> UUID:
    p = ProteinStock(gymId=UUID(gym.id), ProductName="Whey", Quantity=qty)
    db.add(p)
    await db.commit()
    return p.id


async def _qty(db: AsyncSession, pid: UUID) -> int:
    await db.rollback()
    res = await db.execute(select(ProteinStock.Quantity).where(ProteinStock.id == pid))
    return res.scalar_one()


def _body(items):
    return {"customerName": "Walk-in", "status": "PAID", "paymentMode": "CASH",
            "invoiceType": "Protein", "items": items}


def _item(pid=None, qty=2):
    it = {"description": "Whey", "quantity": qty, "rate": 100, "amount": 100 * qty}
    if pid is not None:
        it["proteinStockId"] = str(pid)
    return it


async def test_linked_item_saves_id(client: AsyncClient, db_session: AsyncSession, gym_a: GymContext):
    pid = await _product(db_session, gym_a)
    r = await client.post("/api/invoices", headers=make_csrf_headers(gym_a.owner_token),
                          json=_body([_item(pid)]))
    assert r.status_code in (200, 201), r.text
    assert r.json()["items"][0]["proteinStockId"] == str(pid)
    res = await db_session.execute(select(InvoiceLineItem.proteinStockId))
    assert res.scalars().all() == [pid]


async def test_other_gyms_product_rejected(client: AsyncClient, db_session: AsyncSession,
                                           gym_a: GymContext, gym_b: GymContext):
    foreign = await _product(db_session, gym_b)
    h = make_csrf_headers(gym_a.owner_token)
    r = await client.post("/api/invoices", headers=h, json=_body([_item(foreign)]))
    assert r.status_code in (400, 404), r.text
    r = await client.post("/api/invoices", headers=h, json=_body([_item(uuid4())]))
    assert r.status_code in (400, 404), r.text


async def test_delete_restores_stock_once(client: AsyncClient, db_session: AsyncSession, gym_a: GymContext):
    pid = await _product(db_session, gym_a, qty=10)
    h = make_csrf_headers(gym_a.owner_token)
    r = await client.post("/api/invoices", headers=h, json=_body([_item(pid, qty=3)]))
    inv_id = r.json()["id"]
    assert await _qty(db_session, pid) == 10  # create does not touch stock (adjust-stock does)
    assert (await client.delete(f"/api/invoices/{inv_id}", headers=h)).status_code == 204
    assert await _qty(db_session, pid) == 13
    assert (await client.delete(f"/api/invoices/{inv_id}", headers=h)).status_code == 204
    assert await _qty(db_session, pid) == 13
    # bulk-delete of an already deleted invoice does not restore again
    r = await client.post("/api/invoices/bulk-delete", headers=h, json={"ids": [inv_id]})
    assert r.status_code == 200
    assert await _qty(db_session, pid) == 13


async def test_bulk_delete_restores_stock(client: AsyncClient, db_session: AsyncSession, gym_a: GymContext):
    pid = await _product(db_session, gym_a, qty=5)
    h = make_csrf_headers(gym_a.owner_token)
    ids = []
    for q in (1, 2):
        r = await client.post("/api/invoices", headers=h, json=_body([_item(pid, qty=q)]))
        ids.append(r.json()["id"])
    r = await client.post("/api/invoices/bulk-delete", headers=h, json={"ids": ids})
    assert r.status_code == 200
    assert await _qty(db_session, pid) == 8
    await client.post("/api/invoices/bulk-delete", headers=h, json={"ids": ids})
    assert await _qty(db_session, pid) == 8


async def test_unlinked_delete_leaves_stock(client: AsyncClient, db_session: AsyncSession, gym_a: GymContext):
    pid = await _product(db_session, gym_a, qty=10)
    h = make_csrf_headers(gym_a.owner_token)
    r = await client.post("/api/invoices", headers=h, json=_body([_item(None)]))
    assert r.json()["items"][0]["proteinStockId"] is None
    assert (await client.delete(f"/api/invoices/{r.json()['id']}", headers=h)).status_code == 204
    assert await _qty(db_session, pid) == 10
