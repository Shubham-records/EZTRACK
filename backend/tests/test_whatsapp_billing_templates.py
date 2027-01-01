"""Tests for migration 020 and for the retired WhatsApp template uses."""

import importlib.util
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from httpx import AsyncClient
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext
from models import WhatsAppApiTemplate, WhatsAppConnection, WhatsAppMessage, WhatsAppStandardTemplate
from routers.whatsapp_templates import DEFAULT_TEMPLATES
from services.whatsapp.fake import FakeProvider
from services.whatsapp.template_rules import ALLOWED_VARIABLES, TEMPLATE_USES, validate_template
from services.whatsapp.worker import run_send_batch
from test_whatsapp_provider import (  # noqa: F401 - reset_fake_provider and sa_headers are fixtures
    _create_and_publish,
    _make_session_factory,
    reset_fake_provider,
    sa_headers,
)

NEW_USES = ["ADMISSION", "RE_ADMISSION", "RENEWAL", "PROTEIN"]
PLAN_USES = ["PLAN_BEFORE", "PLAN_EXPIRY", "PLAN_GRACE"]
RETIRED = ["TEST", "BILL", "BILL_TEXT"]


def _load(filename: str):
    path = Path(__file__).resolve().parent.parent / "alembic" / "versions" / filename
    spec = importlib.util.spec_from_file_location(f"alembic_{path.stem}", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _run(conn, func):
    with Operations.context(MigrationContext.configure(conn)):
        func()


def _rows(conn) -> dict:
    result = conn.execute(text('SELECT * FROM "WhatsAppStandardTemplate"')).mappings().all()
    return {r["name"]: r for r in result}


def _constraint(conn) -> str:
    return conn.execute(
        text("SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'ck_wa_std_tpl_use'")
    ).scalar()


def _to_019(conn):
    """Put the table in the state that migration 019 leaves: old constraint, six drafts."""
    m019 = _load("019_whatsapp_provider.py")
    conn.execute(text('ALTER TABLE "WhatsAppStandardTemplate" DROP CONSTRAINT ck_wa_std_tpl_use'))
    conn.execute(
        text(
            'ALTER TABLE "WhatsAppStandardTemplate" ADD CONSTRAINT ck_wa_std_tpl_use CHECK '
            "(use IN ('TEST', 'BILL', 'BILL_TEXT', 'PLAN_BEFORE', 'PLAN_EXPIRY', 'PLAN_GRACE'))"
        )
    )
    _run(conn, m019.upgrade)


async def _in_rollback(test_engine, func):
    # The schema changes and rows are rolled back, so other tests are not affected.
    async with test_engine.connect() as conn:
        trans = await conn.begin()
        try:
            await conn.run_sync(func)
        finally:
            await trans.rollback()


async def test_migration_020_from_six_drafts_runs_two_times(test_engine):
    m020 = _load("020_whatsapp_billing_templates.py")

    def check(conn):
        _to_019(conn)
        plan_before = {n: r["id"] for n, r in _rows(conn).items() if r["use"] in PLAN_USES}
        assert len(_rows(conn)) == 6

        _run(conn, m020.upgrade)
        _run(conn, m020.upgrade)

        rows = _rows(conn)
        assert sorted(r["use"] for r in rows.values()) == sorted(NEW_USES + PLAN_USES)
        assert {n: r["id"] for n, r in rows.items() if r["use"] in PLAN_USES} == plan_before
        for use, old_type in zip(NEW_USES, ["Admission", "Re-Admission", "Renewal", "Protein"]):
            row = rows[f"ez_{use.lower()}_v1"]
            assert row["body"] == DEFAULT_TEMPLATES[old_type]
            assert (row["version"], row["language"], row["category"]) == (1, "en", "UTILITY")
            assert (row["headerType"], row["isPublished"]) == ("IMAGE", False)
            assert row["variables"] == ["customerName", "gymName"]
            result = validate_template(
                row["body"], row["samples"], category=row["category"],
                name=row["name"], header_type=row["headerType"],
            )
            assert (result.errors, result.warnings) == ([], [])

    await _in_rollback(test_engine, check)


async def test_migration_020_keeps_used_retired_rows_and_round_trips(test_engine):
    m020 = _load("020_whatsapp_billing_templates.py")

    def check(conn):
        _to_019(conn)
        # BILL is published and has an API template. TEST is a draft that has one.
        conn.execute(text('UPDATE "WhatsAppStandardTemplate" SET "isPublished" = true WHERE use = \'BILL\''))
        conn_id = uuid4()
        conn.execute(
            WhatsAppConnection.__table__.insert().values(
                id=conn_id, apiKeyEncrypted="x", apiKeyLast4="1111", phoneNumberId="pn_mig"
            )
        )
        for name in ("ez_bill_v1", "ez_test_v1"):
            conn.execute(
                WhatsAppApiTemplate.__table__.insert().values(
                    id=uuid4(), connectionId=conn_id, standardTemplateId=_rows(conn)[name]["id"]
                )
            )
        kept = {"ez_bill_v1", "ez_test_v1"}
        plans = {f"ez_{u.lower()}_v1" for u in PLAN_USES}
        new = {f"ez_{u.lower()}_v1" for u in NEW_USES}

        _run(conn, m020.upgrade)
        assert set(_rows(conn)) == kept | plans | new

        _run(conn, m020.downgrade)
        assert set(_rows(conn)) == kept | plans
        assert "ADMISSION" not in _constraint(conn)

        _run(conn, m020.upgrade)
        assert set(_rows(conn)) == kept | plans | new
        assert "ADMISSION" in _constraint(conn)

        # A published row of a new use stays, so the old constraint is not restored.
        conn.execute(text('UPDATE "WhatsAppStandardTemplate" SET "isPublished" = true WHERE use = \'PROTEIN\''))
        _run(conn, m020.downgrade)
        assert set(_rows(conn)) == kept | plans | {"ez_protein_v1"}
        assert "ADMISSION" in _constraint(conn)
        _run(conn, m020.upgrade)
        assert set(_rows(conn)) == kept | plans | new

    await _in_rollback(test_engine, check)


async def test_unknown_use_is_still_rejected_by_the_database(db_session: AsyncSession):
    db_session.add(WhatsAppStandardTemplate(use="OTHER", version=1, name="ez_other_v1", body="Hi."))
    with pytest.raises(IntegrityError):
        await db_session.commit()


async def _add_retired_published(db_session: AsyncSession) -> dict[str, str]:
    ids = {}
    for use in RETIRED:
        row = WhatsAppStandardTemplate(
            id=uuid4(), use=use, version=1, name=f"ez_{use.lower()}_v1",
            body="Hi {customerName}, from {gymName}.", variables=["customerName", "gymName"],
            samples={"customerName": "Ana", "gymName": "Core"}, isPublished=True,
        )
        db_session.add(row)
        ids[use] = str(row.id)
    await db_session.commit()
    return ids


async def test_retired_uses_are_hidden_but_stay_in_history(
    client: AsyncClient,
    gym_a: GymContext,
    sa_headers: dict[str, str],
    db_session: AsyncSession,
):
    assert list(TEMPLATE_USES) == NEW_USES + PLAN_USES
    retired_ids = await _add_retired_published(db_session)
    # Publish in reverse order. The lists must still use the fixed order.
    for use in reversed(NEW_USES + PLAN_USES):
        await _create_and_publish(client, sa_headers, use=use)

    for use in RETIRED:
        r = await client.post(
            "/api/superadmin/whatsapp/templates",
            json={"use": use, "body": "Hi {customerName}, ok.", "samples": {"customerName": "A"}},
            headers=sa_headers,
        )
        assert r.status_code == 422

    r_sa = await client.get("/api/superadmin/whatsapp/templates", headers=sa_headers)
    assert [t["use"] for t in r_sa.json()] == NEW_USES + PLAN_USES

    await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": "key_gym_a_1111", "phoneNumberId": "pn_fake_1"},
        headers=gym_a.owner_headers,
    )
    r_owner = await client.get("/api/whatsapp/templates", headers=gym_a.owner_headers)
    assert [t["use"] for t in r_owner.json()] == NEW_USES + PLAN_USES

    r_sub = await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)
    assert [x["use"] for x in r_sub.json()["results"]] == NEW_USES + PLAN_USES

    # An old approved API template of a retired use, with an old message.
    conn = (await db_session.execute(select(WhatsAppConnection))).scalars().first()
    old_api = WhatsAppApiTemplate(
        id=uuid4(), connectionId=conn.id,
        standardTemplateId=UUID(retired_ids["TEST"]), status="APPROVED",
    )
    db_session.add(old_api)
    await db_session.flush()
    db_session.add(
        WhatsAppMessage(
            connectionId=conn.id, gymId=UUID(gym_a.id), apiTemplateId=old_api.id,
            kind="TEST", phone="+919876543210", status="SENT", dedupeKey=f"old-{uuid4()}",
        )
    )
    await db_session.commit()

    r_send = await client.post(
        "/api/whatsapp/test",
        json={"standardTemplateId": retired_ids["TEST"], "phone": "9876543210"},
        headers=gym_a.owner_headers,
    )
    assert r_send.status_code == 404

    r_gyms = await client.get("/api/superadmin/whatsapp/gyms", headers=sa_headers)
    approved = (await client.get("/api/whatsapp/templates", headers=gym_a.owner_headers)).json()
    assert r_gyms.json()[0]["approvedTemplates"] == sum(1 for t in approved if t["status"] == "APPROVED")

    items = (await client.get("/api/whatsapp/messages", headers=gym_a.owner_headers)).json()["items"]
    assert (items[0]["templateUse"], items[0]["templateName"]) == ("TEST", "ez_test_v1")
    one = await client.get(f"/api/whatsapp/messages/{items[0]['id']}", headers=gym_a.owner_headers)
    assert one.json()["templateName"] == "ez_test_v1"


async def test_send_test_fills_every_billing_variable_and_sample_image(
    client: AsyncClient,
    gym_a: GymContext,
    sa_headers: dict[str, str],
    test_engine,
):
    billing = ["planType", "planPeriod", "date", "paymentMode", "branchName"]
    assert set(billing) <= ALLOWED_VARIABLES
    variables = sorted(ALLOWED_VARIABLES)
    body = "Values: " + ", ".join("{%s}" % v for v in variables) + ". End."
    tpl = await _create_and_publish(
        client, sa_headers, use="PROTEIN", body=body,
        samples={v: f"sample {v}" for v in variables}, header_type="IMAGE",
    )
    await client.put(
        "/api/whatsapp/connection",
        json={"apiKey": "good_key_1111", "phoneNumberId": "pn_fake_1"},
        headers=gym_a.owner_headers,
    )
    await client.post("/api/whatsapp/templates/submit", headers=gym_a.owner_headers)
    FakeProvider.set_template_status("waba_fake_1", tpl["name"], "APPROVED")
    await client.post("/api/whatsapp/templates/refresh", headers=gym_a.owner_headers)
    r = await client.post(
        "/api/whatsapp/test",
        json={"standardTemplateId": tpl["id"], "phone": "9876543210"},
        headers=gym_a.owner_headers,
    )
    assert r.status_code == 200, r.text

    assert await run_send_batch(_make_session_factory(test_engine)) == 1
    header, body_part = FakeProvider.sent_messages()[0]["components"]
    assert header["parameters"][0]["image"]["id"].startswith("media_")
    sent = [p["text"] for p in body_part["parameters"]]
    assert sent == [gym_a.gymname if v == "gymName" else f"sample {v}" for v in tpl["variables"]]
