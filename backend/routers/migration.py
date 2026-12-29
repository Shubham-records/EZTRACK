"""Migration job endpoints for importing supplement and Khata records."""

import asyncio
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
import hashlib
import logging
from typing import Any, Literal, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile, status
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field
from sqlalchemy import func, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.orm.attributes import flag_modified

from core.database import get_async_db
from core.dependencies import get_caller_role, get_current_gym, require_owner
from core.idempotency import IdempotentRoute
from core.rate_limit import rate_limit
from models import Gym, KhataCustomer, MigrationJob
from schemas.khata import normalize_khata_phone
from services.khata_import.importer import (
    ImportBlockedError,
    UndoBlockedError,
    execute_import,
    execute_undo,
)
from services.khata_import.matching import build_preview, normalize_name
from services.khata_import.parsers import MAX_FILE_BYTES, ParseError, parse_step_file
from services.khata_import.templates import VALID_STEPS, build_template_xlsx

logger = logging.getLogger(__name__)
router = APIRouter(route_class=IdempotentRoute)

_TWO_PLACES = Decimal("0.01")
_ZERO = Decimal("0.00")


def _q2(val: Decimal) -> Decimal:
    return val.quantize(_TWO_PLACES, rounding=ROUND_HALF_UP)


def _parse_uuid(raw_id: str, label: str = "Migration job") -> UUID:
    try:
        return UUID(str(raw_id))
    except (ValueError, TypeError):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"{label} not found")


def _validate_step(step: str) -> str:
    if step not in VALID_STEPS:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Migration step not found")
    return step


async def _get_job(
    db: AsyncSession, gym_id: UUID, job_id: UUID, for_update: bool = False
) -> MigrationJob:
    stmt = select(MigrationJob).where(
        MigrationJob.id == job_id,
        MigrationJob.gymId == gym_id,
    )
    if for_update:
        stmt = stmt.with_for_update()
    job = (await db.execute(stmt)).scalars().first()
    if not job:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Migration job not found")
    return job


async def _lock_gym(db: AsyncSession, gym_id: UUID) -> None:
    """Acquire a gym advisory lock and FOR NO KEY UPDATE row lock for import or undo."""
    lock_key = int.from_bytes(
        hashlib.sha256(f"migration:{gym_id}".encode("utf-8")).digest()[:8],
        "big",
        signed=True,
    )
    await db.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": lock_key})
    await db.execute(
        select(Gym.id).where(Gym.id == gym_id).with_for_update(key_share=True)
    )


def _summarize_steps(steps: Optional[dict[str, Any]]) -> dict[str, Any]:
    raw = steps or {}
    out: dict[str, Any] = {}
    for step in VALID_STEPS:
        sdata = raw.get(step)
        if not sdata:
            out[step] = {"uploaded": False}
            continue
        rows = sdata.get("rows") or []
        problems = sum(
            1
            for r in rows
            if not r.get("skipped")
            and (r.get("problem") or r.get("matchStatus") in ("no_fit", "ambiguous"))
        )
        skipped = sum(1 for r in rows if r.get("skipped"))
        out[step] = {
            "uploaded": True,
            "format": sdata.get("format"),
            "uploadedAt": sdata.get("uploadedAt"),
            "rowCount": len(rows),
            "problemCount": problems,
            "skippedCount": skipped,
            "totals": sdata.get("totals") or {},
            "warnings": sdata.get("warnings") or [],
        }
    return out


def _serialize_job(job: MigrationJob) -> dict[str, Any]:
    return {
        "id": str(job.id),
        "gymId": str(job.gymId),
        "category": job.category,
        "status": job.status,
        "steps": _summarize_steps(job.steps),
        "result": job.result,
        "createdBy": job.createdBy,
        "createdAt": job.createdAt.isoformat() if job.createdAt else None,
        "updatedAt": job.updatedAt.isoformat() if job.updatedAt else None,
        "importedAt": job.importedAt.isoformat() if job.importedAt else None,
        "undoneAt": job.undoneAt.isoformat() if job.undoneAt else None,
    }


class JobCreateRequest(BaseModel):
    category: str = "supplement"


class SaleItemPatch(BaseModel):
    name: str = Field(..., min_length=1, max_length=200)
    quantity: Decimal = Field(..., gt=0)
    price: Decimal = Field(..., ge=0)
    amount: Optional[Decimal] = Field(None, ge=0)


class StepRowPatch(BaseModel):
    items: Optional[list[SaleItemPatch]] = None
    customerId: Optional[str] = None
    customerKey: Optional[str] = None
    customerChoice: Optional[Literal["existing", "file", "new", "phone", "name", "walkin"]] = None
    customerName: Optional[str] = Field(None, max_length=120)
    phone: Optional[str] = Field(None, max_length=30)
    applyToSameNameAndPhone: bool = False
    skip: Optional[bool] = None
    clearPhone: Optional[bool] = None


class SaleBillPatch(StepRowPatch):
    pass


@router.get("/templates/{step}")
async def download_template(
    step: str,
    current_gym: Gym = Depends(get_current_gym),
    _rbac=Depends(require_owner),
):
    """Download a sample Excel template for one migration step."""
    _validate_step(step)
    xlsx_bytes = await asyncio.to_thread(build_template_xlsx, step)
    return Response(
        content=xlsx_bytes,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={
            "Content-Disposition": f'attachment; filename="eztrack_{step}_template.xlsx"'
        },
    )


@router.get("/jobs")
async def list_jobs(
    page: int = 1,
    page_size: int = 20,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner),
):
    """List migration jobs for the current gym, newest first."""
    page = max(1, page)
    page_size = max(1, min(page_size, 100))

    total = (
        await db.execute(
            select(func.count(MigrationJob.id)).where(MigrationJob.gymId == current_gym.id)
        )
    ).scalar() or 0

    offset = (page - 1) * page_size
    jobs = (
        (
            await db.execute(
                select(MigrationJob)
                .where(MigrationJob.gymId == current_gym.id)
                .order_by(MigrationJob.createdAt.desc(), MigrationJob.id.desc())
                .offset(offset)
                .limit(page_size)
            )
        )
        .scalars()
        .all()
    )

    total_pages = (total + page_size - 1) // page_size if page_size > 0 else 1
    return {
        "data": [_serialize_job(j) for j in jobs],
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
    }


@router.post("/jobs")
async def create_or_get_draft_job(
    data: Optional[JobCreateRequest] = None,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner),
):
    """Create a DRAFT job or return the existing DRAFT for this gym and category."""
    category = (data.category if data else "supplement").strip().lower()
    if category == "member":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Coming soon")
    if category != "supplement":
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Invalid category")

    existing = (
        await db.execute(
            select(MigrationJob).where(
                MigrationJob.gymId == current_gym.id,
                MigrationJob.category == category,
                MigrationJob.status == "DRAFT",
            )
        )
    ).scalars().first()
    if existing is not None:
        return JSONResponse(status_code=status.HTTP_200_OK, content=_serialize_job(existing))

    job = MigrationJob(
        gymId=current_gym.id,
        category=category,
        status="DRAFT",
        steps={},
        createdBy=caller[1],
    )
    db.add(job)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        existing = (
            await db.execute(
                select(MigrationJob).where(
                    MigrationJob.gymId == current_gym.id,
                    MigrationJob.category == category,
                    MigrationJob.status == "DRAFT",
                )
            )
        ).scalars().first()
        if existing is not None:
            return JSONResponse(status_code=status.HTTP_200_OK, content=_serialize_job(existing))
        raise

    await db.refresh(job)
    return JSONResponse(status_code=status.HTTP_201_CREATED, content=_serialize_job(job))


@router.get("/jobs/{job_id}")
async def get_job_detail(
    job_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner),
):
    """Get one migration job with step summaries."""
    jid = _parse_uuid(job_id)
    job = await _get_job(db, current_gym.id, jid)
    return _serialize_job(job)


@router.delete("/jobs/{job_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_draft_job(
    job_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner),
):
    """Delete a DRAFT migration job."""
    jid = _parse_uuid(job_id)
    job = await _get_job(db, current_gym.id, jid, for_update=True)
    if job.status != "DRAFT":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Only draft jobs can be deleted.",
        )
    await db.delete(job)
    await db.commit()
    return None


@router.post("/jobs/{job_id}/steps/{step}")
@rate_limit("20/minute")
async def upload_step_file(
    job_id: str,
    step: str,
    request: Request,
    file: UploadFile = File(...),
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner),
):
    """Parse an uploaded file in a worker thread and store parsed rows in the draft."""
    jid = _parse_uuid(job_id)
    _validate_step(step)

    job = await _get_job(db, current_gym.id, jid, for_update=True)
    if job.status != "DRAFT":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Only draft jobs can be changed.",
        )

    raw_bytes = await file.read()
    if len(raw_bytes) > MAX_FILE_BYTES:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="File exceeds the 10 MB size limit.",
        )

    try:
        parsed = await asyncio.to_thread(parse_step_file, step, raw_bytes)
    except ParseError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        )
    except Exception:
        logger.exception("Unexpected parser failure for step %s", step)
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Could not read this file. Check that it is valid and not damaged.",
        )

    parsed["uploadedAt"] = datetime.now(timezone.utc).isoformat()

    new_steps = dict(job.steps or {})
    new_steps[step] = parsed
    job.steps = new_steps
    flag_modified(job, "steps")
    await db.commit()
    await db.refresh(job)

    return {
        "jobId": str(job.id),
        "step": step,
        "summary": _summarize_steps(job.steps)[step],
    }


@router.delete("/jobs/{job_id}/steps/{step}", status_code=status.HTTP_204_NO_CONTENT)
async def clear_step(
    job_id: str,
    step: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner),
):
    """Clear parsed data for one step in a DRAFT job."""
    jid = _parse_uuid(job_id)
    _validate_step(step)
    job = await _get_job(db, current_gym.id, jid, for_update=True)
    if job.status != "DRAFT":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Only draft jobs can be changed.",
        )

    new_steps = dict(job.steps or {})
    new_steps.pop(step, None)
    job.steps = new_steps
    flag_modified(job, "steps")
    await db.commit()
    return None


_STEP_KEY_PREFIX = {
    "customers": "c",
    "stock": "s",
    "transactions": "t",
    "sales": "b",
}


def _row_key_for_step(step: str, row: dict[str, Any]) -> str:
    return (
        row.get("rowKey")
        or row.get("billKey")
        or f"{_STEP_KEY_PREFIX[step]}-{row.get('rowIndex')}"
    )


def _clear_solved_problems(row: dict[str, Any], solved_codes: set[str]) -> None:
    """Remove only the problem entries solved by a user edit."""
    if isinstance(row.get("problems"), list):
        kept = [p for p in row["problems"] if p.get("code") not in solved_codes]
        row["problems"] = kept
        row["problem"] = "; ".join(p["message"] for p in kept) if kept else None
        return

    raw_prob = row.get("problem")
    if not raw_prob:
        return
    parts = [p.strip() for p in str(raw_prob).split(";") if p.strip()]
    kept_parts = []
    for part in parts:
        low = part.lower()
        if "phone" in solved_codes and "phone" in low:
            continue
        if "name" in solved_codes and "customer name" in low:
            continue
        if "item" in solved_codes and "item name" in low:
            continue
        kept_parts.append(part)
    row["problem"] = "; ".join(kept_parts) if kept_parts else None


@router.get("/jobs/{job_id}/steps/{step}/rows")
async def get_step_rows(
    job_id: str,
    step: str,
    page: int = 1,
    page_size: int = 50,
    problems_only: bool = False,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner),
):
    """Return paged parsed rows for one step, with optional problem filter."""
    jid = _parse_uuid(job_id)
    _validate_step(step)
    job = await _get_job(db, current_gym.id, jid)

    page = max(1, page)
    page_size = max(1, min(page_size, 200))

    step_data = (job.steps or {}).get(step)
    if not step_data:
        return {
            "data": [],
            "total": 0,
            "page": page,
            "pageSize": page_size,
            "totalPages": 1,
        }

    rows = list(step_data.get("rows") or [])
    if problems_only:
        _, plan = await build_preview(db, current_gym.id, job, include_plan=True)
        step_issues: dict[str, str] = plan.get("row_issues", {}).get(step, {})
        filtered: list[dict[str, Any]] = []
        for r in rows:
            if r.get("skipped"):
                continue
            rk = _row_key_for_step(step, r)
            issue_reason = step_issues.get(rk)
            is_match_issue = r.get("matchStatus") in ("no_fit", "ambiguous")
            if r.get("problem") or is_match_issue or issue_reason:
                item = dict(r)
                if not item.get("problem"):
                    if issue_reason:
                        item["problem"] = issue_reason
                    elif item.get("matchStatus") == "no_fit":
                        item["problem"] = "Items total is less than bill total."
                    elif item.get("matchStatus") == "ambiguous":
                        item["problem"] = "More than one item split matches this bill."
                item["rowNumber"] = item.get("rowIndex")
                item["reason"] = item.get("problem")
                filtered.append(item)
        rows = filtered

    total = len(rows)
    total_pages = (total + page_size - 1) // page_size if page_size > 0 else 1
    offset = (page - 1) * page_size
    return {
        "data": rows[offset : offset + page_size],
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
    }


def _recompute_sales_totals(sales_step: dict[str, Any]) -> None:
    bills = sales_step.get("rows") or []
    counts = {"ok": 0, "discount": 0, "no_fit": 0, "ambiguous": 0}
    item_lines = 0
    item_sum_all = _ZERO
    for b in bills:
        st = b.get("matchStatus") or "ok"
        counts[st] = counts.get(st, 0) + 1
        for it in b.get("items") or []:
            item_lines += 1
            item_sum_all += Decimal(str(it["amount"]))
    totals = dict(sales_step.get("totals") or {})
    totals.update({
        "itemLines": item_lines,
        "itemSum": str(_q2(item_sum_all)),
        "okCount": counts["ok"],
        "discountCount": counts["discount"],
        "noFitCount": counts["no_fit"],
        "ambiguousCount": counts["ambiguous"],
    })
    sales_step["totals"] = totals


async def _patch_step_row_impl(
    db: AsyncSession,
    current_gym: Gym,
    job: MigrationJob,
    step: str,
    row_key: str,
    data: StepRowPatch,
) -> dict[str, Any]:
    if job.status != "DRAFT":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Only draft jobs can be changed.",
        )
    if step not in ("customers", "stock", "transactions", "sales"):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Rows in this step cannot be edited.",
        )
    has_customer_update = any(
        x is not None
        for x in (data.customerId, data.customerKey, data.customerChoice, data.customerName, data.phone)
    )
    if step == "stock" and (data.items is not None or has_customer_update or data.clearPhone):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Only skip can be changed for stock rows.",
        )
    if data.clearPhone and data.phone is not None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Cannot set phone and clearPhone together.",
        )
    if data.items is not None and step != "sales":
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Items can only be edited on sales bills.",
        )
    if data.customerChoice == "walkin" and step != "sales":
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Walk-in is only valid for sales bills.",
        )

    steps = dict(job.steps or {})
    step_data = dict(steps.get(step) or {})
    rows = list(step_data.get("rows") or [])
    target_idx = next(
        (
            i
            for i, r in enumerate(rows)
            if _row_key_for_step(step, r) == row_key or str(r.get("rowIndex")) == row_key
        ),
        None,
    )
    if target_idx is None:
        label = "Bill" if step == "sales" else "Row"
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"{label} not found")

    target_row = dict(rows[target_idx])
    target_row_key = _row_key_for_step(step, target_row)
    name_field = "customerName" if step == "sales" else "name"
    orig_norm = normalize_name(target_row.get(name_field))
    orig_phone = target_row.get("phone") or None

    if data.skip is not None:
        target_row["skipped"] = bool(data.skip)

    if data.items is not None:
        new_items = []
        item_sum = _ZERO
        for it in data.items:
            qty = _q2(it.quantity)
            price = _q2(it.price)
            amt = _q2(it.amount) if it.amount is not None else _q2(qty * price)
            item_sum += amt
            new_items.append({
                "name": it.name.strip(),
                "quantity": str(qty),
                "price": str(price),
                "amount": str(amt),
                "matchedBy": "USER",
            })
        target_row["items"] = new_items
        target_row["itemSum"] = str(_q2(item_sum))
        target_row["matchedBy"] = "USER"
        bill_tot = _q2(Decimal(str(target_row["total"])))
        if item_sum < bill_tot:
            target_row["matchStatus"] = "no_fit"
        elif item_sum > bill_tot:
            target_row["matchStatus"] = "discount"
        else:
            target_row["matchStatus"] = "ok"
        _clear_solved_problems(target_row, {"item"})

    user_res: Optional[dict[str, Any]] = None
    clear_res = False
    set_name: Optional[str] = None
    set_name_flag = False
    set_phone: Optional[str] = None
    set_phone_flag = False
    solved_codes: set[str] = set()
    preview_for_patch: Optional[dict[str, Any]] = None
    plan_for_patch: Optional[dict[str, Any]] = None

    if has_customer_update:
        is_existing = (
            data.customerId is not None
            or (data.customerKey is not None and data.customerKey.startswith("db:"))
            or data.customerChoice == "existing"
        )
        is_file = (
            data.customerChoice == "file"
            or (data.customerKey is not None and data.customerKey.startswith("file:"))
        )
        auto_customer_key: Optional[str] = None

        if is_file and not data.customerKey:
            preview_for_patch, plan_for_patch = await build_preview(
                db, current_gym.id, job, include_plan=True
            )
            conflict = next(
                (
                    c
                    for c in (preview_for_patch.get("customerConflicts") or [])
                    if c.get("step") == step and c.get("rowKey") == target_row_key
                ),
                None,
            )
            cands = (conflict or {}).get("candidates") or []
            if len(cands) == 1:
                cand_key = cands[0].get("customerKey") or ""
                if cand_key.startswith("db:"):
                    is_existing = True
                    is_file = False
                    auto_customer_key = cand_key
                elif cand_key.startswith("file:"):
                    auto_customer_key = cand_key
            else:
                file_cands = [
                    c for c in cands if (c.get("customerKey") or "").startswith("file:")
                ]
                if len(file_cands) == 1:
                    auto_customer_key = file_cands[0]["customerKey"]

        if is_existing:
            raw_cid = data.customerId or (
                data.customerKey[3:]
                if data.customerKey and data.customerKey.startswith("db:")
                else (
                    auto_customer_key[3:]
                    if auto_customer_key and auto_customer_key.startswith("db:")
                    else None
                )
            )
            if not raw_cid:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="customerId or customerKey is required.",
                )
            cid = _parse_uuid(raw_cid, "Customer")
            cust = (
                await db.execute(
                    select(KhataCustomer).where(
                        KhataCustomer.id == cid,
                        KhataCustomer.gymId == current_gym.id,
                        KhataCustomer.isDeleted == False,
                    )
                )
            ).scalars().first()
            if not cust:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Customer not found")
            user_res = {"choice": "existing", "customerId": str(cust.id), "customerKey": f"db:{cust.id}"}
            set_name, set_name_flag = cust.name, True
            if cust.phone is not None:
                set_phone, set_phone_flag = cust.phone, True
            solved_codes = {"phone", "name"}
        elif is_file:
            ckey = data.customerKey or auto_customer_key or ""
            if not ckey.startswith("file:"):
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Valid file customerKey is required.",
                )
            if plan_for_patch is None:
                preview_for_patch, plan_for_patch = await build_preview(
                    db, current_gym.id, job, include_plan=True
                )
            file_cust = plan_for_patch["registry"].by_key.get(ckey)
            if file_cust is None:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="File customer not found")
            user_res = {"choice": "file", "customerKey": ckey}
            set_name, set_name_flag = file_cust["name"], True
            set_phone, set_phone_flag = file_cust["phone"], True
            solved_codes = {"phone", "name"}
        elif data.customerChoice == "new":
            user_res = {"choice": "new"}
            if data.customerName is not None:
                cleaned_name = data.customerName.strip()
                user_res["name"] = cleaned_name
                set_name, set_name_flag = cleaned_name or None, True
            if data.phone is not None:
                try:
                    norm_p = normalize_khata_phone(data.phone)
                except ValueError as exc:
                    raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc))
                user_res["phone"] = norm_p
                set_phone, set_phone_flag = norm_p, True
            solved_codes = {"phone", "name"}
        elif data.customerChoice == "walkin":
            user_res = {"choice": "walkin"}
            set_name, set_name_flag = None, True
            set_phone, set_phone_flag = None, True
            solved_codes = {"phone", "name"}
        elif data.customerChoice in ("phone", "name"):
            user_res = {"choice": data.customerChoice}
            solved_codes = {"phone", "name"}
        else:
            clear_res = True
            if data.customerName is not None:
                cleaned_name = data.customerName.strip()
                set_name, set_name_flag = (cleaned_name or None), True
                if cleaned_name:
                    solved_codes.add("name")
            if data.phone is not None:
                try:
                    norm_p = normalize_khata_phone(data.phone)
                except ValueError as exc:
                    raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc))
                set_phone, set_phone_flag = norm_p, True
                solved_codes.add("phone")

    if data.clearPhone:
        set_phone, set_phone_flag = None, True
        solved_codes.add("phone")
        if user_res is not None and user_res.get("choice") == "new":
            user_res["phone"] = None

    def _apply_customer_edit(r: dict[str, Any], r_step: str) -> None:
        rf = "customerName" if r_step == "sales" else "name"
        orig_name_key = "origCustomerName" if r_step == "sales" else "origName"
        if orig_name_key not in r:
            r[orig_name_key] = r.get(rf)
        if "origPhone" not in r:
            r["origPhone"] = r.get("phone")
        if user_res is not None:
            r["userResolution"] = dict(user_res)
        elif clear_res:
            r.pop("userResolution", None)
        if set_name_flag:
            r[rf] = set_name if r_step == "sales" else (set_name or "")
        if set_phone_flag:
            r["phone"] = set_phone
        if r_step == "sales" and has_customer_update:
            r["matchedBy"] = "USER"
        if solved_codes:
            _clear_solved_problems(r, solved_codes)

    if has_customer_update or data.clearPhone:
        _apply_customer_edit(target_row, step)

    rows[target_idx] = target_row
    step_data["rows"] = rows
    if step == "sales":
        _recompute_sales_totals(step_data)
    steps[step] = step_data

    updated_count = 1
    if has_customer_update and data.applyToSameNameAndPhone and (orig_norm or orig_phone):
        if preview_for_patch is None:
            preview_for_patch = await build_preview(db, current_gym.id, job)
        conflict_keys = {
            (c["step"], c["rowKey"])
            for c in (preview_for_patch.get("customerConflicts") or [])
        }
        allow_walkin = data.customerChoice == "walkin"
        for other_step in ("customers", "transactions", "sales"):
            if allow_walkin and other_step != "sales":
                continue
            other_data = steps.get(other_step)
            if not other_data:
                continue
            other_data = dict(other_data)
            other_rows = list(other_data.get("rows") or [])
            other_name_field = "customerName" if other_step == "sales" else "name"
            changed = False
            for idx, r in enumerate(other_rows):
                if other_step == step and idx == target_idx:
                    continue
                if r.get("skipped"):
                    continue
                rk = _row_key_for_step(other_step, r)
                if (other_step, rk) not in conflict_keys:
                    continue
                r_norm = normalize_name(r.get(other_name_field))
                r_phone = r.get("phone") or None
                if r_norm == orig_norm and r_phone == orig_phone:
                    r_copy = dict(r)
                    _apply_customer_edit(r_copy, other_step)
                    other_rows[idx] = r_copy
                    updated_count += 1
                    changed = True
            if changed:
                other_data["rows"] = other_rows
                if other_step == "sales":
                    _recompute_sales_totals(other_data)
                steps[other_step] = other_data

    job.steps = steps
    flag_modified(job, "steps")
    await db.commit()

    out = dict(steps[step]["rows"][target_idx])
    out["updatedCount"] = updated_count
    return out


@router.patch("/jobs/{job_id}/steps/{step}/rows/{row_key}")
async def update_step_row(
    job_id: str,
    step: str,
    row_key: str,
    data: StepRowPatch,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner),
):
    """Set the customer or sales items of one row in a DRAFT job."""
    jid = _parse_uuid(job_id)
    _validate_step(step)
    job = await _get_job(db, current_gym.id, jid, for_update=True)
    return await _patch_step_row_impl(db, current_gym, job, step, row_key, data)


@router.patch("/jobs/{job_id}/sales/{bill_key}")
async def update_sale_bill(
    job_id: str,
    bill_key: str,
    data: SaleBillPatch,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner),
):
    """Set the items or customer of one bill in a DRAFT job."""
    jid = _parse_uuid(job_id)
    job = await _get_job(db, current_gym.id, jid, for_update=True)
    return await _patch_step_row_impl(db, current_gym, job, "sales", bill_key, data)


@router.get("/jobs/{job_id}/preview")
async def preview_job(
    job_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner),
):
    """Build and return the import preview for one migration job."""
    jid = _parse_uuid(job_id)
    job = await _get_job(db, current_gym.id, jid)
    return await build_preview(db, current_gym.id, job)


@router.post("/jobs/{job_id}/import")
async def import_job(
    job_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner),
):
    """Import a validated DRAFT job inside one database transaction."""
    jid = _parse_uuid(job_id)
    await _lock_gym(db, current_gym.id)
    job = await _get_job(db, current_gym.id, jid, for_update=True)

    try:
        res = await execute_import(db, current_gym.id, job, caller[1])
        await db.commit()
        return res
    except ImportBlockedError as exc:
        await db.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except HTTPException:
        await db.rollback()
        raise
    except Exception:
        await db.rollback()
        logger.exception("Migration import failed for job %s", job_id)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Import failed. No changes were saved.",
        )


@router.post("/jobs/{job_id}/undo")
async def undo_job(
    job_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner),
):
    """Undo one imported job if no imported customer or stock was used later."""
    jid = _parse_uuid(job_id)
    await _lock_gym(db, current_gym.id)
    job = await _get_job(db, current_gym.id, jid, for_update=True)

    try:
        res = await execute_undo(db, current_gym.id, job, caller[1])
        await db.commit()
        return res
    except UndoBlockedError as exc:
        await db.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except HTTPException:
        await db.rollback()
        raise
    except Exception:
        await db.rollback()
        logger.exception("Migration undo failed for job %s", job_id)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Undo failed. No changes were saved.",
        )
