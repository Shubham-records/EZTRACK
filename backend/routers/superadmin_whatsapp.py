"""Superadmin routes for standard WhatsApp templates, rates, gym status, and stop switch."""

from decimal import Decimal
from typing import Any, Literal, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import func
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from core.database import get_async_db
from core.platform_settings import get_setting, set_setting
from core.superadmin_auth import require_superadmin
from models import (
    Gym,
    SuperAdmin,
    WhatsAppApiTemplate,
    WhatsAppConnection,
    WhatsAppRate,
    WhatsAppStandardTemplate,
)
from services.whatsapp.template_rules import (
    ALLOWED_VARIABLES,
    CATEGORIES,
    HEADER_TYPES,
    TEMPLATE_USES,
    extract_variables,
    render_preview,
    validate_template,
)

router = APIRouter()


class StandardTemplateCreateRequest(BaseModel):
    use: Literal[
        "ADMISSION",
        "RE_ADMISSION",
        "RENEWAL",
        "PROTEIN",
        "PLAN_BEFORE",
        "PLAN_EXPIRY",
        "PLAN_GRACE",
    ]
    language: str = Field(default="en", min_length=2, max_length=16)
    category: Literal["UTILITY", "MARKETING"] = "UTILITY"
    body: str = Field(..., min_length=1, max_length=2000)
    samples: dict[str, Any] = Field(default_factory=dict)
    headerType: Literal["NONE", "IMAGE"] = "NONE"


class StandardTemplatePatchRequest(BaseModel):
    language: Optional[str] = Field(default=None, min_length=2, max_length=16)
    category: Optional[Literal["UTILITY", "MARKETING"]] = None
    body: Optional[str] = Field(default=None, min_length=1, max_length=2000)
    samples: Optional[dict[str, Any]] = None
    headerType: Optional[Literal["NONE", "IMAGE"]] = None


class TemplateValidateRequest(BaseModel):
    name: Optional[str] = None
    category: str = "UTILITY"
    body: str = ""
    samples: dict[str, Any] = Field(default_factory=dict)
    headerType: str = "NONE"


class RateItemRequest(BaseModel):
    provider: str = Field(default="FAST2SMS", min_length=1, max_length=32)
    category: str = Field(..., min_length=1, max_length=32)
    unit: str = Field(default="INR", min_length=1, max_length=16)
    cost: Decimal = Field(..., ge=0)


class RatesUpdateRequest(BaseModel):
    rates: list[RateItemRequest]

    @model_validator(mode="before")
    @classmethod
    def _coerce_single_item(cls, data: Any) -> Any:
        if isinstance(data, dict) and "rates" not in data and "category" in data:
            return {"rates": [data]}
        return data


class SendingSwitchRequest(BaseModel):
    stopped: bool


def _parse_uuid(raw_id: str, label: str = "Record") -> UUID:
    try:
        return UUID(str(raw_id))
    except (ValueError, TypeError):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"{label} not found.",
        )


def _serialize_std_template(tpl: WhatsAppStandardTemplate) -> dict[str, Any]:
    return {
        "id": str(tpl.id),
        "use": tpl.use,
        "version": tpl.version,
        "name": tpl.name,
        "language": tpl.language,
        "category": tpl.category,
        "body": tpl.body,
        "variables": list(tpl.variables or []),
        "samples": dict(tpl.samples or {}),
        "headerType": tpl.headerType,
        "isPublished": bool(tpl.isPublished),
        "preview": render_preview(tpl.body, tpl.samples or {}),
        "createdAt": tpl.createdAt.isoformat() if tpl.createdAt else None,
        "updatedAt": tpl.updatedAt.isoformat() if tpl.updatedAt else None,
    }


def _check_draft_variables(body: str) -> list[str]:
    vars_found = extract_variables(body)
    invalid = [v for v in vars_found if v not in ALLOWED_VARIABLES]
    if invalid:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Unknown template variables: {', '.join(invalid)}.",
        )
    return vars_found


@router.get("/templates")
@router.get("/templates/", include_in_schema=False)
async def list_standard_templates(
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """List standard templates of active uses, in use order, newest version first."""
    rows = (
        await db.execute(
            select(WhatsAppStandardTemplate)
            .where(WhatsAppStandardTemplate.use.in_(TEMPLATE_USES))
            .order_by(WhatsAppStandardTemplate.version.desc())
        )
    ).scalars().all()
    # The sort is stable, so the newest version stays first in each use.
    rows = sorted(rows, key=lambda t: TEMPLATE_USES.index(t.use))
    return [_serialize_std_template(t) for t in rows]


@router.post("/templates", status_code=status.HTTP_201_CREATED)
@router.post("/templates/", status_code=status.HTTP_201_CREATED, include_in_schema=False)
async def create_standard_template(
    body: StandardTemplateCreateRequest,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Create a new unpublished version for a standard template use."""
    if body.use not in TEMPLATE_USES:
        raise HTTPException(status_code=422, detail="Invalid template use.")
    if body.category not in CATEGORIES:
        raise HTTPException(status_code=422, detail="Invalid category.")
    if body.headerType not in HEADER_TYPES:
        raise HTTPException(status_code=422, detail="Invalid headerType.")

    variables = _check_draft_variables(body.body)
    max_version = int(
        (
            await db.execute(
                select(func.coalesce(func.max(WhatsAppStandardTemplate.version), 0)).where(
                    WhatsAppStandardTemplate.use == body.use
                )
            )
        ).scalar()
        or 0
    )
    next_version = max_version + 1
    server_name = f"ez_{body.use.lower()}_v{next_version}"

    tpl = WhatsAppStandardTemplate(
        use=body.use,
        version=next_version,
        name=server_name,
        language=body.language.strip(),
        category=body.category,
        body=body.body,
        variables=variables,
        samples=dict(body.samples or {}),
        headerType=body.headerType,
        isPublished=False,
    )
    db.add(tpl)
    await db.commit()
    await db.refresh(tpl)
    return _serialize_std_template(tpl)


@router.post("/templates/validate")
@router.post("/templates/validate/", include_in_schema=False)
async def validate_standard_template(
    body: TemplateValidateRequest,
    _sa: SuperAdmin = Depends(require_superadmin),
):
    """Validate template text, variables, and samples without saving."""
    res = validate_template(
        body.body,
        body.samples,
        category=body.category,
        name=body.name,
        header_type=body.headerType,
    )
    return {
        "valid": len(res.errors) == 0,
        "errors": res.errors,
        "warnings": res.warnings,
        "preview": res.preview,
        "variables": res.variables,
    }


@router.patch("/templates/{template_id}")
@router.patch("/templates/{template_id}/", include_in_schema=False)
async def update_standard_template(
    template_id: str,
    body: StandardTemplatePatchRequest,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Edit an unpublished standard template."""
    parsed_id = _parse_uuid(template_id, "Template")
    tpl = (
        await db.execute(
            select(WhatsAppStandardTemplate).where(
                WhatsAppStandardTemplate.id == parsed_id
            )
        )
    ).scalars().first()
    if tpl is None:
        raise HTTPException(status_code=404, detail="Template not found.")
    if tpl.isPublished:
        raise HTTPException(
            status_code=400,
            detail="Published templates cannot be edited. Create a new version instead.",
        )

    updates = body.model_dump(exclude_unset=True)
    if "language" in updates and updates["language"] is not None:
        tpl.language = updates["language"].strip()
    if "category" in updates and updates["category"] is not None:
        tpl.category = updates["category"]
    if "headerType" in updates and updates["headerType"] is not None:
        tpl.headerType = updates["headerType"]
    if "samples" in updates and updates["samples"] is not None:
        tpl.samples = dict(updates["samples"])
    if "body" in updates and updates["body"] is not None:
        tpl.variables = _check_draft_variables(updates["body"])
        tpl.body = updates["body"]

    await db.commit()
    await db.refresh(tpl)
    return _serialize_std_template(tpl)


@router.post("/templates/{template_id}/publish")
@router.post("/templates/{template_id}/publish/", include_in_schema=False)
async def publish_standard_template(
    template_id: str,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Run all plan 4.2 checks and publish the standard template."""
    parsed_id = _parse_uuid(template_id, "Template")
    tpl = (
        await db.execute(
            select(WhatsAppStandardTemplate).where(
                WhatsAppStandardTemplate.id == parsed_id
            )
        )
    ).scalars().first()
    if tpl is None:
        raise HTTPException(status_code=404, detail="Template not found.")

    res = validate_template(
        tpl.body,
        tpl.samples,
        category=tpl.category,
        name=tpl.name,
        header_type=tpl.headerType,
    )
    if res.errors:
        raise HTTPException(
            status_code=400,
            detail={
                "message": res.errors[0],
                "errors": res.errors,
                "warnings": res.warnings,
            },
        )

    tpl.variables = res.variables
    tpl.isPublished = True
    await db.commit()
    await db.refresh(tpl)
    out = _serialize_std_template(tpl)
    out["warnings"] = res.warnings
    return out


@router.delete("/templates/{template_id}")
@router.delete("/templates/{template_id}/", include_in_schema=False)
async def delete_standard_template(
    template_id: str,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Delete an unpublished standard template."""
    parsed_id = _parse_uuid(template_id, "Template")
    tpl = (
        await db.execute(
            select(WhatsAppStandardTemplate).where(
                WhatsAppStandardTemplate.id == parsed_id
            )
        )
    ).scalars().first()
    if tpl is None:
        raise HTTPException(status_code=404, detail="Template not found.")
    if tpl.isPublished:
        raise HTTPException(
            status_code=400,
            detail="Published templates cannot be deleted.",
        )

    await db.delete(tpl)
    await db.commit()
    return {"ok": True}


@router.get("/rates")
@router.get("/rates/", include_in_schema=False)
async def list_rates(
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """List WhatsApp message rates by provider and category."""
    rows = (
        await db.execute(
            select(WhatsAppRate).order_by(
                WhatsAppRate.provider.asc(),
                WhatsAppRate.category.asc(),
            )
        )
    ).scalars().all()
    return [
        {
            "id": str(r.id),
            "provider": r.provider,
            "category": r.category,
            "unit": r.unit,
            "cost": float(r.cost),
        }
        for r in rows
    ]


@router.put("/rates")
@router.put("/rates/", include_in_schema=False)
async def update_rates(
    body: RatesUpdateRequest,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Create or update WhatsApp message rates."""
    from uuid import uuid4

    for item in body.rates:
        provider = item.provider.strip().upper()
        category = item.category.strip().upper()
        unit = item.unit.strip().upper()
        stmt = (
            pg_insert(WhatsAppRate)
            .values(
                id=uuid4(),
                provider=provider,
                category=category,
                unit=unit,
                cost=item.cost,
            )
            .on_conflict_do_update(
                index_elements=[WhatsAppRate.provider, WhatsAppRate.category],
                set_={"unit": unit, "cost": item.cost},
            )
        )
        await db.execute(stmt)
    await db.commit()
    return await list_rates(_sa=_sa, db=db)


@router.get("/gyms")
@router.get("/gyms/", include_in_schema=False)
async def list_whatsapp_gyms(
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """List connected gyms with status and approved template count. No keys or phones."""
    approved_sq = (
        select(
            WhatsAppApiTemplate.connectionId.label("conn_id"),
            func.count(WhatsAppApiTemplate.id).label("cnt"),
        )
        .join(
            WhatsAppStandardTemplate,
            WhatsAppStandardTemplate.id == WhatsAppApiTemplate.standardTemplateId,
        )
        .where(
            WhatsAppApiTemplate.status == "APPROVED",
            WhatsAppStandardTemplate.use.in_(TEMPLATE_USES),
        )
        .group_by(WhatsAppApiTemplate.connectionId)
        .subquery()
    )

    rows = (
        await db.execute(
            select(
                Gym.id,
                Gym.gymname,
                WhatsAppConnection.provider,
                WhatsAppConnection.status,
                WhatsAppConnection.lastError,
                WhatsAppConnection.balance,
                func.coalesce(approved_sq.c.cnt, 0).label("approved_count"),
            )
            .select_from(WhatsAppConnection)
            .join(Gym, Gym.id == WhatsAppConnection.gymId)
            .outerjoin(approved_sq, approved_sq.c.conn_id == WhatsAppConnection.id)
            .where(
                WhatsAppConnection.gymId.is_not(None),
                Gym.isDeleted == False,
            )
            .order_by(Gym.gymname.asc())
        )
    ).all()

    return [
        {
            "gymId": str(row.id),
            "gymName": row.gymname,
            "provider": row.provider,
            "status": row.status,
            "lastError": row.lastError,
            "balance": float(row.balance) if row.balance is not None else None,
            "approvedTemplates": int(row.approved_count or 0),
        }
        for row in rows
    ]


@router.get("/sending")
@router.get("/sending/", include_in_schema=False)
async def get_sending_switch(
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Return the global WhatsApp sending stop switch."""
    val = await get_setting(db, "whatsapp_sending")
    stopped = bool(isinstance(val, dict) and val.get("stopped"))
    return {"stopped": stopped}


@router.put("/sending")
@router.put("/sending/", include_in_schema=False)
async def set_sending_switch(
    body: SendingSwitchRequest,
    _sa: SuperAdmin = Depends(require_superadmin),
    db: AsyncSession = Depends(get_async_db),
):
    """Update the global WhatsApp sending stop switch."""
    stored = await set_setting(db, "whatsapp_sending", {"stopped": body.stopped})
    return {"stopped": bool(stored.get("stopped"))}
