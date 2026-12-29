"""Atomic import and safe undo execution for MigrationJob."""

from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import and_, delete, or_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core.audit_utils import log_audit
from models import (
    Invoice,
    InvoiceLineItem,
    KhataCustomer,
    KhataEntry,
    KhataSale,
    KhataSaleItem,
    MigrationJob,
    ProteinLot,
    ProteinStock,
)
from .matching import build_preview

_TWO_PLACES = Decimal("0.01")


class ImportBlockedError(Exception):
    """Raised when a migration job cannot be imported (HTTP 409)."""


class UndoBlockedError(Exception):
    """Raised when an imported migration job cannot be undone (HTTP 409)."""


def _q2(val: Decimal) -> Decimal:
    return val.quantize(_TWO_PLACES)


async def execute_import(
    db: AsyncSession,
    gym_id: UUID,
    job: MigrationJob,
    username: str,
) -> dict[str, Any]:
    """Import a locked DRAFT job inside the caller's single DB transaction."""
    if job.status != "DRAFT":
        raise ImportBlockedError("Job is not in DRAFT status.")

    preview, plan = await build_preview(db, gym_id, job, include_plan=True)
    if not preview["canImport"]:
        msg = preview["reasons"][0] if preview["reasons"] else "Job is not ready to import."
        raise ImportBlockedError(msg)

    registry = plan["registry"]
    used_cust_source_keys: set[str] = set(plan["all_customer_source_keys"])
    customer_key_to_db_id: dict[str, UUID] = {
        entry["key"]: entry["db_id"]
        for entry in registry.entries
        if entry["db_id"] is not None
    }

    for upd in plan.get("customer_phone_updates") or []:
        db_cust = (
            await db.execute(
                select(KhataCustomer)
                .where(
                    KhataCustomer.id == upd["customerId"],
                    KhataCustomer.gymId == gym_id,
                    KhataCustomer.isDeleted == False,
                )
                .with_for_update()
            )
        ).scalars().first()
        if db_cust is not None and db_cust.phone is None:
            db_cust.phone = upd["phone"]
    if plan.get("customer_phone_updates"):
        await db.flush()

    created_customer_ids: list[str] = []
    customer_objs: list[KhataCustomer] = []
    for c_spec in plan["new_customers"]:
        cid = c_spec["resolved_id"]
        skey = c_spec["source_key"]
        if skey in used_cust_source_keys:
            skey = None
        else:
            used_cust_source_keys.add(skey)
        customer_objs.append(
            KhataCustomer(
                id=cid,
                gymId=gym_id,
                name=c_spec["name"],
                phone=c_spec["phone"],
                migrationJobId=job.id,
                sourceKey=skey,
                isDeleted=False,
            )
        )
        customer_key_to_db_id[c_spec["key"]] = cid
        created_customer_ids.append(str(cid))

    if customer_objs:
        db.add_all(customer_objs)
        await db.flush()

    created_protein_ids: list[str] = []
    created_lot_ids: list[str] = []
    stock_initial_qty: dict[str, int] = {}
    protein_objs: list[ProteinStock] = []
    lot_objs: list[ProteinLot] = []

    for item in plan["new_stock"]:
        sale_price = _q2(Decimal(str(item["salePrice"])))
        purch_price = _q2(Decimal(str(item["purchasePrice"])))
        profit = _q2(sale_price - purch_price)
        known_purchase = purch_price > Decimal("0.00")
        margin_price = profit if known_purchase else None
        offer_price = Decimal("0.00") if known_purchase else None
        qty = int(item["quantity"])
        pid = uuid4()

        protein_objs.append(
            ProteinStock(
                id=pid,
                gymId=gym_id,
                ProductName=item["name"],
                Quantity=qty,
                LandingPrice=purch_price,
                MarginPrice=margin_price,
                OfferPrice=offer_price,
                SellingPrice=sale_price,
                ProfitAmount=profit,
                StockThreshold=5,
                isDeleted=False,
            )
        )

        if qty > 0:
            lid = uuid4()
            lot_objs.append(
                ProteinLot(
                    id=lid,
                    gymId=gym_id,
                    proteinId=pid,
                    lotNumber="Opening stock",
                    quantity=qty,
                    purchasePrice=purch_price,
                    sellingPrice=sale_price,
                    marginType="fixed" if known_purchase else None,
                    marginValue=margin_price,
                    offerPrice=offer_price,
                )
            )
            created_lot_ids.append(str(lid))

        created_protein_ids.append(str(pid))
        stock_initial_qty[str(pid)] = qty

    if protein_objs:
        db.add_all(protein_objs)
        await db.flush()
    if lot_objs:
        db.add_all(lot_objs)
        await db.flush()

    created_entry_ids: list[str] = []
    entry_objs: list[KhataEntry] = []
    for e_spec in plan["new_entries"]:
        eid = uuid4()
        cid = customer_key_to_db_id[e_spec["customerKey"]]
        entry_objs.append(
            KhataEntry(
                id=eid,
                gymId=gym_id,
                customerId=cid,
                entryType=e_spec["side"],
                amount=_q2(Decimal(str(e_spec["amount"]))),
                entryDate=date.fromisoformat(e_spec["date"]),
                seq=int(e_spec["seq"]),
                note=e_spec.get("note"),
                source="OLD_RECORD",
                category="SUPPLEMENT",
                migrationJobId=job.id,
                sourceKey=e_spec["sourceKey"],
                createdBy=username,
                isDeleted=False,
            )
        )
        created_entry_ids.append(str(eid))

    if entry_objs:
        db.add_all(entry_objs)

    created_sale_ids: list[str] = []
    sale_objs: list[KhataSale] = []
    sale_item_objs: list[KhataSaleItem] = []
    for s_spec in plan["new_sales"]:
        sid = uuid4()
        cid = None if s_spec["isWalkIn"] else customer_key_to_db_id[s_spec["customerKey"]]
        sale_date = date.fromisoformat(s_spec["saleDate"]) if s_spec.get("saleDate") else None
        sale_objs.append(
            KhataSale(
                id=sid,
                gymId=gym_id,
                customerId=cid,
                customerName=s_spec["resolvedCustomerName"],
                billNumber=s_spec.get("billNumber"),
                saleDate=sale_date,
                total=_q2(Decimal(str(s_spec["total"]))),
                received=_q2(Decimal(str(s_spec["received"]))),
                paymentMode=s_spec.get("paymentMode"),
                status=s_spec.get("status"),
                itemMatchStatus=s_spec.get("matchStatus"),
                migrationJobId=job.id,
                sourceKey=s_spec["sourceKey"],
                isDeleted=False,
            )
        )
        for it in s_spec.get("items") or []:
            sale_item_objs.append(
                KhataSaleItem(
                    id=uuid4(),
                    saleId=sid,
                    name=it["name"],
                    quantity=_q2(Decimal(str(it["quantity"]))),
                    price=_q2(Decimal(str(it["price"]))),
                    amount=_q2(Decimal(str(it["amount"]))),
                    matchedBy=it.get("matchedBy") or s_spec.get("matchedBy"),
                )
            )
        created_sale_ids.append(str(sid))

    if sale_objs:
        db.add_all(sale_objs)
        await db.flush()
    if sale_item_objs:
        db.add_all(sale_item_objs)

    counts = {
        "customersCreated": len(created_customer_ids),
        "stockCreated": len(created_protein_ids),
        "entriesCreated": len(created_entry_ids),
        "salesCreated": len(created_sale_ids),
    }

    job.status = "IMPORTED"
    job.importedAt = datetime.now(timezone.utc)
    job.result = {
        "counts": counts,
        "createdCustomerIds": created_customer_ids,
        "createdProteinIds": created_protein_ids,
        "createdLotIds": created_lot_ids,
        "stockInitialQty": stock_initial_qty,
        "createdEntryIds": created_entry_ids,
        "createdSaleIds": created_sale_ids,
    }

    log_audit(
        db,
        gym_id,
        "MigrationJob",
        str(job.id),
        "IMPORT",
        counts,
        username,
    )
    await db.flush()
    return {
        "jobId": str(job.id),
        "status": job.status,
        "counts": counts,
        "preview": preview,
    }


async def execute_undo(
    db: AsyncSession,
    gym_id: UUID,
    job: MigrationJob,
    username: str,
) -> dict[str, Any]:
    """Undo an IMPORTED job, removing only rows created by this job."""
    if job.status != "IMPORTED":
        raise UndoBlockedError("Only an imported job can be undone.")

    result = job.result or {}
    created_customer_ids = [UUID(x) for x in result.get("createdCustomerIds") or []]
    created_protein_ids = [UUID(x) for x in result.get("createdProteinIds") or []]
    created_lot_ids = [UUID(x) for x in result.get("createdLotIds") or []]
    stock_initial_qty = {UUID(k): int(v) for k, v in (result.get("stockInitialQty") or {}).items()}

    if created_customer_ids:
        # Lock this job's customers before checking for manual or later entries.
        (
            await db.execute(
                select(KhataCustomer.id)
                .where(
                    KhataCustomer.gymId == gym_id,
                    KhataCustomer.id.in_(created_customer_ids),
                )
                .order_by(KhataCustomer.id)
                .with_for_update()
            )
        ).scalars().all()

        manual_entry = (
            await db.execute(
                select(KhataEntry.id).where(
                    KhataEntry.gymId == gym_id,
                    KhataEntry.customerId.in_(created_customer_ids),
                    KhataEntry.source == "MANUAL",
                    KhataEntry.isDeleted == False,
                ).limit(1)
            )
        ).scalar_one_or_none()
        if manual_entry is not None:
            raise UndoBlockedError(
                "Cannot undo: a customer from this import has a manual entry."
            )

        later_entry = (
            await db.execute(
                select(KhataEntry.id).where(
                    KhataEntry.gymId == gym_id,
                    KhataEntry.customerId.in_(created_customer_ids),
                    KhataEntry.migrationJobId != job.id,
                    KhataEntry.migrationJobId.isnot(None),
                    KhataEntry.isDeleted == False,
                ).limit(1)
            )
        ).scalar_one_or_none()
        later_sale = (
            await db.execute(
                select(KhataSale.id).where(
                    KhataSale.gymId == gym_id,
                    KhataSale.customerId.in_(created_customer_ids),
                    KhataSale.migrationJobId != job.id,
                    KhataSale.migrationJobId.isnot(None),
                    KhataSale.isDeleted == False,
                ).limit(1)
            )
        ).scalar_one_or_none()
        if later_entry is not None or later_sale is not None:
            raise UndoBlockedError(
                "Cannot undo: a later import uses a customer from this import."
            )

        linked_bill = (
            await db.execute(
                select(Invoice.id)
                .where(
                    Invoice.gymId == gym_id,
                    Invoice.khataCustomerId.in_(created_customer_ids),
                    Invoice.isDeleted == False,
                )
                .limit(1)
            )
        ).scalar_one_or_none()
        if linked_bill is not None:
            raise UndoBlockedError(
                "Cannot undo: a bill is linked to a customer from this import."
            )

    if created_protein_ids:
        proteins = (
            await db.execute(
                select(ProteinStock)
                .where(
                    ProteinStock.gymId == gym_id,
                    ProteinStock.id.in_(created_protein_ids),
                )
                .order_by(ProteinStock.id)
                .with_for_update()
            )
        ).scalars().all()
        if len(proteins) != len(created_protein_ids):
            raise UndoBlockedError("Cannot undo: imported stock was removed.")

        lots = (
            await db.execute(
                select(ProteinLot)
                .where(
                    ProteinLot.gymId == gym_id,
                    ProteinLot.proteinId.in_(created_protein_ids),
                )
                .order_by(ProteinLot.id)
                .with_for_update()
            )
        ).scalars().all()

        line_clauses = [
            and_(
                Invoice.isDeleted == False,
                InvoiceLineItem.proteinStockId.in_(created_protein_ids),
            )
        ]
        if created_lot_ids:
            line_clauses.append(InvoiceLineItem.proteinLotId.in_(created_lot_ids))

        sold_line = (
            await db.execute(
                select(InvoiceLineItem.id)
                .join(Invoice, Invoice.id == InvoiceLineItem.invoiceId)
                .where(
                    Invoice.gymId == gym_id,
                    or_(*line_clauses),
                )
                .limit(1)
            )
        ).scalar_one_or_none()
        if sold_line is not None:
            raise UndoBlockedError("Cannot undo: imported stock or lot was used on an invoice.")

        for p in proteins:
            if p.isDeleted or int(p.Quantity or 0) != stock_initial_qty.get(p.id, 0):
                raise UndoBlockedError("Cannot undo: imported stock changed.")

        created_lot_set = set(created_lot_ids)
        for lot in lots:
            if lot.id not in created_lot_set or lot.isDeleted:
                raise UndoBlockedError("Cannot undo: imported stock lots changed.")
            if int(lot.quantity or 0) != stock_initial_qty.get(lot.proteinId, 0):
                raise UndoBlockedError("Cannot undo: imported stock lot quantity changed.")

    # Delete rows created by this job in dependency order.
    sale_ids = (
        await db.execute(
            select(KhataSale.id).where(
                KhataSale.gymId == gym_id,
                KhataSale.migrationJobId == job.id,
            )
        )
    ).scalars().all()
    if sale_ids:
        await db.execute(delete(KhataSaleItem).where(KhataSaleItem.saleId.in_(sale_ids)))
        await db.execute(
            delete(KhataSale).where(
                KhataSale.gymId == gym_id,
                KhataSale.migrationJobId == job.id,
            )
        )

    del_entries = await db.execute(
        delete(KhataEntry).where(
            KhataEntry.gymId == gym_id,
            KhataEntry.migrationJobId == job.id,
        )
    )
    del_customers = await db.execute(
        delete(KhataCustomer).where(
            KhataCustomer.gymId == gym_id,
            KhataCustomer.migrationJobId == job.id,
        )
    )
    if created_lot_ids:
        await db.execute(
            delete(ProteinLot).where(
                ProteinLot.gymId == gym_id,
                ProteinLot.id.in_(created_lot_ids),
            )
        )
    if created_protein_ids:
        await db.execute(
            delete(ProteinStock).where(
                ProteinStock.gymId == gym_id,
                ProteinStock.id.in_(created_protein_ids),
            )
        )

    counts = {
        "customersRemoved": int(del_customers.rowcount or 0),
        "stockRemoved": len(created_protein_ids),
        "entriesRemoved": int(del_entries.rowcount or 0),
        "salesRemoved": len(sale_ids),
    }

    job.status = "UNDONE"
    job.undoneAt = datetime.now(timezone.utc)

    log_audit(
        db,
        gym_id,
        "MigrationJob",
        str(job.id),
        "UNDO",
        counts,
        username,
    )
    await db.flush()
    return {
        "jobId": str(job.id),
        "status": job.status,
        "counts": counts,
    }
