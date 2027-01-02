"""Backend tests for Khata and supplement migration parsers, templates, preview, import, and undo."""

from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
import io
import json
from pathlib import Path
import time
from uuid import UUID, uuid4
import zipfile

import openpyxl
import pytest
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import GymContext, set_rls_gym
from models import (
    Expense,
    Invoice,
    InvoiceLineItem,
    KhataCustomer,
    KhataEntry,
    KhataSale,
    KhataSaleItem,
    MigrationJob,
    PaymentEvent,
    ProteinLot,
    ProteinStock,
)
from schemas.khata import today_ist
import schemas.khata as khata_schema
import services.khata_import.importer as importer_mod
from services.khata_import.parsers import ParseError, align_items_to_bills, parse_step_file
from services.khata_import.templates import VALID_STEPS, build_template_xlsx

FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures" / "khata_import"


def _load_expected() -> dict:
    return json.loads((FIXTURES_DIR / "expected.json").read_text(encoding="utf-8"))


def _make_xlsx_bytes(sheet_name: str, headers: list[str], rows: list[list]) -> bytes:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = sheet_name
    ws.append(headers)
    for r in rows:
        ws.append(r)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _fill_template_bytes(step: str, extra_rows: list[list], keep_examples: bool = True) -> bytes:
    tpl_bytes = build_template_xlsx(step)
    wb = openpyxl.load_workbook(io.BytesIO(tpl_bytes))
    ws = wb.worksheets[0]
    if not keep_examples:
        ws.delete_rows(2, 2)
    for r in extra_rows:
        ws.append(r)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


async def _create_draft(client: AsyncClient, headers: dict) -> str:
    res = await client.post("/api/migration/jobs", headers=headers, json={"category": "supplement"})
    assert res.status_code in (200, 201), res.text
    return res.json()["id"]


async def _upload_step(
    client: AsyncClient, headers: dict, job_id: str, step: str, data: bytes, filename: str = "upload.xlsx"
):
    return await client.post(
        f"/api/migration/jobs/{job_id}/steps/{step}",
        headers=headers,
        files={"file": (filename, data, "application/octet-stream")},
    )


def _make_sales_export_xlsx_bytes(sr_rows: list[list], si_rows: list[list]) -> bytes:
    wb = openpyxl.Workbook()
    sr = wb.active
    sr.title = "Sales Report"
    sr.append(["S.No", "Date", "Party name", "Party Phone No.", "Inv No.", "Txn Type", "Due Date", "Status", "Total", "Received", "Bal"])
    for r in sr_rows:
        sr.append(r)
    si = wb.create_sheet("Sale Items")
    si.append(["S.No", "Item Name", "HSN/SAC Code", "Quantity", "Unit", "Price/Unit", "Discount", "Tax", "Amount"])
    for r in si_rows:
        si.append(r)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _build_minimal_pdf(pages_ops: list[list[tuple[float, float, str]]]) -> bytes:
    """Build a minimal valid PDF 1.4 with Type1 Helvetica text placements."""
    objs: list[bytes] = []
    kids = " ".join(f"{4 + 2 * i} 0 R" for i in range(len(pages_ops)))
    objs.append(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
    objs.append(f"2 0 obj\n<< /Type /Pages /Kids [{kids}] /Count {len(pages_ops)} >>\nendobj\n".encode("ascii"))
    objs.append(b"3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n")

    for i, ops in enumerate(pages_ops):
        page_id = 4 + 2 * i
        content_id = 5 + 2 * i
        stream_lines = []
        for x, top, txt in ops:
            esc = txt.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            y = 792.0 - top - 8.0
            stream_lines.append(f"BT /F1 10 Tf 1 0 0 1 {x:.2f} {y:.2f} Tm ({esc}) Tj ET")
        stream_bytes = "\n".join(stream_lines).encode("latin-1")
        objs.append(
            f"{page_id} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            f"/Resources << /Font << /F1 3 0 R >> >> /Contents {content_id} 0 R >>\nendobj\n".encode("ascii")
        )
        objs.append(
            f"{content_id} 0 obj\n<< /Length {len(stream_bytes)} >>\nstream\n".encode("ascii")
            + stream_bytes
            + b"\nendstream\nendobj\n"
        )

    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objs:
        offsets.append(len(out))
        out.extend(obj)
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("ascii"))
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    out.extend(f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii"))
    return bytes(out)


def test_parsers_on_fixtures():
    exp = _load_expected()

    cust_pdf = FIXTURES_DIR / "sample_customers.pdf"
    tx_pdf = FIXTURES_DIR / "sample_transactions.pdf"
    sales_xls = FIXTURES_DIR / "sample_sales.xls"
    stock_xlsx = FIXTURES_DIR / "sample_stock.xlsx"
    assert cust_pdf.exists(), f"Missing fixture: {cust_pdf}"
    assert tx_pdf.exists(), f"Missing fixture: {tx_pdf}"
    assert sales_xls.exists(), f"Missing fixture: {sales_xls}"
    assert stock_xlsx.exists(), f"Missing fixture: {stock_xlsx}"

    c = parse_step_file("customers", cust_pdf.read_bytes())
    assert c["totals"]["count"] == exp["customers"]["count"]
    assert c["totals"]["withPhone"] == exp["customers"]["withPhone"]
    assert c["totals"]["withoutPhone"] == exp["customers"]["withoutPhone"]
    assert c["totals"]["youGetTotal"] == exp["customers"]["youGetTotal"]
    assert c["totals"]["youGiveTotal"] == exp["customers"]["youGiveTotal"]
    ravi = [r for r in c["rows"] if "Ravi" in r["name"]][0]
    assert ravi["name"] == exp["customers"]["raviName"]

    t = parse_step_file("transactions", tx_pdf.read_bytes())
    assert t["totals"]["entries"] == exp["transactions"]["entries"]
    assert t["totals"]["gaveTotal"] == exp["transactions"]["gaveTotal"]
    assert t["totals"]["gotTotal"] == exp["transactions"]["gotTotal"]
    assert t["totals"]["firstDate"] == exp["transactions"]["firstDate"]
    assert t["totals"]["lastDate"] == exp["transactions"]["lastDate"]

    s = parse_step_file("sales", sales_xls.read_bytes())
    assert s["totals"]["bills"] == exp["sales"]["bills"]
    assert s["totals"]["billTotal"] == exp["sales"]["billTotal"]
    assert s["totals"]["receivedTotal"] == exp["sales"]["receivedTotal"]
    assert s["totals"]["unpaidTotal"] == exp["sales"]["unpaidTotal"]
    assert s["totals"]["itemLines"] == exp["sales"]["itemLines"]
    assert s["totals"]["itemSum"] == exp["sales"]["itemSum"]
    suffixed = [b["billNumber"] for b in s["rows"] if b["billNumber"] and not b["billNumber"].isdigit()]
    assert suffixed == exp["sales"]["suffixedBillNumbers"]

    st = parse_step_file("stock", stock_xlsx.read_bytes())
    assert st["totals"]["count"] == exp["stock"]["count"]
    assert st["totals"]["qtyZero"] == exp["stock"]["qtyZero"]
    assert st["totals"]["qtySum"] == exp["stock"]["qtySum"]
    assert st["totals"]["saleValueSum"] == exp["stock"]["saleValueSum"]
    assert st["totals"]["purchaseValueSum"] == exp["stock"]["purchaseValueSum"]
    assert st["rows"][0]["name"] == exp["stock"]["firstItemName"]
    assert st["rows"][3]["purchasePrice"] == "210.00"


def test_dp_alignment_statuses_and_scale():
    bills = [
        {"billKey": "b-1", "total": "100.00"},
        {"billKey": "b-2", "total": "200.00"},
        {"billKey": "b-3", "total": "500.00"},
    ]
    items = [
        {"name": "I1", "quantity": "1.00", "price": "100.00", "amount": "100.00"},
        {"name": "I2", "quantity": "1.00", "price": "220.00", "amount": "220.00"},
        {"name": "I3", "quantity": "1.00", "price": "300.00", "amount": "300.00"},
    ]
    out, _ = align_items_to_bills(bills, items)
    assert [b["matchStatus"] for b in out] == ["ok", "discount", "no_fit"]

    # Ambiguous case: 2 bills (total 100 each), 3 items [100, 50, 100] -> discount 50 can sit on bill 1 or bill 2.
    amb_bills = [
        {"billKey": "b-1", "total": "100.00"},
        {"billKey": "b-2", "total": "100.00"},
    ]
    amb_items = [
        {"name": "A", "quantity": "1.00", "price": "100.00", "amount": "100.00"},
        {"name": "B", "quantity": "1.00", "price": "50.00", "amount": "50.00"},
        {"name": "C", "quantity": "1.00", "price": "100.00", "amount": "100.00"},
    ]
    amb_out, _ = align_items_to_bills(amb_bills, amb_items)
    assert amb_out[0]["matchStatus"] == "ambiguous"
    assert amb_out[1]["matchStatus"] == "ambiguous"


async def test_templates_round_trip_skips_example_rows(client: AsyncClient, gym_a: GymContext):
    for step in VALID_STEPS:
        dl = await client.get(f"/api/migration/templates/{step}", headers=gym_a.owner_headers)
        assert dl.status_code == 200
        wb = openpyxl.load_workbook(io.BytesIO(dl.content))
        assert "How to fill" in wb.sheetnames

    # Leave the 2 example rows in each template and add 1 real row.
    c_bytes = _fill_template_bytes("customers", [["User One", "9111111111"]], keep_examples=True)
    assert len(parse_step_file("customers", c_bytes)["rows"]) == 1

    st_bytes = _fill_template_bytes("stock", [["Whey Gold", 2.5, 3000, 2200]], keep_examples=True)
    st_parsed = parse_step_file("stock", st_bytes)
    assert len(st_parsed["rows"]) == 1
    assert st_parsed["rows"][0]["quantity"] == 2
    assert len(st_parsed["warnings"]) == 1

    sa_bytes = _fill_template_bytes(
        "sales",
        [["B-10", "20/12/2026", "User One", "9111111111", "Whey Gold", 1, 3000, 3000, 3000, "CASH"]],
        keep_examples=True,
    )
    sa_parsed = parse_step_file("sales", sa_bytes)
    assert len(sa_parsed["rows"]) == 1
    assert sa_parsed["rows"][0]["saleDate"] == "2026-12-20"

    tx_bytes = _fill_template_bytes(
        "transactions",
        [["20/12/2026", "User One", "9111111111", 500, "", "Credit note"]],
        keep_examples=True,
    )
    tx_parsed = parse_step_file("transactions", tx_bytes)
    assert len(tx_parsed["rows"]) == 1
    assert tx_parsed["rows"][0]["date"] == "2026-12-20"


async def test_wrong_step_and_broken_empty_files_return_422(client: AsyncClient, gym_a: GymContext):
    job_id = await _create_draft(client, gym_a.owner_headers)

    # Wrong step: stock file uploaded to customers step.
    st_bytes = _fill_template_bytes("stock", [["Whey", 3, 1500, 1000]], keep_examples=False)
    wrong = await _upload_step(client, gym_a.owner_headers, job_id, "customers", st_bytes, "stock.xlsx")
    assert wrong.status_code == 422
    assert "stock" in wrong.json()["detail"].lower()

    # Wrong step with mismatched extension (.pdf name holding xlsx content): detected by content.
    wrong_name = await _upload_step(client, gym_a.owner_headers, job_id, "transactions", st_bytes, "report.pdf")
    assert wrong_name.status_code == 422

    # Empty file.
    empty_res = await _upload_step(client, gym_a.owner_headers, job_id, "customers", b"", "empty.xlsx")
    assert empty_res.status_code == 422

    # Broken bytes.
    broken_res = await _upload_step(client, gym_a.owner_headers, job_id, "customers", b"not-a-pdf-or-xlsx", "bad.pdf")
    assert broken_res.status_code == 422

    # Broken zip masquerading as xlsx.
    bad_zip = io.BytesIO()
    with zipfile.ZipFile(bad_zip, "w") as zf:
        zf.writestr("random.txt", "hello")
    zip_res = await _upload_step(client, gym_a.owner_headers, job_id, "stock", bad_zip.getvalue(), "bad.xlsx")
    assert zip_res.status_code == 422

    # Member category returns 400 Coming soon.
    mem_res = await client.post("/api/migration/jobs", headers=gym_a.owner_headers, json={"category": "member"})
    assert mem_res.status_code == 400
    assert "Coming soon" in mem_res.json()["detail"]


async def test_balance_check_blocks_import_on_mismatch(client: AsyncClient, gym_a: GymContext):
    cust_pdf = FIXTURES_DIR / "sample_customers.pdf"
    tx_pdf = FIXTURES_DIR / "sample_transactions.pdf"
    assert cust_pdf.exists() and tx_pdf.exists()

    job_id = await _create_draft(client, gym_a.owner_headers)
    r1 = await _upload_step(client, gym_a.owner_headers, job_id, "customers", cust_pdf.read_bytes(), "cust.pdf")
    assert r1.status_code == 200, r1.text
    r2 = await _upload_step(client, gym_a.owner_headers, job_id, "transactions", tx_pdf.read_bytes(), "tx.pdf")
    assert r2.status_code == 200, r2.text

    prev = await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)
    assert prev.status_code == 200
    body = prev.json()
    assert body["canImport"] is False
    assert body["balanceMismatchCount"] > 0

    imp = await client.post(f"/api/migration/jobs/{job_id}/import", headers=gym_a.owner_headers)
    assert imp.status_code == 409


async def test_balance_check_blocks_on_step_mismatch_and_draft_delete(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    job_id = await _create_draft(client, gym_a.owner_headers)
    tx_bytes = _fill_template_bytes(
        "transactions",
        [["10/12/2026", "Mismatch User", "9500000001", 1000, "", "Credit"]],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "transactions", tx_bytes)).status_code == 200

    # Set customers step with a different balance (500.00 vs 1000.00 in transactions).
    await set_rls_gym(db_session, gym_a.id)
    job = (
        await db_session.execute(select(MigrationJob).where(MigrationJob.id == UUID(job_id)))
    ).scalars().first()
    steps = dict(job.steps or {})
    steps["customers"] = {
        "format": "pdf",
        "rows": [
            {
                "rowIndex": 1,
                "name": "Mismatch User",
                "phone": "+919500000001",
                "amount": "500.00",
                "side": "GET",
                "problem": None,
            }
        ],
        "totals": {"count": 1, "withPhone": 1, "withoutPhone": 0, "youGetTotal": "500.00", "youGiveTotal": "0.00"},
        "warnings": [],
    }
    job.steps = steps
    await db_session.commit()

    prev = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev["canImport"] is False
    assert prev["balanceMismatchCount"] == 1

    imp = await client.post(f"/api/migration/jobs/{job_id}/import", headers=gym_a.owner_headers)
    assert imp.status_code == 409

    # Clear step and delete draft.
    clr = await client.delete(f"/api/migration/jobs/{job_id}/steps/customers", headers=gym_a.owner_headers)
    assert clr.status_code == 204
    deleted = await client.delete(f"/api/migration/jobs/{job_id}", headers=gym_a.owner_headers)
    assert deleted.status_code == 204


async def test_full_import_idempotent_overlapping_equal_rows_and_dashboards_unchanged(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    # Seed one active ProteinStock with same name as a row in stock file -> should skip & count existing.
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        ProteinStock(
            id=uuid4(),
            gymId=UUID(gym_a.id),
            ProductName="Existing Whey",
            Quantity=4,
            LandingPrice=Decimal("1000.00"),
            SellingPrice=Decimal("1500.00"),
            isDeleted=False,
        )
    )
    await db_session.commit()

    dash_before = await client.get("/api/dashboard/stats", headers=gym_a.owner_headers)
    assert dash_before.status_code == 200

    job1_id = await _create_draft(client, gym_a.owner_headers)
    # Calling POST /jobs again returns the same DRAFT.
    job1_again = await _create_draft(client, gym_a.owner_headers)
    assert job1_again == job1_id

    cust_bytes = _fill_template_bytes(
        "customers",
        [["Asha Test", "9100000001"], ["Ravi Test", "9100000002"]],
        keep_examples=False,
    )
    stock_bytes = _fill_template_bytes(
        "stock",
        [["Existing Whey", 10, 1600, 1100], ["Creatine Pro", 3.9, 900, 600]],
        keep_examples=False,
    )
    sales_bytes = _fill_template_bytes(
        "sales",
        [
            ["S-101", "10/12/2026", "Asha Test", "9100000001", "Creatine Pro", 1, 900, 900, 0, ""],
            ["S-102", "11/12/2026", "", "", "Shaker", 1, 250, 250, 250, "CASH"],
        ],
        keep_examples=False,
    )
    # Includes two equal rows on the same day for Asha Test.
    tx_bytes = _fill_template_bytes(
        "transactions",
        [
            ["10/12/2026", "Asha Test", "9100000001", 450, "", "Credit 1"],
            ["10/12/2026", "Asha Test", "9100000001", 450, "", "Credit 2"],
            ["12/12/2026", "Ravi Test", "9100000002", "", 300, "Advance"],
        ],
        keep_examples=False,
    )

    assert (await _upload_step(client, gym_a.owner_headers, job1_id, "customers", cust_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job1_id, "stock", stock_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job1_id, "sales", sales_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job1_id, "transactions", tx_bytes)).status_code == 200

    prev = await client.get(f"/api/migration/jobs/{job1_id}/preview", headers=gym_a.owner_headers)
    assert prev.status_code == 200
    pbody = prev.json()
    assert pbody["canImport"] is True
    assert pbody["steps"]["customers"]["newCount"] == 2
    assert pbody["steps"]["stock"]["newCount"] == 1
    assert pbody["steps"]["stock"]["existingCount"] == 1
    assert pbody["steps"]["sales"]["newCount"] == 2
    assert pbody["steps"]["transactions"]["newCount"] == 3

    imp1 = await client.post(f"/api/migration/jobs/{job1_id}/import", headers=gym_a.owner_headers)
    assert imp1.status_code == 200, imp1.text
    counts1 = imp1.json()["counts"]
    assert counts1 == {
        "customersCreated": 2,
        "stockCreated": 1,
        "entriesCreated": 3,
        "salesCreated": 2,
    }

    # Verify walk-in bill, equal day entries, ProteinLot, and zero Invoice/PaymentEvent/Expense rows.
    await set_rls_gym(db_session, gym_a.id)
    walkin_sale = (
        await db_session.execute(
            select(KhataSale).where(KhataSale.gymId == UUID(gym_a.id), KhataSale.billNumber == "S-102")
        )
    ).scalars().first()
    assert walkin_sale is not None
    assert walkin_sale.customerId is None
    assert walkin_sale.customerName == "Walk-in customer"

    entries = (
        await db_session.execute(
            select(KhataEntry).where(KhataEntry.gymId == UUID(gym_a.id)).order_by(KhataEntry.seq.asc())
        )
    ).scalars().all()
    assert len(entries) == 3
    assert all(e.source == "OLD_RECORD" for e in entries)
    assert [e.seq for e in entries] == [1, 2, 3]

    creatine = (
        await db_session.execute(
            select(ProteinStock).where(
                ProteinStock.gymId == UUID(gym_a.id),
                ProteinStock.ProductName == "Creatine Pro",
            )
        )
    ).scalars().first()
    assert creatine is not None
    assert creatine.Quantity == 3
    lots = (
        await db_session.execute(select(ProteinLot).where(ProteinLot.proteinId == creatine.id))
    ).scalars().all()
    assert len(lots) == 1 and lots[0].quantity == 3

    assert await db_session.scalar(select(func.count(Invoice.id)).where(Invoice.gymId == UUID(gym_a.id))) == 0
    assert (
        await db_session.scalar(
            select(func.count(PaymentEvent.id))
            .select_from(PaymentEvent)
            .join(Invoice, Invoice.id == PaymentEvent.invoiceId)
            .where(Invoice.gymId == UUID(gym_a.id))
        )
        == 0
    )
    assert await db_session.scalar(select(func.count(Expense.id)).where(Expense.gymId == UUID(gym_a.id))) == 0

    # Dashboards remain unchanged after import.
    dash_after = await client.get("/api/dashboard/stats", headers=gym_a.owner_headers)
    assert dash_after.status_code == 200
    b_cmp = {k: v for k, v in dash_before.json().items() if k != "lastUpdated"}
    a_cmp = {k: v for k, v in dash_after.json().items() if k != "lastUpdated"}
    assert b_cmp == a_cmp

    # Second import of identical files adds nothing.
    job2_id = await _create_draft(client, gym_a.owner_headers)
    assert (await _upload_step(client, gym_a.owner_headers, job2_id, "transactions", tx_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job2_id, "sales", sales_bytes)).status_code == 200
    imp2 = await client.post(f"/api/migration/jobs/{job2_id}/import", headers=gym_a.owner_headers)
    assert imp2.status_code == 200
    assert imp2.json()["counts"] == {
        "customersCreated": 0,
        "stockCreated": 0,
        "entriesCreated": 0,
        "salesCreated": 0,
    }

    # Overlapping import adds only the new row.
    job3_id = await _create_draft(client, gym_a.owner_headers)
    overlap_tx = _fill_template_bytes(
        "transactions",
        [
            ["10/12/2026", "Asha Test", "9100000001", 450, "", "Credit 1"],
            ["10/12/2026", "Asha Test", "9100000001", 450, "", "Credit 2"],
            ["15/12/2026", "Asha Test", "9100000001", 200, "", "New row"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job3_id, "transactions", overlap_tx)).status_code == 200
    imp3 = await client.post(f"/api/migration/jobs/{job3_id}/import", headers=gym_a.owner_headers)
    assert imp3.status_code == 200
    assert imp3.json()["counts"]["entriesCreated"] == 1


async def test_name_phone_conflict_blocks_until_patch_resolved(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await set_rls_gym(db_session, gym_a.id)
    c_phone = KhataCustomer(
        id=uuid4(), gymId=UUID(gym_a.id), name="Asha Real", phone="+919200000001", isDeleted=False
    )
    c_name = KhataCustomer(
        id=uuid4(), gymId=UUID(gym_a.id), name="Ravi Real", phone="+919200000002", isDeleted=False
    )
    db_session.add_all([c_phone, c_name])
    await db_session.commit()

    job_id = await _create_draft(client, gym_a.owner_headers)
    # Bill has name="Ravi Real" and phone="9200000001" (belongs to Asha Real).
    sales_bytes = _fill_template_bytes(
        "sales",
        [["C-1", "20/12/2026", "Ravi Real", "9200000001", "Bar", 1, 200, 200, 200, "CASH"]],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "sales", sales_bytes)).status_code == 200

    prev = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev["canImport"] is False
    assert len(prev["customerConflicts"]) == 1
    bill_key = prev["customerConflicts"][0]["billKey"]

    prob_rows = (
        await client.get(f"/api/migration/jobs/{job_id}/steps/sales/rows?problems_only=true", headers=gym_a.owner_headers)
    ).json()
    assert prob_rows["total"] == 1

    # Import must refuse with 409 before resolution.
    refused = await client.post(f"/api/migration/jobs/{job_id}/import", headers=gym_a.owner_headers)
    assert refused.status_code == 409

    # Resolve by accepting phone customer.
    patched = await client.patch(
        f"/api/migration/jobs/{job_id}/sales/{bill_key}",
        headers=gym_a.owner_headers,
        json={"customerChoice": "phone"},
    )
    assert patched.status_code == 200
    assert patched.json()["matchedBy"] == "USER"

    prev_ok = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev_ok["canImport"] is True

    imp = await client.post(f"/api/migration/jobs/{job_id}/import", headers=gym_a.owner_headers)
    assert imp.status_code == 200
    assert imp.json()["counts"]["salesCreated"] == 1

    await set_rls_gym(db_session, gym_a.id)
    sale = (
        await db_session.execute(select(KhataSale).where(KhataSale.gymId == UUID(gym_a.id)))
    ).scalars().first()
    assert sale.customerId == c_phone.id


async def test_undo_and_refused_undo_cases(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    # Case 1: Clean import followed by undo removes everything created by the job.
    job1_id = await _create_draft(client, gym_a.owner_headers)
    cust_bytes = _fill_template_bytes("customers", [["Undo User", "9300000001"]], keep_examples=False)
    stock_bytes = _fill_template_bytes("stock", [["Undo Whey", 5, 2000, 1500]], keep_examples=False)
    tx_bytes = _fill_template_bytes("transactions", [["20/12/2026", "Undo User", "9300000001", 500, "", "Note"]], keep_examples=False)

    assert (await _upload_step(client, gym_a.owner_headers, job1_id, "customers", cust_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job1_id, "stock", stock_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job1_id, "transactions", tx_bytes)).status_code == 200
    assert (await client.post(f"/api/migration/jobs/{job1_id}/import", headers=gym_a.owner_headers)).status_code == 200

    undo1 = await client.post(f"/api/migration/jobs/{job1_id}/undo", headers=gym_a.owner_headers)
    assert undo1.status_code == 200, undo1.text
    assert undo1.json()["status"] == "UNDONE"

    await set_rls_gym(db_session, gym_a.id)
    assert await db_session.scalar(select(func.count(KhataCustomer.id)).where(KhataCustomer.gymId == UUID(gym_a.id))) == 0
    assert await db_session.scalar(select(func.count(KhataEntry.id)).where(KhataEntry.gymId == UUID(gym_a.id))) == 0
    assert await db_session.scalar(select(func.count(ProteinStock.id)).where(ProteinStock.gymId == UUID(gym_a.id))) == 0

    # Case 2: Refused undo when a later manual entry exists.
    job2_id = await _create_draft(client, gym_a.owner_headers)
    assert (await _upload_step(client, gym_a.owner_headers, job2_id, "customers", cust_bytes)).status_code == 200
    assert (await client.post(f"/api/migration/jobs/{job2_id}/import", headers=gym_a.owner_headers)).status_code == 200

    cust_row = (
        await db_session.execute(select(KhataCustomer).where(KhataCustomer.gymId == UUID(gym_a.id)))
    ).scalars().first()
    manual_res = await client.post(
        f"/api/khata/customers/{cust_row.id}/entries",
        headers=gym_a.owner_headers,
        json={"entryType": "GOT", "amount": 100},
    )
    assert manual_res.status_code == 201
    refused_manual = await client.post(f"/api/migration/jobs/{job2_id}/undo", headers=gym_a.owner_headers)
    assert refused_manual.status_code == 409

    # Case 3: Refused undo when a later job uses an imported customer.
    job3_id = await _create_draft(client, gym_a.owner_headers)
    c3 = _fill_template_bytes("customers", [["Chain User", "9300000002"]], keep_examples=False)
    assert (await _upload_step(client, gym_a.owner_headers, job3_id, "customers", c3)).status_code == 200
    assert (await client.post(f"/api/migration/jobs/{job3_id}/import", headers=gym_a.owner_headers)).status_code == 200

    job4_id = await _create_draft(client, gym_a.owner_headers)
    tx4 = _fill_template_bytes("transactions", [["21/12/2026", "Chain User", "9300000002", 250, "", "Later"]], keep_examples=False)
    assert (await _upload_step(client, gym_a.owner_headers, job4_id, "transactions", tx4)).status_code == 200
    assert (await client.post(f"/api/migration/jobs/{job4_id}/import", headers=gym_a.owner_headers)).status_code == 200

    refused_later_job = await client.post(f"/api/migration/jobs/{job3_id}/undo", headers=gym_a.owner_headers)
    assert refused_later_job.status_code == 409

    # Case 4: Refused undo when imported stock changed.
    job5_id = await _create_draft(client, gym_a.owner_headers)
    st5 = _fill_template_bytes("stock", [["Stock Change Whey", 4, 2000, 1500]], keep_examples=False)
    assert (await _upload_step(client, gym_a.owner_headers, job5_id, "stock", st5)).status_code == 200
    imp5 = await client.post(f"/api/migration/jobs/{job5_id}/import", headers=gym_a.owner_headers)
    assert imp5.status_code == 200

    protein = (
        await db_session.execute(
            select(ProteinStock).where(
                ProteinStock.gymId == UUID(gym_a.id),
                ProteinStock.ProductName == "Stock Change Whey",
            )
        )
    ).scalars().first()
    adj = await client.post(
        f"/api/proteins/{protein.id}/adjust-stock",
        headers=gym_a.owner_headers,
        json={"adjustment": -1, "reason": "Sold"},
    )
    assert adj.status_code == 200
    refused_stock = await client.post(f"/api/migration/jobs/{job5_id}/undo", headers=gym_a.owner_headers)
    assert refused_stock.status_code == 409


async def test_rbac_manager_staff_403_and_other_gym_404(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    job_id = await _create_draft(client, gym_a.owner_headers)

    # MANAGER and STAFF get 403 on all migration endpoints.
    checks = [
        ("GET", "/api/migration/templates/customers"),
        ("GET", "/api/migration/jobs"),
        ("POST", "/api/migration/jobs"),
        ("GET", f"/api/migration/jobs/{job_id}"),
        ("DELETE", f"/api/migration/jobs/{job_id}"),
        ("GET", f"/api/migration/jobs/{job_id}/preview"),
        ("POST", f"/api/migration/jobs/{job_id}/import"),
        ("POST", f"/api/migration/jobs/{job_id}/undo"),
    ]
    for hdrs in (gym_a.manager_headers, gym_a.staff_headers):
        for method, path in checks:
            res = await client.request(method, path, headers=hdrs)
            assert res.status_code == 403, f"Expected 403 for {method} {path}, got {res.status_code}"

    # Another gym gets 404 on Gym A's job.
    for method, path in (
        ("GET", f"/api/migration/jobs/{job_id}"),
        ("DELETE", f"/api/migration/jobs/{job_id}"),
        ("GET", f"/api/migration/jobs/{job_id}/steps/customers/rows"),
        ("GET", f"/api/migration/jobs/{job_id}/preview"),
        ("POST", f"/api/migration/jobs/{job_id}/import"),
        ("POST", f"/api/migration/jobs/{job_id}/undo"),
    ):
        res = await client.request(method, path, headers=gym_b.owner_headers)
        assert res.status_code == 404


async def test_rollback_when_step_fails_in_middle(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, monkeypatch
):
    job_id = await _create_draft(client, gym_a.owner_headers)
    cust_bytes = _fill_template_bytes("customers", [["Rollback User", "9400000001"]], keep_examples=False)
    stock_bytes = _fill_template_bytes("stock", [["Rollback Whey", 2, 1000, 700]], keep_examples=False)

    assert (await _upload_step(client, gym_a.owner_headers, job_id, "customers", cust_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "stock", stock_bytes)).status_code == 200

    def _boom(*args, **kwargs):
        raise RuntimeError("Simulated DB failure mid-import")

    monkeypatch.setattr(importer_mod, "log_audit", _boom)

    imp = await client.post(f"/api/migration/jobs/{job_id}/import", headers=gym_a.owner_headers)
    assert imp.status_code == 500

    await set_rls_gym(db_session, gym_a.id)
    assert await db_session.scalar(select(func.count(KhataCustomer.id)).where(KhataCustomer.gymId == UUID(gym_a.id))) == 0
    assert await db_session.scalar(select(func.count(ProteinStock.id)).where(ProteinStock.gymId == UUID(gym_a.id))) == 0
    assert await db_session.scalar(select(func.count(ProteinLot.id)).where(ProteinLot.gymId == UUID(gym_a.id))) == 0

    job = (
        await db_session.execute(select(MigrationJob).where(MigrationJob.id == UUID(job_id)))
    ).scalars().first()
    assert job.status == "DRAFT"


async def test_balance_check_agrees_for_both_get_and_give_signs(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    job_id = await _create_draft(client, gym_a.owner_headers)
    tx_bytes = _fill_template_bytes(
        "transactions",
        [
            ["10/12/2026", "Get User", "9600000001", 700, "", "Gave"],
            ["11/12/2026", "Get User", "9600000001", "", 200, "Got"],
            ["10/12/2026", "Give User", "9600000002", 100, "", "Gave"],
            ["11/12/2026", "Give User", "9600000002", "", 400, "Got"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "transactions", tx_bytes)).status_code == 200

    await set_rls_gym(db_session, gym_a.id)
    job = (await db_session.execute(select(MigrationJob).where(MigrationJob.id == UUID(job_id)))).scalars().first()
    steps = dict(job.steps or {})
    steps["customers"] = {
        "format": "pdf",
        "rows": [
            {"rowIndex": 1, "rowKey": "c-1", "name": "Get User", "phone": "+919600000001", "amount": "500.00", "side": "GET", "problem": None},
            {"rowIndex": 2, "rowKey": "c-2", "name": "Give User", "phone": "+919600000002", "amount": "300.00", "side": "GIVE", "problem": None},
        ],
        "totals": {"count": 2, "withPhone": 2, "withoutPhone": 0, "youGetTotal": "500.00", "youGiveTotal": "300.00"},
        "warnings": [],
    }
    job.steps = steps
    await db_session.commit()

    prev = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev["canImport"] is True
    assert prev["balanceMismatchCount"] == 0
    assert all(b["ok"] for b in prev["balanceChecks"])


async def test_customers_same_name_different_phones_and_generalized_patch(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await set_rls_gym(db_session, gym_a.id)
    db_session.add_all([
        KhataCustomer(id=uuid4(), gymId=UUID(gym_a.id), name="Meera Dup", phone="+919700000001", isDeleted=False),
        KhataCustomer(id=uuid4(), gymId=UUID(gym_a.id), name="Meera Dup", phone="+919700000002", isDeleted=False),
    ])
    await db_session.commit()

    job_id = await _create_draft(client, gym_a.owner_headers)
    # Same name with different phones and one with phone + one without phone must stay separate.
    cust_bytes = _fill_template_bytes(
        "customers",
        [
            ["Asha Same", "9700000010"],
            ["Asha Same", "9700000020"],
            ["Rohan One", "9700000030"],
            ["Rohan One", ""],
            ["Meera Dup", ""],
        ],
        keep_examples=False,
    )
    tx_bytes = _fill_template_bytes(
        "transactions",
        [
            ["10/12/2026", "Asha Same", "", 200, "", "T1"],
            ["11/12/2026", "Asha Same", "", 300, "", "T2"],
        ],
        keep_examples=False,
    )
    sales_bytes = _fill_template_bytes(
        "sales",
        [["B-1", "10/12/2026", "Asha Same", "", "Bar", 1, 200, 200, 0, ""]],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "customers", cust_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "transactions", tx_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "sales", sales_bytes)).status_code == 200

    prev = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev["canImport"] is False
    # 1 ambiguous customer row (Meera Dup) + 2 tx rows + 1 bill row = 4 conflicts.
    conflicts = prev["customerConflicts"]
    assert any(c["step"] == "customers" and c["rowNumber"] == 5 and len(c["candidates"]) == 2 for c in conflicts)
    assert any(c["step"] == "transactions" and c["name"] == "Asha Same" and len(c["candidates"]) == 2 for c in conflicts)
    assert any(c["step"] == "sales" and c["name"] == "Asha Same" and len(c["candidates"]) == 2 for c in conflicts)

    # Resolve Meera Dup customer row as a new customer.
    meera_c = [c for c in conflicts if c["step"] == "customers"][0]
    p_cust = await client.patch(
        f"/api/migration/jobs/{job_id}/steps/customers/rows/{meera_c['rowKey']}",
        headers=gym_a.owner_headers,
        json={"customerChoice": "new"},
    )
    assert p_cust.status_code == 200

    # Resolve all Asha Same rows (transactions + sales) in one PATCH using file customerKey.
    asha_tx = [c for c in conflicts if c["step"] == "transactions"][0]
    file_cand = asha_tx["candidates"][0]["customerKey"]
    assert file_cand.startswith("file:")
    p_tx = await client.patch(
        f"/api/migration/jobs/{job_id}/steps/transactions/rows/{asha_tx['rowKey']}",
        headers=gym_a.owner_headers,
        json={"customerChoice": "file", "customerKey": file_cand, "applyToSameNameAndPhone": True},
    )
    assert p_tx.status_code == 200
    assert p_tx.json()["updatedCount"] == 3

    prev2 = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev2["canImport"] is True
    assert prev2["steps"]["customers"]["newCount"] == 5

    imp = await client.post(f"/api/migration/jobs/{job_id}/import", headers=gym_a.owner_headers)
    assert imp.status_code == 200
    assert imp.json()["counts"]["customersCreated"] == 5
    assert imp.json()["counts"]["entriesCreated"] == 2
    assert imp.json()["counts"]["salesCreated"] == 1


async def test_repeated_bill_numbers_across_dates_and_overlapping_reimport(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    job1 = await _create_draft(client, gym_a.owner_headers)
    sales1 = _fill_template_bytes(
        "sales",
        [
            ["1", "01/04/2025", "Year User", "9710000001", "Whey", 1, 500, 500, 500, "CASH"],
            ["1", "01/04/2026", "Year User", "9710000001", "Whey", 1, 500, 500, 500, "CASH"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job1, "sales", sales1)).status_code == 200
    imp1 = await client.post(f"/api/migration/jobs/{job1}/import", headers=gym_a.owner_headers)
    assert imp1.status_code == 200
    assert imp1.json()["counts"]["salesCreated"] == 2

    job2 = await _create_draft(client, gym_a.owner_headers)
    sales2 = _fill_template_bytes(
        "sales",
        [
            ["1", "01/04/2025", "Year User", "9710000001", "Whey", 1, 500, 500, 500, "CASH"],
            ["1", "01/04/2026", "Year User", "9710000001", "Whey", 1, 500, 500, 500, "CASH"],
            ["2", "02/04/2026", "Year User", "9710000001", "Bar", 1, 200, 200, 200, "CASH"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job2, "sales", sales2)).status_code == 200
    prev2 = (await client.get(f"/api/migration/jobs/{job2}/preview", headers=gym_a.owner_headers)).json()
    assert prev2["steps"]["sales"]["existingCount"] == 2
    assert prev2["steps"]["sales"]["newCount"] == 1


def test_money_text_parsing_and_limits():
    tx_bytes = _fill_template_bytes(
        "transactions",
        [
            ["10/12/2026", "Ok Rs Dot", "9720000001", "Rs.1,200", "", "N1"],
            ["11/12/2026", "Ok Rs Space", "9720000002", "Rs. 500/-", "", "N2"],
            ["12/12/2026", "Bad Sci", "9720000003", "1e3", "", "N3"],
            ["13/12/2026", "Bad Text", "9720000004", "abc", "", "N4"],
            ["14/12/2026", "Too Big", "9720000005", "99999999999.99", "", "N5"],
        ],
        keep_examples=False,
    )
    parsed = parse_step_file("transactions", tx_bytes)
    assert len(parsed["rows"]) == 5
    assert parsed["rows"][0]["amount"] == "1200.00" and parsed["rows"][0]["problem"] is None
    assert parsed["rows"][1]["amount"] == "500.00" and parsed["rows"][1]["problem"] is None
    assert parsed["rows"][2]["problem"] is not None and "Row 3" in parsed["rows"][2]["problem"]
    assert parsed["rows"][3]["problem"] is not None and "Row 4" in parsed["rows"][3]["problem"]
    assert parsed["rows"][4]["problem"] is not None and "Row 5" in parsed["rows"][4]["problem"]


def test_template_sales_bill_grouping_rules():
    sa_bytes = _fill_template_bytes(
        "sales",
        [
            ["1", "01/12/2026", "Asha", "9730000001", "Item A", 1, 100, 100, 100, "CASH"],
            ["1", "02/12/2026", "Asha", "9730000001", "Item B", 1, 200, 200, 200, "CASH"],
            ["2", "03/12/2026", "Asha", "9730000001", "Item C", 1, 300, 300, 300, "CASH"],
            ["2", "03/12/2026", "Ravi", "9730000002", "Item D", 1, 400, 400, 400, "CASH"],
            ["3", "04/12/2026", "Asha", "9730000001", "Item E", 1, 500, 500, 500, "CASH"],
            ["3", "04/12/2026", "Asha", "9730000001", "Item F", 1, 200, 700, 500, "CASH"],
            ["4", "05/12/2026", "Asha", "9730000001", "Item G", 1, 500, 500, 500, "CASH"],
            ["4", "05/12/2026", "Asha", "9730000001", "Item H", 1, 200, 500, 200, "CASH"],
        ],
        keep_examples=False,
    )
    parsed = parse_step_file("sales", sa_bytes)
    assert len(parsed["rows"]) == 6
    assert parsed["rows"][0]["problem"] is None
    assert parsed["rows"][1]["problem"] is None
    assert parsed["rows"][2]["problem"] is None
    assert parsed["rows"][3]["problem"] is None
    assert parsed["rows"][4]["problem"] is not None and "Bill total" in parsed["rows"][4]["problem"]
    assert parsed["rows"][5]["problem"] is not None and "Received" in parsed["rows"][5]["problem"]


async def test_entry_source_key_uses_resolved_customer_id(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    job1 = await _create_draft(client, gym_a.owner_headers)
    cust_bytes = _fill_template_bytes("customers", [["Kiran Key", "9740000001"]], keep_examples=False)
    # Phone-less PDF entry for Kiran Key.
    tx_pdf = _build_minimal_pdf([
        [
            (14, 22, "Shop"),
            (14, 40, "Account Statement"),
            (14, 70, "No. of Entries: 1 (All)"),
            (14, 84, "Total Debit(-) 500.00 Total Credit(+) 0.00"),
            (34, 91, "Date"),
            (105, 91, "Name"),
            (237, 91, "Details"),
            (410, 91, "Debit(-)"),
            (520, 91, "Credit(+)"),
            (34, 122, "March 2026"),
            (34, 154, "02"),
            (49, 154, "Mar"),
            (105, 154, "Kiran Key"),
            (410, 154, "500.00"),
        ]
    ])
    assert (await _upload_step(client, gym_a.owner_headers, job1, "customers", cust_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job1, "transactions", tx_pdf, "tx.pdf")).status_code == 200
    imp1 = await client.post(f"/api/migration/jobs/{job1}/import", headers=gym_a.owner_headers)
    assert imp1.status_code == 200
    assert imp1.json()["counts"]["entriesCreated"] == 1

    # Re-upload the same entry via template WITH phone: must stay existing.
    job2 = await _create_draft(client, gym_a.owner_headers)
    tx_tpl = _fill_template_bytes(
        "transactions",
        [["02/03/2026", "Kiran Key", "9740000001", 500, "", "Same entry with phone"]],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job2, "transactions", tx_tpl)).status_code == 200
    prev2 = (await client.get(f"/api/migration/jobs/{job2}/preview", headers=gym_a.owner_headers)).json()
    assert prev2["steps"]["transactions"]["existingCount"] == 1
    assert prev2["steps"]["transactions"]["newCount"] == 0


def test_sales_export_total_check_invalid_sno_and_pdf_missing_summary():
    # Total row mismatch -> ParseError.
    bad_tot = _make_sales_export_xlsx_bytes(
        [
            [1, "10 Dec 26", "Asha", "9750000001", "10", "SALE_INVOICE", "-", "PAID", 500, 500, 0],
            ["Total", "", "", "", "", "", "", "", 999, 500, 0],
        ],
        [[1, "Whey", "", 1, "PCS", 500, 0, 0, 500]],
    )
    with pytest.raises(ParseError, match="Total row"):
        parse_step_file("sales", bad_tot)

    # Invalid S.No data row -> included as problem row, not skipped silently.
    bad_sno = _make_sales_export_xlsx_bytes(
        [
            [1, "10 Dec 26", "Asha", "9750000001", "10", "SALE_INVOICE", "-", "PAID", 500, 500, 0],
            ["BAD", "11 Dec 26", "Ravi", "9750000002", "11", "SALE_INVOICE", "-", "PAID", 200, 200, 0],
            ["Total", "", "", "", "", "", "", "", 700, 700, 0],
        ],
        [
            [1, "Whey", "", 1, "PCS", 500, 0, 0, 500],
            [2, "Bar", "", 1, "PCS", 200, 0, 0, 200],
        ],
    )
    parsed_sno = parse_step_file("sales", bad_sno)
    assert len(parsed_sno["rows"]) == 2
    assert parsed_sno["rows"][1]["problem"] is not None
    assert "S.No" in parsed_sno["rows"][1]["problem"]

    # PDF without Page 1 summary -> warning that totals were not checked.
    cust_no_sum = _build_minimal_pdf([
        [
            (223, 93, "Customer List Report"),
            (35, 220, "Name"),
            (139, 220, "Details"),
            (332, 220, "You'll"),
            (365, 220, "Get"),
            (417, 220, "You'll"),
            (450, 220, "Give"),
            (35, 260, "Asha"),
            (139, 260, "9750000001"),
            (350, 260, "100.00"),
        ]
    ])
    c_parsed = parse_step_file("customers", cust_no_sum)
    assert any("not checked" in w.lower() for w in c_parsed["warnings"])

    tx_no_sum = _build_minimal_pdf([
        [
            (14, 40, "Account Statement"),
            (34, 91, "Date"),
            (105, 91, "Name"),
            (237, 91, "Details"),
            (410, 91, "Debit(-)"),
            (520, 91, "Credit(+)"),
            (34, 122, "March 2026"),
            (34, 154, "02"),
            (49, 154, "Mar"),
            (105, 154, "Asha"),
            (410, 154, "100.00"),
        ]
    ])
    t_parsed = parse_step_file("transactions", tx_no_sum)
    assert any("not checked" in w.lower() for w in t_parsed["warnings"])


async def test_problems_filter_lists_all_blocking_problems(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await set_rls_gym(db_session, gym_a.id)
    db_session.add_all([
        KhataCustomer(id=uuid4(), gymId=UUID(gym_a.id), name="Amb Name", phone="+919760000001", isDeleted=False),
        KhataCustomer(id=uuid4(), gymId=UUID(gym_a.id), name="Amb Name", phone="+919760000002", isDeleted=False),
    ])
    await db_session.commit()

    job_id = await _create_draft(client, gym_a.owner_headers)
    cust_bytes = _fill_template_bytes(
        "customers",
        [
            ["First Phone", "9760000010"],
            ["Dup Phone", "9760000010"],
            ["NoPhoneDup", ""],
            ["NoPhoneDup", ""],
        ],
        keep_examples=False,
    )
    sales_bytes = _fill_template_bytes(
        "sales",
        [["S-1", "10/12/2026", "Amb Name", "", "Bar", 1, 100, 100, 100, "CASH"]],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "customers", cust_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "sales", sales_bytes)).status_code == 200

    c_probs = (
        await client.get(f"/api/migration/jobs/{job_id}/steps/customers/rows?problems_only=true", headers=gym_a.owner_headers)
    ).json()
    assert c_probs["total"] == 2
    assert [r["rowIndex"] for r in c_probs["data"]] == [2, 4]
    assert all(r["problem"] and r["reason"] for r in c_probs["data"])

    s_probs = (
        await client.get(f"/api/migration/jobs/{job_id}/steps/sales/rows?problems_only=true", headers=gym_a.owner_headers)
    ).json()
    assert s_probs["total"] == 1
    assert s_probs["data"][0]["rowIndex"] == 1
    assert s_probs["data"][0]["problem"]


async def test_customers_with_amounts_without_transactions_warns_with_total(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    job_id = await _create_draft(client, gym_a.owner_headers)
    cust_bytes = _fill_template_bytes("customers", [["Warn User", "9770000001"]], keep_examples=False)
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "customers", cust_bytes)).status_code == 200

    await set_rls_gym(db_session, gym_a.id)
    job = (await db_session.execute(select(MigrationJob).where(MigrationJob.id == UUID(job_id)))).scalars().first()
    steps = dict(job.steps or {})
    steps["customers"] = {
        "format": "pdf",
        "rows": [
            {"rowIndex": 1, "rowKey": "c-1", "name": "Warn A", "phone": "+919770000001", "amount": "750.00", "side": "GET", "problem": None},
            {"rowIndex": 2, "rowKey": "c-2", "name": "Warn B", "phone": "+919770000002", "amount": "250.00", "side": "GIVE", "problem": None},
        ],
        "totals": {"count": 2, "withPhone": 2, "withoutPhone": 0, "youGetTotal": "750.00", "youGiveTotal": "250.00"},
        "warnings": [],
    }
    job.steps = steps
    await db_session.commit()

    prev = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert any("not saved" in w.lower() and "1000.00" in w for w in prev["warnings"])


async def test_undo_refused_409_when_deleted_invoice_uses_lot(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    job_id = await _create_draft(client, gym_a.owner_headers)
    st_bytes = _fill_template_bytes("stock", [["Lot Guard Whey", 3, 2000, 1500]], keep_examples=False)
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "stock", st_bytes)).status_code == 200
    assert (await client.post(f"/api/migration/jobs/{job_id}/import", headers=gym_a.owner_headers)).status_code == 200

    await set_rls_gym(db_session, gym_a.id)
    protein = (
        await db_session.execute(select(ProteinStock).where(ProteinStock.gymId == UUID(gym_a.id)))
    ).scalars().first()
    lot = (
        await db_session.execute(select(ProteinLot).where(ProteinLot.proteinId == protein.id))
    ).scalars().first()
    inv = Invoice(
        id=uuid4(),
        gymId=UUID(gym_a.id),
        customerName="Deleted Buyer",
        subTotal=Decimal("2000.00"),
        total=Decimal("2000.00"),
        paidAmount=Decimal("2000.00"),
        status="PAID",
        paymentMode="CASH",
        isDeleted=True,
    )
    db_session.add(inv)
    await db_session.flush()
    db_session.add(
        InvoiceLineItem(
            id=uuid4(),
            invoiceId=inv.id,
            proteinStockId=protein.id,
            proteinLotId=lot.id,
            description="Lot Guard Whey",
            quantity=1,
            rate=Decimal("2000.00"),
            amount=Decimal("2000.00"),
        )
    )
    await db_session.commit()

    undo_res = await client.post(f"/api/migration/jobs/{job_id}/undo", headers=gym_a.owner_headers)
    assert undo_res.status_code == 409


async def test_patch_clears_only_solved_problem_keeps_missing_date(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await set_rls_gym(db_session, gym_a.id)
    cust = KhataCustomer(
        id=uuid4(), gymId=UUID(gym_a.id), name="Patch Target", phone="+919780000001", isDeleted=False
    )
    db_session.add(cust)
    await db_session.commit()

    job_id = await _create_draft(client, gym_a.owner_headers)
    sales_bytes = _fill_template_bytes(
        "sales",
        [["P-1", "", "Patch Target", "123", "Whey", 1, 500, 500, 500, "CASH"]],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "sales", sales_bytes)).status_code == 200

    patched = await client.patch(
        f"/api/migration/jobs/{job_id}/steps/sales/rows/b-1",
        headers=gym_a.owner_headers,
        json={"customerId": str(cust.id)},
    )
    assert patched.status_code == 200
    body = patched.json()
    assert body["problem"] is not None
    assert "date" in body["problem"].lower()
    assert "phone" not in body["problem"].lower()

    prev = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev["canImport"] is False


async def test_choice_of_name_with_multiple_matches_does_not_create_per_bill(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await set_rls_gym(db_session, gym_a.id)
    db_session.add_all([
        KhataCustomer(id=uuid4(), gymId=UUID(gym_a.id), name="Dup Choice", phone="+919810000001", isDeleted=False),
        KhataCustomer(id=uuid4(), gymId=UUID(gym_a.id), name="Dup Choice", phone="+919810000002", isDeleted=False),
    ])
    await db_session.commit()

    job_id = await _create_draft(client, gym_a.owner_headers)
    sales_bytes = _fill_template_bytes(
        "sales",
        [
            ["D-1", "10/12/2026", "Dup Choice", "", "Bar", 1, 100, 100, 100, "CASH"],
            ["D-2", "11/12/2026", "Dup Choice", "", "Bar", 1, 100, 100, 100, "CASH"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "sales", sales_bytes)).status_code == 200

    # Picking customerChoice="name" when 2 matches exist must remain blocked and not create new customers.
    for bk in ("b-1", "b-2"):
        r = await client.patch(
            f"/api/migration/jobs/{job_id}/steps/sales/rows/{bk}",
            headers=gym_a.owner_headers,
            json={"customerChoice": "name"},
        )
        assert r.status_code == 200

    prev_blocked = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev_blocked["canImport"] is False
    assert len(prev_blocked["customerConflicts"]) == 2
    assert prev_blocked["steps"]["customers"]["newCount"] == 0

    # Choosing "new" for both bills creates one new customer shared by both bills.
    p_new = await client.patch(
        f"/api/migration/jobs/{job_id}/steps/sales/rows/b-1",
        headers=gym_a.owner_headers,
        json={"customerChoice": "new", "applyToSameNameAndPhone": True},
    )
    assert p_new.status_code == 200
    assert p_new.json()["updatedCount"] == 2

    imp = await client.post(f"/api/migration/jobs/{job_id}/import", headers=gym_a.owner_headers)
    assert imp.status_code == 200
    assert imp.json()["counts"]["customersCreated"] == 1
    assert imp.json()["counts"]["salesCreated"] == 2


def test_stock_duplicate_product_name_warns_with_row_numbers():
    st_bytes = _fill_template_bytes(
        "stock",
        [
            ["Dup Whey", 2, 2000, 1500],
            ["Other Item", 1, 500, 300],
            ["dup whey", 5, 2100, 1600],
        ],
        keep_examples=False,
    )
    parsed = parse_step_file("stock", st_bytes)
    assert any("Row 3" in w and "row 1" in w.lower() for w in parsed["warnings"])


async def test_soft_deleted_records_can_be_reimported(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    job1 = await _create_draft(client, gym_a.owner_headers)
    c_bytes = _fill_template_bytes("customers", [["Soft User", "9790000001"]], keep_examples=False)
    tx_bytes = _fill_template_bytes("transactions", [["10/12/2026", "Soft User", "9790000001", 300, "", "N"]], keep_examples=False)
    sa_bytes = _fill_template_bytes("sales", [["SD-1", "10/12/2026", "Soft User", "9790000001", "Bar", 1, 300, 300, 0, ""]], keep_examples=False)

    assert (await _upload_step(client, gym_a.owner_headers, job1, "customers", c_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job1, "transactions", tx_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job1, "sales", sa_bytes)).status_code == 200
    assert (await client.post(f"/api/migration/jobs/{job1}/import", headers=gym_a.owner_headers)).status_code == 200

    # Soft-delete customer, entry, and sale.
    await set_rls_gym(db_session, gym_a.id)
    now_utc = datetime.now(timezone.utc)
    for model in (KhataCustomer, KhataEntry, KhataSale):
        rows = (await db_session.execute(select(model).where(model.gymId == UUID(gym_a.id)))).scalars().all()
        for r in rows:
            r.isDeleted = True
            r.deletedAt = now_utc
    await db_session.commit()

    # New import must treat soft-deleted records as non-existing and insert cleanly.
    job2 = await _create_draft(client, gym_a.owner_headers)
    assert (await _upload_step(client, gym_a.owner_headers, job2, "customers", c_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job2, "transactions", tx_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job2, "sales", sa_bytes)).status_code == 200

    prev2 = (await client.get(f"/api/migration/jobs/{job2}/preview", headers=gym_a.owner_headers)).json()
    assert prev2["steps"]["customers"]["newCount"] == 1
    assert prev2["steps"]["transactions"]["newCount"] == 1
    assert prev2["steps"]["sales"]["newCount"] == 1

    imp2 = await client.post(f"/api/migration/jobs/{job2}/import", headers=gym_a.owner_headers)
    assert imp2.status_code == 200
    assert imp2.json()["counts"] == {
        "customersCreated": 1,
        "stockCreated": 0,
        "entriesCreated": 1,
        "salesCreated": 1,
    }


def test_template_future_dates_ist_are_row_problems():
    future_str = (today_ist() + timedelta(days=2)).strftime("%d/%m/%Y")
    tx_bytes = _fill_template_bytes(
        "transactions",
        [[future_str, "Future User", "9800000001", 100, "", "Future"]],
        keep_examples=False,
    )
    tx_parsed = parse_step_file("transactions", tx_bytes)
    assert tx_parsed["rows"][0]["problem"] is not None
    assert "future" in tx_parsed["rows"][0]["problem"].lower()

    sa_bytes = _fill_template_bytes(
        "sales",
        [["F-1", future_str, "Future User", "9800000001", "Bar", 1, 100, 100, 100, "CASH"]],
        keep_examples=False,
    )
    sa_parsed = parse_step_file("sales", sa_bytes)
    assert sa_parsed["rows"][0]["problem"] is not None
    assert "future" in sa_parsed["rows"][0]["problem"].lower()


def test_item_matching_5000_bills_under_20s():
    bills = [{"billKey": f"b-{i}", "total": "200.00"} for i in range(5000)]
    items = [
        {"name": f"Item {j}", "quantity": "1.00", "price": "100.00", "amount": "100.00"}
        for j in range(10000)
    ]
    t0 = time.monotonic()
    out, warnings = align_items_to_bills(bills, items)
    elapsed = time.monotonic() - t0
    assert elapsed < 20.0, f"5000-bill alignment took {elapsed:.2f}s"
    assert len(out) == 5000
    assert all(b["matchStatus"] == "ambiguous" for b in out)
    assert warnings


async def test_imported_stock_margin_fields_and_first_landing_edit(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    job_id = await _create_draft(client, gym_a.owner_headers)
    stock_bytes = _fill_template_bytes(
        "stock",
        [
            ["Known Purchase Whey", 5, 2200, 1700],
            ["Unknown Purchase Whey", 0, 2000, 0],
            ["Loss Item", 2, 1500, 1800],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "stock", stock_bytes)).status_code == 200
    imp = await client.post(f"/api/migration/jobs/{job_id}/import", headers=gym_a.owner_headers)
    assert imp.status_code == 200
    assert imp.json()["counts"]["stockCreated"] == 3

    await set_rls_gym(db_session, gym_a.id)
    known = (
        await db_session.execute(
            select(ProteinStock).where(
                ProteinStock.gymId == UUID(gym_a.id),
                ProteinStock.ProductName == "Known Purchase Whey",
            )
        )
    ).scalars().first()
    assert known is not None
    assert known.MarginPrice == Decimal("500.00")
    assert known.OfferPrice == Decimal("0.00")
    assert known.ProfitAmount == Decimal("500.00")
    known_lot = (
        await db_session.execute(select(ProteinLot).where(ProteinLot.proteinId == known.id))
    ).scalars().first()
    assert known_lot is not None
    assert known_lot.marginType == "fixed"
    assert known_lot.marginValue == Decimal("500.00")

    unknown = (
        await db_session.execute(
            select(ProteinStock).where(
                ProteinStock.gymId == UUID(gym_a.id),
                ProteinStock.ProductName == "Unknown Purchase Whey",
            )
        )
    ).scalars().first()
    assert unknown is not None
    assert unknown.LandingPrice == Decimal("0.00")
    assert unknown.MarginPrice is None
    assert unknown.OfferPrice is None

    loss_item = (
        await db_session.execute(
            select(ProteinStock).where(
                ProteinStock.gymId == UUID(gym_a.id),
                ProteinStock.ProductName == "Loss Item",
            )
        )
    ).scalars().first()
    assert loss_item is not None
    assert loss_item.MarginPrice == Decimal("-300.00")
    assert loss_item.ProfitAmount == Decimal("-300.00")
    loss_lot = (
        await db_session.execute(select(ProteinLot).where(ProteinLot.proteinId == loss_item.id))
    ).scalars().first()
    assert loss_lot.marginType == "fixed"
    assert loss_lot.marginValue == Decimal("-300.00")

    # Edit landing price on known item: present rule updates SellingPrice.
    edit_known = await client.put(
        f"/api/proteins/{known.id}",
        headers=gym_a.owner_headers,
        json={"LandingPrice": 1800},
    )
    assert edit_known.status_code == 200
    assert edit_known.json()["SellingPrice"] == 2300.0
    assert edit_known.json()["MarginPrice"] == 500.0

    # First landing price on unknown item keeps SellingPrice and computes MarginPrice.
    edit_unknown = await client.put(
        f"/api/proteins/{unknown.id}",
        headers=gym_a.owner_headers,
        json={"LandingPrice": 1600},
    )
    assert edit_unknown.status_code == 200
    assert edit_unknown.json()["SellingPrice"] == 2000.0
    assert edit_unknown.json()["MarginPrice"] == 400.0
    assert edit_unknown.json()["ProfitAmount"] == 400.0


async def test_repeat_import_skips_existing_conflict_bills_and_adds_new_bill(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await set_rls_gym(db_session, gym_a.id)
    c_phone = KhataCustomer(
        id=uuid4(), gymId=UUID(gym_a.id), name="Asha Real", phone="+919210000001", isDeleted=False
    )
    c_name = KhataCustomer(
        id=uuid4(), gymId=UUID(gym_a.id), name="Ravi Real", phone="+919210000002", isDeleted=False
    )
    db_session.add_all([c_phone, c_name])
    await db_session.commit()

    # First import: bill R-1 has a name/phone conflict. Resolve and import it.
    job1 = await _create_draft(client, gym_a.owner_headers)
    sales1 = _fill_template_bytes(
        "sales",
        [["R-1", "20/12/2026", "Ravi Real", "9210000001", "Bar", 1, 200, 200, 200, "CASH"]],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job1, "sales", sales1)).status_code == 200
    prev1 = (await client.get(f"/api/migration/jobs/{job1}/preview", headers=gym_a.owner_headers)).json()
    assert len(prev1["customerConflicts"]) == 1
    assert (
        await client.patch(
            f"/api/migration/jobs/{job1}/sales/{prev1['customerConflicts'][0]['billKey']}",
            headers=gym_a.owner_headers,
            json={"customerChoice": "phone"},
        )
    ).status_code == 200
    assert (await client.post(f"/api/migration/jobs/{job1}/import", headers=gym_a.owner_headers)).status_code == 200

    # Second import: same conflicting bill R-1 plus a new bill R-2.
    job2 = await _create_draft(client, gym_a.owner_headers)
    sales2 = _fill_template_bytes(
        "sales",
        [
            ["R-1", "20/12/2026", "Ravi Real", "9210000001", "Bar", 1, 200, 200, 200, "CASH"],
            ["R-2", "21/12/2026", "Asha Real", "9210000001", "Whey", 1, 500, 500, 500, "CASH"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job2, "sales", sales2)).status_code == 200
    prev2 = (await client.get(f"/api/migration/jobs/{job2}/preview", headers=gym_a.owner_headers)).json()
    assert prev2["canImport"] is True
    assert prev2["customerConflicts"] == []
    assert prev2["steps"]["sales"]["existingCount"] == 1
    assert prev2["steps"]["sales"]["newCount"] == 1

    imp2 = await client.post(f"/api/migration/jobs/{job2}/import", headers=gym_a.owner_headers)
    assert imp2.status_code == 200
    assert imp2.json()["counts"]["salesCreated"] == 1


async def test_repeat_import_ambiguous_transactions_existing_and_new_order(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await set_rls_gym(db_session, gym_a.id)
    c1 = KhataCustomer(
        id=uuid4(), gymId=UUID(gym_a.id), name="Dup Ledger", phone="+919220000001", isDeleted=False
    )
    c2 = KhataCustomer(
        id=uuid4(), gymId=UUID(gym_a.id), name="Dup Ledger", phone="+919220000002", isDeleted=False
    )
    db_session.add_all([c1, c2])
    await db_session.commit()

    # Import 1: two equal rows on the same day assigned to c1.
    job1 = await _create_draft(client, gym_a.owner_headers)
    tx1 = _fill_template_bytes(
        "transactions",
        [
            ["10/12/2026", "Dup Ledger", "", 400, "", "First"],
            ["10/12/2026", "Dup Ledger", "", 400, "", "Second"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job1, "transactions", tx1)).status_code == 200
    p1 = await client.patch(
        f"/api/migration/jobs/{job1}/steps/transactions/rows/t-1",
        headers=gym_a.owner_headers,
        json={"customerId": str(c1.id), "applyToSameNameAndPhone": True},
    )
    assert p1.status_code == 200
    assert (await client.post(f"/api/migration/jobs/{job1}/import", headers=gym_a.owner_headers)).status_code == 200

    # Import 2: same two equal rows plus one new row for Dup Ledger and one unambiguous new row.
    job2 = await _create_draft(client, gym_a.owner_headers)
    tx2 = _fill_template_bytes(
        "transactions",
        [
            ["10/12/2026", "Dup Ledger", "", 400, "", "First"],
            ["10/12/2026", "Dup Ledger", "", 400, "", "Second"],
            ["12/12/2026", "Dup Ledger", "", 250, "", "New ambiguous"],
            ["12/12/2026", "Fresh User", "9220000099", 150, "", "New clear"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job2, "transactions", tx2)).status_code == 200
    prev2 = (await client.get(f"/api/migration/jobs/{job2}/preview", headers=gym_a.owner_headers)).json()
    assert prev2["canImport"] is False
    assert prev2["steps"]["transactions"]["existingCount"] == 2
    assert prev2["steps"]["transactions"]["newCount"] == 1
    assert len(prev2["customerConflicts"]) == 1
    conflict = prev2["customerConflicts"][0]
    assert conflict["rowNumber"] == 3
    assert conflict["candidates"][0]["id"] == str(c1.id)

    # Resolve the new ambiguous row to c1 and import: both new rows are added.
    assert (
        await client.patch(
            f"/api/migration/jobs/{job2}/steps/transactions/rows/{conflict['rowKey']}",
            headers=gym_a.owner_headers,
            json={"customerId": str(c1.id)},
        )
    ).status_code == 200
    imp2 = await client.post(f"/api/migration/jobs/{job2}/import", headers=gym_a.owner_headers)
    assert imp2.status_code == 200
    assert imp2.json()["counts"]["entriesCreated"] == 2

    # When both candidates already have the same entry, preview keeps the question.
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        KhataEntry(
            id=uuid4(),
            gymId=UUID(gym_a.id),
            customerId=c2.id,
            entryType="GAVE",
            amount=Decimal("400.00"),
            entryDate=date(2026, 12, 10),
            seq=1,
            source="OLD_RECORD",
            sourceKey=f"entry:{c2.id}:2026-12-10:GAVE:400.00:1",
            isDeleted=False,
        )
    )
    await db_session.commit()

    job3 = await _create_draft(client, gym_a.owner_headers)
    tx3 = _fill_template_bytes(
        "transactions",
        [["10/12/2026", "Dup Ledger", "", 400, "", "Shared"]],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job3, "transactions", tx3)).status_code == 200
    prev3 = (await client.get(f"/api/migration/jobs/{job3}/preview", headers=gym_a.owner_headers)).json()
    assert prev3["canImport"] is False
    assert len(prev3["customerConflicts"]) == 1


async def test_unchanged_template_upload_returns_helpful_422(client: AsyncClient, gym_a: GymContext):
    job_id = await _create_draft(client, gym_a.owner_headers)
    for step in VALID_STEPS:
        raw_tpl = build_template_xlsx(step)
        res = await _upload_step(client, gym_a.owner_headers, job_id, step, raw_tpl, f"{step}.xlsx")
        assert res.status_code == 422
        assert res.json()["detail"] == (
            "The file has only the example rows. Fill in your own rows and upload it again."
        )

    # Header-only customers file (examples deleted) keeps the empty-rows message.
    empty_tpl = _fill_template_bytes("customers", [], keep_examples=False)
    res_empty = await _upload_step(client, gym_a.owner_headers, job_id, "customers", empty_tpl, "empty.xlsx")
    assert res_empty.status_code == 422
    assert res_empty.json()["detail"] == "No customer rows found in Excel file."


async def test_customers_duplicate_in_file_conflicts_and_choices(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    # Job 1: duplicate phone and duplicate name without phone -> customerConflicts, choice 'file' sums balances.
    job1_id = await _create_draft(client, gym_a.owner_headers)
    tx_bytes = _fill_template_bytes(
        "transactions",
        [
            ["10/12/2026", "Asha Dup", "9820000001", 500, "", "Summed phone"],
            ["10/12/2026", "NoPhone Dup", "", 150, "", "Summed nameless"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job1_id, "transactions", tx_bytes)).status_code == 200

    await set_rls_gym(db_session, gym_a.id)
    job1 = (await db_session.execute(select(MigrationJob).where(MigrationJob.id == UUID(job1_id)))).scalars().first()
    job1.steps = {
        **(job1.steps or {}),
        "customers": {
            "format": "pdf",
            "rows": [
                {"rowIndex": 1, "rowKey": "c-1", "name": "Asha Dup", "phone": "+919820000001", "amount": "300.00", "side": "GET", "problem": None},
                {"rowIndex": 2, "rowKey": "c-2", "name": "Asha Branch", "phone": "+919820000001", "amount": "200.00", "side": "GET", "problem": None},
                {"rowIndex": 3, "rowKey": "c-3", "name": "NoPhone Dup", "phone": None, "amount": "100.00", "side": "GET", "problem": None},
                {"rowIndex": 4, "rowKey": "c-4", "name": "NoPhone Dup", "phone": None, "amount": "50.00", "side": "GET", "problem": None},
            ],
            "totals": {"count": 4, "withPhone": 2, "withoutPhone": 2, "youGetTotal": "650.00", "youGiveTotal": "0.00"},
            "warnings": [],
        },
    }
    await db_session.commit()

    prev1 = (await client.get(f"/api/migration/jobs/{job1_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev1["canImport"] is False
    cust_conflicts = [c for c in prev1["customerConflicts"] if c["step"] == "customers"]
    assert {c["rowKey"] for c in cust_conflicts} == {"c-2", "c-4"}
    c2_conf = next(c for c in cust_conflicts if c["rowKey"] == "c-2")
    c4_conf = next(c for c in cust_conflicts if c["rowKey"] == "c-4")
    assert len(c2_conf["candidates"]) == 1
    assert len(c4_conf["candidates"]) == 1

    p_c2 = await client.patch(
        f"/api/migration/jobs/{job1_id}/steps/customers/rows/c-2",
        headers=gym_a.owner_headers,
        json={"customerChoice": "file", "customerKey": c2_conf["candidates"][0]["customerKey"]},
    )
    assert p_c2.status_code == 200
    p_c4 = await client.patch(
        f"/api/migration/jobs/{job1_id}/steps/customers/rows/c-4",
        headers=gym_a.owner_headers,
        json={"customerChoice": "file", "customerKey": c4_conf["candidates"][0]["customerKey"]},
    )
    assert p_c4.status_code == 200

    prev1_ok = (await client.get(f"/api/migration/jobs/{job1_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev1_ok["canImport"] is True
    assert prev1_ok["balanceMismatchCount"] == 0
    assert prev1_ok["steps"]["customers"]["newCount"] == 2

    imp1 = await client.post(f"/api/migration/jobs/{job1_id}/import", headers=gym_a.owner_headers)
    assert imp1.status_code == 200
    assert imp1.json()["counts"]["customersCreated"] == 2

    # Job 2: choice 'new' with another name on a used phone keeps the phone and adds no warning.
    job2_id = await _create_draft(client, gym_a.owner_headers)
    cust2 = _fill_template_bytes(
        "customers",
        [
            ["Fresh Phone", "9820000010"],
            ["Second Same Phone", "9820000010"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job2_id, "customers", cust2)).status_code == 200
    p_new = await client.patch(
        f"/api/migration/jobs/{job2_id}/steps/customers/rows/c-2",
        headers=gym_a.owner_headers,
        json={"customerChoice": "new"},
    )
    assert p_new.status_code == 200

    prev2 = (await client.get(f"/api/migration/jobs/{job2_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev2["canImport"] is True
    assert prev2["steps"]["customers"]["newCount"] == 2
    assert not any("without phone" in w.lower() for w in prev2["warnings"])

    imp2 = await client.post(f"/api/migration/jobs/{job2_id}/import", headers=gym_a.owner_headers)
    assert imp2.status_code == 200
    assert imp2.json()["counts"]["customersCreated"] == 2

    await set_rls_gym(db_session, gym_a.id)
    db_session.expire_all()
    second_cust = (
        await db_session.execute(
            select(KhataCustomer).where(
                KhataCustomer.gymId == UUID(gym_a.id),
                KhataCustomer.name == "Second Same Phone",
            )
        )
    ).scalars().first()
    assert second_cust is not None
    assert second_cust.phone == "+919820000010"


async def test_skip_problem_rows_clear_phone_and_balance_check(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    job_id = await _create_draft(client, gym_a.owner_headers)

    # Upload 4 steps with problem rows.
    cust_bytes = _fill_template_bytes(
        "customers",
        [
            ["Good Phone User", "9821000001"],
            ["Bad Phone User", "12345"],
            ["", "9821000002"],
        ],
        keep_examples=False,
    )
    stock_bytes = _fill_template_bytes(
        "stock",
        [
            ["Valid Whey", 2, 1000, 700],
            ["Bad Money Whey", 3, "abc", 500],
        ],
        keep_examples=False,
    )
    tx_bytes = _fill_template_bytes(
        "transactions",
        [
            ["10/12/2026", "Good Phone User", "9821000001", 300, "", "Ok tx"],
            ["not-a-date", "Good Phone User", "9821000001", 200, "", "Bad date tx"],
        ],
        keep_examples=False,
    )
    sales_bytes = _make_sales_export_xlsx_bytes(
        [
            [1, "10 Dec 26", "Good Phone User", "9821000001", "10", "SALE_INVOICE", "-", "PAID", 500, 500, 0],
            ["BAD", "11 Dec 26", "Bad Sno User", "9821000003", "11", "SALE_INVOICE", "-", "PAID", 250, 250, 0],
            ["Total", "", "", "", "", "", "", "", 750, 750, 0],
        ],
        [
            [1, "Valid Whey", "", 1, "PCS", 500, 0, 0, 500],
            [2, "Shaker", "", 1, "PCS", 250, 0, 0, 250],
        ],
    )

    assert (await _upload_step(client, gym_a.owner_headers, job_id, "customers", cust_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "stock", stock_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "transactions", tx_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "sales", sales_bytes)).status_code == 200

    # Clear bad phone on c-2, skip c-3, s-2, t-2, b-2.
    r_cp = await client.patch(
        f"/api/migration/jobs/{job_id}/steps/customers/rows/c-2",
        headers=gym_a.owner_headers,
        json={"clearPhone": True},
    )
    assert r_cp.status_code == 200
    assert r_cp.json()["phone"] is None
    assert r_cp.json()["problem"] is None

    for step, row_key in (
        ("customers", "c-3"),
        ("stock", "s-2"),
        ("transactions", "t-2"),
        ("sales", "b-2"),
    ):
        r_skip = await client.patch(
            f"/api/migration/jobs/{job_id}/steps/{step}/rows/{row_key}",
            headers=gym_a.owner_headers,
            json={"skip": True},
        )
        assert r_skip.status_code == 200
        assert r_skip.json()["skipped"] is True

    prev = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev["canImport"] is True
    assert prev["steps"]["customers"]["skippedCount"] == 1
    assert prev["steps"]["stock"]["skippedCount"] == 1
    assert prev["steps"]["transactions"]["skippedCount"] == 1
    assert prev["steps"]["sales"]["skippedCount"] == 1
    assert prev["steps"]["transactions"]["skippedAmount"] == "200.00"
    assert prev["steps"]["sales"]["skippedAmount"] == "250.00"
    assert any("200.00" in w and "skipped" in w.lower() for w in prev["warnings"])
    assert any("250.00" in w and "skipped" in w.lower() for w in prev["warnings"])

    # Unskipping s-2 brings its block back; skipping again clears it.
    r_unskip = await client.patch(
        f"/api/migration/jobs/{job_id}/steps/stock/rows/s-2",
        headers=gym_a.owner_headers,
        json={"skip": False},
    )
    assert r_unskip.status_code == 200
    prev_blocked = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev_blocked["canImport"] is False
    assert prev_blocked["steps"]["stock"]["skippedCount"] == 0
    assert (
        await client.patch(
            f"/api/migration/jobs/{job_id}/steps/stock/rows/s-2",
            headers=gym_a.owner_headers,
            json={"skip": True},
        )
    ).status_code == 200

    imp = await client.post(f"/api/migration/jobs/{job_id}/import", headers=gym_a.owner_headers)
    assert imp.status_code == 200
    assert imp.json()["counts"] == {
        "customersCreated": 2,
        "stockCreated": 1,
        "entriesCreated": 1,
        "salesCreated": 1,
    }

    # Balance check: skipping a transaction row leaves the balance difference visible.
    job2_id = await _create_draft(client, gym_a.owner_headers)
    tx2 = _fill_template_bytes(
        "transactions",
        [
            ["10/12/2026", "Bal Check User", "9821000010", 300, "", "Row 1"],
            ["11/12/2026", "Bal Check User", "9821000010", 200, "", "Row 2"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job2_id, "transactions", tx2)).status_code == 200
    await set_rls_gym(db_session, gym_a.id)
    job2 = (await db_session.execute(select(MigrationJob).where(MigrationJob.id == UUID(job2_id)))).scalars().first()
    job2.steps = {
        **(job2.steps or {}),
        "customers": {
            "format": "pdf",
            "rows": [
                {"rowIndex": 1, "rowKey": "c-1", "name": "Bal Check User", "phone": "+919821000010", "amount": "500.00", "side": "GET", "problem": None}
            ],
            "totals": {"count": 1, "withPhone": 1, "withoutPhone": 0, "youGetTotal": "500.00", "youGiveTotal": "0.00"},
            "warnings": [],
        },
    }
    await db_session.commit()

    assert (
        await client.patch(
            f"/api/migration/jobs/{job2_id}/steps/transactions/rows/t-2",
            headers=gym_a.owner_headers,
            json={"skip": True},
        )
    ).status_code == 200
    prev2 = (await client.get(f"/api/migration/jobs/{job2_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev2["canImport"] is False
    assert prev2["balanceMismatchCount"] == 1
    assert prev2["balanceChecks"][0]["difference"] == "200.00"


async def test_apply_to_same_name_and_phone_skips_existing_rows(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await set_rls_gym(db_session, gym_a.id)
    cust_a = KhataCustomer(id=uuid4(), gymId=UUID(gym_a.id), name="Same Name", phone=None, isDeleted=False)
    cust_b = KhataCustomer(id=uuid4(), gymId=UUID(gym_a.id), name="Same Name", phone=None, isDeleted=False)
    db_session.add_all([cust_a, cust_b])
    await db_session.commit()

    # First file: two old rows imported for customer A.
    job1 = await _create_draft(client, gym_a.owner_headers)
    tx1 = _fill_template_bytes(
        "transactions",
        [
            ["10/12/2026", "Same Name", "", 400, "", "Old A 1"],
            ["11/12/2026", "Same Name", "", 500, "", "Old A 2"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job1, "transactions", tx1)).status_code == 200
    p1 = await client.patch(
        f"/api/migration/jobs/{job1}/steps/transactions/rows/t-1",
        headers=gym_a.owner_headers,
        json={"customerId": str(cust_a.id), "applyToSameNameAndPhone": True},
    )
    assert p1.status_code == 200
    assert (await client.post(f"/api/migration/jobs/{job1}/import", headers=gym_a.owner_headers)).status_code == 200

    # Second file: old rows of A plus one new row; user selects B for all.
    job2 = await _create_draft(client, gym_a.owner_headers)
    tx2 = _fill_template_bytes(
        "transactions",
        [
            ["10/12/2026", "Same Name", "", 400, "", "Old A 1"],
            ["11/12/2026", "Same Name", "", 500, "", "Old A 2"],
            ["12/12/2026", "Same Name", "", 250, "", "New B 1"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job2, "transactions", tx2)).status_code == 200
    prev2 = (await client.get(f"/api/migration/jobs/{job2}/preview", headers=gym_a.owner_headers)).json()
    assert prev2["steps"]["transactions"]["existingCount"] == 2
    assert len(prev2["customerConflicts"]) == 1
    assert prev2["customerConflicts"][0]["rowKey"] == "t-3"

    p2 = await client.patch(
        f"/api/migration/jobs/{job2}/steps/transactions/rows/t-3",
        headers=gym_a.owner_headers,
        json={"customerId": str(cust_b.id), "applyToSameNameAndPhone": True},
    )
    assert p2.status_code == 200
    assert p2.json()["updatedCount"] == 1

    imp2 = await client.post(f"/api/migration/jobs/{job2}/import", headers=gym_a.owner_headers)
    assert imp2.status_code == 200
    assert imp2.json()["counts"]["entriesCreated"] == 1

    await set_rls_gym(db_session, gym_a.id)
    a_count = await db_session.scalar(
        select(func.count(KhataEntry.id)).where(KhataEntry.customerId == cust_a.id, KhataEntry.isDeleted == False)
    )
    b_count = await db_session.scalar(
        select(func.count(KhataEntry.id)).where(KhataEntry.customerId == cust_b.id, KhataEntry.isDeleted == False)
    )
    assert a_count == 2
    assert b_count == 1


async def test_customers_step_one_sided_missing_phone_ambiguous_and_fill_phone(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await set_rls_gym(db_session, gym_a.id)
    c_with_phone = KhataCustomer(
        id=uuid4(), gymId=UUID(gym_a.id), name="With Phone", phone="+919830000001", isDeleted=False
    )
    c_no_phone = KhataCustomer(
        id=uuid4(), gymId=UUID(gym_a.id), name="No Phone", phone=None, isDeleted=False
    )
    db_session.add_all([c_with_phone, c_no_phone])
    await db_session.commit()

    # 1) File row without phone + DB with phone -> ambiguous.
    # 2) File row with phone + DB without phone -> ambiguous; choosing existing fills DB phone.
    # 3) File row with a different phone -> two people, no conflict.
    job1 = await _create_draft(client, gym_a.owner_headers)
    cust_bytes = _fill_template_bytes(
        "customers",
        [
            ["With Phone", ""],
            ["No Phone", "9830000002"],
            ["With Phone", "9830000099"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job1, "customers", cust_bytes)).status_code == 200
    prev1 = (await client.get(f"/api/migration/jobs/{job1}/preview", headers=gym_a.owner_headers)).json()
    assert prev1["canImport"] is False
    assert {c["rowKey"] for c in prev1["customerConflicts"]} == {"c-1", "c-2"}
    assert prev1["steps"]["customers"]["newCount"] == 1

    # Choose existing for c-1 (DB has phone) and existing for c-2 (DB has no phone -> fill from file).
    assert (
        await client.patch(
            f"/api/migration/jobs/{job1}/steps/customers/rows/c-1",
            headers=gym_a.owner_headers,
            json={"customerChoice": "existing", "customerId": str(c_with_phone.id)},
        )
    ).status_code == 200
    assert (
        await client.patch(
            f"/api/migration/jobs/{job1}/steps/customers/rows/c-2",
            headers=gym_a.owner_headers,
            json={"customerChoice": "existing", "customerId": str(c_no_phone.id)},
        )
    ).status_code == 200

    imp1 = await client.post(f"/api/migration/jobs/{job1}/import", headers=gym_a.owner_headers)
    assert imp1.status_code == 200
    assert imp1.json()["counts"]["customersCreated"] == 1

    await set_rls_gym(db_session, gym_a.id)
    c_no_phone_id = c_no_phone.id  # Read the id before expire_all.
    db_session.expire_all()
    updated_c_no_phone = (
        await db_session.execute(select(KhataCustomer).where(KhataCustomer.id == c_no_phone_id))
    ).scalars().first()
    assert updated_c_no_phone.phone == "+919830000002"

    # Repeat import of a file containing a same-name pair (one with phone, one without) gives 0 questions.
    job2 = await _create_draft(client, gym_a.owner_headers)
    pair_bytes = _fill_template_bytes(
        "customers",
        [
            ["Repeat Pair", "9830000010"],
            ["Repeat Pair", ""],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job2, "customers", pair_bytes)).status_code == 200
    assert (await client.post(f"/api/migration/jobs/{job2}/import", headers=gym_a.owner_headers)).status_code == 200

    job3 = await _create_draft(client, gym_a.owner_headers)
    assert (await _upload_step(client, gym_a.owner_headers, job3, "customers", pair_bytes)).status_code == 200
    prev3 = (await client.get(f"/api/migration/jobs/{job3}/preview", headers=gym_a.owner_headers)).json()
    assert prev3["canImport"] is True
    assert prev3["customerConflicts"] == []
    assert prev3["steps"]["customers"]["existingCount"] == 2
    assert prev3["steps"]["customers"]["newCount"] == 0


def test_future_dates_ist_sales_export_and_transactions_pdf(monkeypatch):
    class _FakeDatetime:
        @classmethod
        def now(cls, tz=None):
            # 2099-06-14 19:00 UTC == 2099-06-15 00:30 IST.
            utc_instant = datetime(2099, 6, 14, 19, 0, tzinfo=timezone.utc)
            return utc_instant.astimezone(tz) if tz else utc_instant.replace(tzinfo=None)

    monkeypatch.setattr(khata_schema, "datetime", _FakeDatetime)

    # Sales export: 15/06/2099 is today in IST (ok); 16/06/2099 is tomorrow in IST (problem).
    sales_export = _make_sales_export_xlsx_bytes(
        [
            [1, "15/06/2099", "Today Buyer", "9835000001", "1", "SALE_INVOICE", "-", "PAID", 100, 100, 0],
            [2, "16/06/2099", "Future Buyer", "9835000002", "2", "SALE_INVOICE", "-", "PAID", 200, 200, 0],
            ["Total", "", "", "", "", "", "", "", 300, 300, 0],
        ],
        [
            [1, "Bar", "", 1, "PCS", 100, 0, 0, 100],
            [2, "Whey", "", 1, "PCS", 200, 0, 0, 200],
        ],
    )
    sa_parsed = parse_step_file("sales", sales_export)
    assert sa_parsed["rows"][0]["problem"] is None
    assert sa_parsed["rows"][1]["problem"] is not None
    assert "future" in sa_parsed["rows"][1]["problem"].lower()

    # Transactions PDF: 15 Jun 2099 is today in IST (ok); 16 Jun 2099 is tomorrow in IST (problem).
    tx_pdf = _build_minimal_pdf([
        [
            (14, 22, "Shop"),
            (14, 40, "Account Statement"),
            (14, 70, "No. of Entries: 2 (All)"),
            (14, 84, "Total Debit(-) 300.00 Total Credit(+) 0.00"),
            (34, 91, "Date"),
            (105, 91, "Name"),
            (237, 91, "Details"),
            (410, 91, "Debit(-)"),
            (520, 91, "Credit(+)"),
            (34, 122, "June 2099"),
            (34, 154, "15"),
            (49, 154, "Jun"),
            (105, 154, "Today Ledger"),
            (410, 154, "100.00"),
            (34, 184, "16"),
            (49, 184, "Jun"),
            (105, 184, "Future Ledger"),
            (410, 184, "200.00"),
        ]
    ])
    tx_parsed = parse_step_file("transactions", tx_pdf)
    assert tx_parsed["rows"][0]["problem"] is None
    assert tx_parsed["rows"][1]["problem"] is not None
    assert "future" in tx_parsed["rows"][1]["problem"].lower()


async def test_sale_source_key_uses_original_name_and_phone_without_bill_number(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await set_rls_gym(db_session, gym_a.id)
    asha = KhataCustomer(id=uuid4(), gymId=UUID(gym_a.id), name="Asha Target", phone="+919840000001", isDeleted=False)
    ravi = KhataCustomer(id=uuid4(), gymId=UUID(gym_a.id), name="Ravi Target", phone="+919840000002", isDeleted=False)
    dup1 = KhataCustomer(id=uuid4(), gymId=UUID(gym_a.id), name="Dup NoBill", phone="+919840000003", isDeleted=False)
    dup2 = KhataCustomer(id=uuid4(), gymId=UUID(gym_a.id), name="Dup NoBill", phone="+919840000004", isDeleted=False)
    db_session.add_all([asha, ravi, dup1, dup2])
    await db_session.commit()

    # Two bills without bill numbers that have customer conflicts resolved via PATCH.
    sales_bytes = _fill_template_bytes(
        "sales",
        [
            ["", "20/12/2026", "Ravi Target", "9840000001", "Bar", 1, 200, 200, 200, "CASH"],
            ["", "21/12/2026", "Dup NoBill", "", "Whey", 1, 500, 500, 500, "CASH"],
        ],
        keep_examples=False,
    )
    job1 = await _create_draft(client, gym_a.owner_headers)
    assert (await _upload_step(client, gym_a.owner_headers, job1, "sales", sales_bytes)).status_code == 200

    assert (
        await client.patch(
            f"/api/migration/jobs/{job1}/sales/b-1",
            headers=gym_a.owner_headers,
            json={"customerChoice": "phone"},
        )
    ).status_code == 200
    assert (
        await client.patch(
            f"/api/migration/jobs/{job1}/sales/b-2",
            headers=gym_a.owner_headers,
            json={"customerId": str(dup1.id)},
        )
    ).status_code == 200

    imp1 = await client.post(f"/api/migration/jobs/{job1}/import", headers=gym_a.owner_headers)
    assert imp1.status_code == 200
    assert imp1.json()["counts"]["salesCreated"] == 2

    # Repeat upload of the exact same sales file: both bills must count as existing with 0 conflicts.
    job2 = await _create_draft(client, gym_a.owner_headers)
    assert (await _upload_step(client, gym_a.owner_headers, job2, "sales", sales_bytes)).status_code == 200
    prev2 = (await client.get(f"/api/migration/jobs/{job2}/preview", headers=gym_a.owner_headers)).json()
    assert prev2["canImport"] is True
    assert prev2["customerConflicts"] == []
    assert prev2["steps"]["sales"]["existingCount"] == 2
    assert prev2["steps"]["sales"]["newCount"] == 0


async def test_deleted_khata_customer_soft_deletes_sales_and_allows_reimport(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    job1 = await _create_draft(client, gym_a.owner_headers)
    c_bytes = _fill_template_bytes("customers", [["Del Sale User", "9850000001"]], keep_examples=False)
    tx_bytes = _fill_template_bytes(
        "transactions",
        [
            ["10/12/2026", "Del Sale User", "9850000001", 500, "", "Credit"],
            ["11/12/2026", "Del Sale User", "9850000001", "", 500, "Paid"],
        ],
        keep_examples=False,
    )
    sa_bytes = _fill_template_bytes(
        "sales",
        [["DS-1", "10/12/2026", "Del Sale User", "9850000001", "Whey", 1, 500, 500, 500, "CASH"]],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job1, "customers", c_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job1, "transactions", tx_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job1, "sales", sa_bytes)).status_code == 200
    assert (await client.post(f"/api/migration/jobs/{job1}/import", headers=gym_a.owner_headers)).status_code == 200

    await set_rls_gym(db_session, gym_a.id)
    cust = (
        await db_session.execute(
            select(KhataCustomer).where(KhataCustomer.gymId == UUID(gym_a.id), KhataCustomer.name == "Del Sale User")
        )
    ).scalars().first()
    assert cust is not None

    del_res = await client.delete(f"/api/khata/customers/{cust.id}", headers=gym_a.owner_headers)
    assert del_res.status_code == 204

    db_session.expire_all()
    soft_sale = (
        await db_session.execute(select(KhataSale).where(KhataSale.gymId == UUID(gym_a.id), KhataSale.billNumber == "DS-1"))
    ).scalars().first()
    assert soft_sale is not None
    assert soft_sale.isDeleted is True
    assert soft_sale.deletedAt is not None

    # A new import adds the bill of the deleted customer again.
    sa2_bytes = _fill_template_bytes(
        "sales",
        [
            ["DS-1", "10/12/2026", "Del Sale User", "9850000001", "Whey", 1, 500, 500, 500, "CASH"],
        ],
        keep_examples=False,
    )
    job2 = await _create_draft(client, gym_a.owner_headers)
    assert (await _upload_step(client, gym_a.owner_headers, job2, "sales", sa2_bytes)).status_code == 200
    prev2 = (await client.get(f"/api/migration/jobs/{job2}/preview", headers=gym_a.owner_headers)).json()
    assert prev2["steps"]["sales"]["existingCount"] == 0
    assert prev2["steps"]["sales"]["newCount"] == 1
    imp2 = await client.post(f"/api/migration/jobs/{job2}/import", headers=gym_a.owner_headers)
    assert imp2.status_code == 200
    assert imp2.json()["counts"]["salesCreated"] == 1


async def test_customers_saved_phone_other_name_conflict_new_and_existing(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await set_rls_gym(db_session, gym_a.id)
    first = KhataCustomer(
        id=uuid4(), gymId=UUID(gym_a.id), name="Dad Saved", phone="+919860000001", isDeleted=False
    )
    db_session.add(first)
    await db_session.flush()
    db_session.add(
        KhataEntry(
            id=uuid4(),
            gymId=UUID(gym_a.id),
            customerId=first.id,
            entryType="GAVE",
            amount=Decimal("500.00"),
            entryDate=date(2026, 12, 1),
            seq=1,
            source="MANUAL",
            isDeleted=False,
        )
    )
    first_id = first.id
    await db_session.commit()

    # Conflict blocks preview and import with 409.
    job1 = await _create_draft(client, gym_a.owner_headers)
    cust1 = _fill_template_bytes("customers", [["Son New", "9860000001"]], keep_examples=False)
    assert (await _upload_step(client, gym_a.owner_headers, job1, "customers", cust1)).status_code == 200

    prev1 = (await client.get(f"/api/migration/jobs/{job1}/preview", headers=gym_a.owner_headers)).json()
    assert prev1["canImport"] is False
    assert len(prev1["customerConflicts"]) == 1
    assert prev1["customerConflicts"][0]["candidates"][0]["id"] == str(first_id)
    assert "Dad Saved" in prev1["customerConflicts"][0]["error"]

    blocked = await client.post(f"/api/migration/jobs/{job1}/import", headers=gym_a.owner_headers)
    assert blocked.status_code == 409

    # Choice 'new' saves a second customer with the same phone.
    p_new = await client.patch(
        f"/api/migration/jobs/{job1}/steps/customers/rows/c-1",
        headers=gym_a.owner_headers,
        json={"customerChoice": "new"},
    )
    assert p_new.status_code == 200
    imp1 = await client.post(f"/api/migration/jobs/{job1}/import", headers=gym_a.owner_headers)
    assert imp1.status_code == 200
    assert imp1.json()["counts"]["customersCreated"] == 1

    await set_rls_gym(db_session, gym_a.id)
    same_phone = (
        await db_session.execute(
            select(KhataCustomer).where(
                KhataCustomer.gymId == UUID(gym_a.id),
                KhataCustomer.phone == "+919860000001",
                KhataCustomer.isDeleted == False,
            )
        )
    ).scalars().all()
    assert {c.name for c in same_phone} == {"Dad Saved", "Son New"}

    first_res = await client.get(f"/api/khata/customers/{first_id}", headers=gym_a.owner_headers)
    assert first_res.status_code == 200
    assert Decimal(str(first_res.json()["balance"])) == Decimal("500.00")

    # Choice 'existing' makes no new customer.
    job2 = await _create_draft(client, gym_a.owner_headers)
    cust2 = _fill_template_bytes("customers", [["Alias Name", "9860000001"]], keep_examples=False)
    assert (await _upload_step(client, gym_a.owner_headers, job2, "customers", cust2)).status_code == 200
    p_existing = await client.patch(
        f"/api/migration/jobs/{job2}/steps/customers/rows/c-1",
        headers=gym_a.owner_headers,
        json={"customerChoice": "existing", "customerId": str(first_id)},
    )
    assert p_existing.status_code == 200
    imp2 = await client.post(f"/api/migration/jobs/{job2}/import", headers=gym_a.owner_headers)
    assert imp2.status_code == 200
    assert imp2.json()["counts"]["customersCreated"] == 0


async def test_family_member_one_patch_resolves_customers_tx_and_sale(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await set_rls_gym(db_session, gym_a.id)
    saved = KhataCustomer(
        id=uuid4(), gymId=UUID(gym_a.id), name="Dad Saved", phone="+919861000001", isDeleted=False
    )
    db_session.add(saved)
    await db_session.commit()

    job_id = await _create_draft(client, gym_a.owner_headers)
    cust_bytes = _fill_template_bytes("customers", [["Son Family", "9861000001"]], keep_examples=False)
    tx_bytes = _fill_template_bytes(
        "transactions",
        [
            ["10/12/2026", "Son Family", "9861000001", 300, "", "Entry 1"],
            ["11/12/2026", "Son Family", "9861000001", "", 100, "Entry 2"],
        ],
        keep_examples=False,
    )
    sales_bytes = _fill_template_bytes(
        "sales",
        [["FM-1", "10/12/2026", "Son Family", "9861000001", "Whey", 1, 300, 300, 100, "CASH"]],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "customers", cust_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "transactions", tx_bytes)).status_code == 200
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "sales", sales_bytes)).status_code == 200

    prev = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev["canImport"] is False
    assert len(prev["customerConflicts"]) == 4

    p_new = await client.patch(
        f"/api/migration/jobs/{job_id}/steps/customers/rows/c-1",
        headers=gym_a.owner_headers,
        json={"customerChoice": "new", "applyToSameNameAndPhone": True},
    )
    assert p_new.status_code == 200
    assert p_new.json()["updatedCount"] == 4

    prev_ok = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev_ok["canImport"] is True
    assert prev_ok["customerConflicts"] == []
    assert prev_ok["steps"]["customers"]["newCount"] == 1

    imp = await client.post(f"/api/migration/jobs/{job_id}/import", headers=gym_a.owner_headers)
    assert imp.status_code == 200
    assert imp.json()["counts"] == {
        "customersCreated": 1,
        "stockCreated": 0,
        "entriesCreated": 2,
        "salesCreated": 1,
    }

    await set_rls_gym(db_session, gym_a.id)
    son = (
        await db_session.execute(
            select(KhataCustomer).where(
                KhataCustomer.gymId == UUID(gym_a.id),
                KhataCustomer.name == "Son Family",
            )
        )
    ).scalars().first()
    assert son is not None
    assert son.phone == "+919861000001"

    entries = (
        await db_session.execute(select(KhataEntry).where(KhataEntry.gymId == UUID(gym_a.id)))
    ).scalars().all()
    assert len(entries) == 2
    assert all(e.customerId == son.id for e in entries)

    sales = (
        await db_session.execute(select(KhataSale).where(KhataSale.gymId == UUID(gym_a.id)))
    ).scalars().all()
    assert len(sales) == 1
    assert sales[0].customerId == son.id


async def test_second_import_same_customers_file_after_choice_new_has_no_conflict(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(
        KhataCustomer(
            id=uuid4(), gymId=UUID(gym_a.id), name="Dad Saved", phone="+919862000001", isDeleted=False
        )
    )
    await db_session.commit()

    cust_bytes = _fill_template_bytes("customers", [["Son Repeat", "9862000001"]], keep_examples=False)
    job1 = await _create_draft(client, gym_a.owner_headers)
    assert (await _upload_step(client, gym_a.owner_headers, job1, "customers", cust_bytes)).status_code == 200
    assert (
        await client.patch(
            f"/api/migration/jobs/{job1}/steps/customers/rows/c-1",
            headers=gym_a.owner_headers,
            json={"customerChoice": "new"},
        )
    ).status_code == 200
    imp1 = await client.post(f"/api/migration/jobs/{job1}/import", headers=gym_a.owner_headers)
    assert imp1.status_code == 200
    assert imp1.json()["counts"]["customersCreated"] == 1

    job2 = await _create_draft(client, gym_a.owner_headers)
    assert (await _upload_step(client, gym_a.owner_headers, job2, "customers", cust_bytes)).status_code == 200
    prev2 = (await client.get(f"/api/migration/jobs/{job2}/preview", headers=gym_a.owner_headers)).json()
    assert prev2["canImport"] is True
    assert prev2["customerConflicts"] == []
    assert prev2["steps"]["customers"]["existingCount"] == 1
    assert prev2["steps"]["customers"]["newCount"] == 0

    imp2 = await client.post(f"/api/migration/jobs/{job2}/import", headers=gym_a.owner_headers)
    assert imp2.status_code == 200
    assert imp2.json()["counts"]["customersCreated"] == 0


def test_nameless_row_with_shared_phone_asks_and_can_be_new():
    from services.khata_import.matching import _CustomerRegistry

    phone = "+919863000001"
    saved = [
        KhataCustomer(id=uuid4(), name=name, phone=phone, isDeleted=False)
        for name in ("Family One", "Family Two")
    ]
    registry = _CustomerRegistry(saved)

    res = registry.resolve(None, phone)
    assert res["status"] == "ambiguous"
    assert {c["id"] for c in res["candidates"]} == {str(c.id) for c in saved}

    # The owner can select "New customer" although the row has no name.
    new = registry.resolve(None, phone, user_resolution={"choice": "new"})
    assert new["status"] == "created"
    assert new["customer"]["phone"] == phone
    again = registry.resolve(None, phone, user_resolution={"choice": "new"})
    assert again["status"] == "matched"
    assert again["customer"] is new["customer"]


def test_nameless_row_asks_when_the_file_has_another_name_for_the_phone():
    from services.khata_import.matching import _CustomerRegistry

    phone = "+919863000002"
    registry = _CustomerRegistry([KhataCustomer(id=uuid4(), name="Only One", phone=phone, isDeleted=False)])
    registry.file_names_by_phone = {phone: {"only one"}}
    assert registry.resolve(None, phone)["status"] == "matched"
    registry.file_names_by_phone = {phone: {"only one", "sister"}}
    assert registry.resolve(None, phone)["status"] == "ambiguous"


@pytest.mark.parametrize("step", ["customers", "transactions"])
async def test_new_choice_uses_the_customer_that_was_added_before_the_import(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext, step: str
):
    await set_rls_gym(db_session, gym_a.id)
    gid = UUID(gym_a.id)
    phone = "+919865000001"
    db_session.add(KhataCustomer(id=uuid4(), gymId=gid, name="First Person", phone=phone, isDeleted=False))
    await db_session.commit()

    row = ["Second Person", "9865000001"]
    if step == "transactions":
        row = ["10/12/2026", *row, 250, "", "Note"]
    job_id = await _create_draft(client, gym_a.owner_headers)
    data = _fill_template_bytes(step, [row], keep_examples=False)
    assert (await _upload_step(client, gym_a.owner_headers, job_id, step, data)).status_code == 200
    url = f"/api/migration/jobs/{job_id}"
    conflict = (await client.get(f"{url}/preview", headers=gym_a.owner_headers)).json()["customerConflicts"][0]
    patched = await client.patch(
        f"{url}/steps/{step}/rows/{conflict['rowKey']}",
        headers=gym_a.owner_headers,
        json={"customerChoice": "new"},
    )
    assert patched.status_code == 200

    # The owner adds the same person by hand before the import.
    await set_rls_gym(db_session, gym_a.id)
    db_session.add(KhataCustomer(id=uuid4(), gymId=gid, name="Second Person", phone=phone, isDeleted=False))
    await db_session.commit()

    done = await client.post(f"{url}/import", headers=gym_a.owner_headers)
    assert done.status_code == 200, done.text
    assert done.json()["counts"]["customersCreated"] == 0


async def test_same_name_same_phone_twice_in_file_choice_new_drops_phone_and_warns(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    job_id = await _create_draft(client, gym_a.owner_headers)
    cust_bytes = _fill_template_bytes(
        "customers",
        [
            ["Same Twin", "9864000001"],
            ["Same Twin", "9864000001"],
        ],
        keep_examples=False,
    )
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "customers", cust_bytes)).status_code == 200

    prev1 = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev1["canImport"] is False
    assert len(prev1["customerConflicts"]) == 1
    assert prev1["customerConflicts"][0]["rowKey"] == "c-2"

    p_new = await client.patch(
        f"/api/migration/jobs/{job_id}/steps/customers/rows/c-2",
        headers=gym_a.owner_headers,
        json={"customerChoice": "new"},
    )
    assert p_new.status_code == 200

    prev2 = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev2["canImport"] is True
    assert prev2["steps"]["customers"]["newCount"] == 2
    assert any("without phone" in w.lower() for w in prev2["warnings"])

    imp = await client.post(f"/api/migration/jobs/{job_id}/import", headers=gym_a.owner_headers)
    assert imp.status_code == 200
    assert imp.json()["counts"]["customersCreated"] == 2

    await set_rls_gym(db_session, gym_a.id)
    twins = (
        await db_session.execute(
            select(KhataCustomer).where(
                KhataCustomer.gymId == UUID(gym_a.id),
                KhataCustomer.name == "Same Twin",
                KhataCustomer.isDeleted == False,
            )
        )
    ).scalars().all()
    assert len(twins) == 2
    assert sorted(t.phone or "" for t in twins) == ["", "+919864000001"]


async def test_name_without_phone_and_saved_phone_other_name_adds_phone_to_existing(
    client: AsyncClient, db_session: AsyncSession, gym_a: GymContext
):
    await set_rls_gym(db_session, gym_a.id)
    rahul = KhataCustomer(
        id=uuid4(), gymId=UUID(gym_a.id), name="Rahul", phone=None, isDeleted=False
    )
    other = KhataCustomer(
        id=uuid4(), gymId=UUID(gym_a.id), name="Priya", phone="+919865000001", isDeleted=False
    )
    db_session.add_all([rahul, other])
    rahul_id, other_id = rahul.id, other.id
    await db_session.commit()

    job_id = await _create_draft(client, gym_a.owner_headers)
    cust_bytes = _fill_template_bytes("customers", [["Rahul", "9865000001"]], keep_examples=False)
    assert (await _upload_step(client, gym_a.owner_headers, job_id, "customers", cust_bytes)).status_code == 200

    prev1 = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev1["canImport"] is False
    assert len(prev1["customerConflicts"]) == 1
    cands = prev1["customerConflicts"][0]["candidates"]
    assert [c["id"] for c in cands] == [str(other_id), str(rahul_id)]

    p_existing = await client.patch(
        f"/api/migration/jobs/{job_id}/steps/customers/rows/c-1",
        headers=gym_a.owner_headers,
        json={"customerChoice": "existing", "customerId": str(rahul_id)},
    )
    assert p_existing.status_code == 200

    prev2 = (await client.get(f"/api/migration/jobs/{job_id}/preview", headers=gym_a.owner_headers)).json()
    assert prev2["canImport"] is True
    assert prev2["steps"]["customers"]["existingCount"] == 1
    assert prev2["steps"]["customers"]["newCount"] == 0

    imp = await client.post(f"/api/migration/jobs/{job_id}/import", headers=gym_a.owner_headers)
    assert imp.status_code == 200
    assert imp.json()["counts"]["customersCreated"] == 0

    await set_rls_gym(db_session, gym_a.id)
    db_session.expire_all()
    updated_rahul = (
        await db_session.execute(select(KhataCustomer).where(KhataCustomer.id == rahul_id))
    ).scalars().first()
    assert updated_rahul is not None
    assert updated_rahul.phone == "+919865000001"
