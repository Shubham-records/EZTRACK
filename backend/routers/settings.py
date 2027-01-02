from fastapi import APIRouter, Depends, HTTPException, status, Request
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from decimal import Decimal
from types import SimpleNamespace
from typing import List

from core.database import get_async_db
from core.dependencies import get_caller_role, get_current_gym, require_owner_or_manager
from models import Gym, GymSettings, MemberPricing, ProteinPricing, PTPricing
from schemas.settings import GymSettingsCreate, GymSettingsUpdate, GymSettingsResponse, BulkPricingMatrixRequest, BulkProteinPricingRequest, BulkPTPricingRequest
from core.cache import invalidate_gym_settings
from core.gym_settings_defaults import GYM_SETTINGS_DEFAULTS, MIN_ONE_FIELDS, effective_setting
from core.rate_limit import rate_limit
from services.whatsapp.bills import auto_readiness

router = APIRouter()


# ============ GYM SETTINGS ============

def _with_defaults(settings: GymSettings) -> SimpleNamespace:
    """Copy a saved row for the response, with the values that the app uses.

    The copy is separate from the ORM object. A commit cannot save the defaults.
    """
    values = {c.name: getattr(settings, c.name) for c in GymSettings.__table__.columns}
    for key in GYM_SETTINGS_DEFAULTS:
        values[key] = effective_setting(settings, key)
    return SimpleNamespace(**values)


# Field names for the error messages. They match the labels of the settings screens.
_FIELD_LABELS = {
    "expiryRange": "Plan Expiry Alert",
    "postExpiryGraceDays": "Plan Expiry Grace",
    "admissionExpiryDays": "Admission Expiry",
    "expiryWarningDays": "Expiry Warning",
    "reminderDaysBefore": "Reminder Days Before Expiry",
    "lowStockThreshold": "Low Stock Threshold",
    "reorderPoint": "Reorder Point",
    "invoiceStartNumber": "Starting Invoice Number",
    "admissionFee": "Admission Fee",
    "reAdmissionFee": "Re-Admission Fee",
    "readmissionDiscount": "Readmission Discount",
    "memberGSTPercent": "Member GST %",
    "admissionGSTPercent": "Admission GST %",
    "reAdmissionGSTPercent": "Re-Admission GST %",
    "renewalGSTPercent": "Renewal GST %",
    "proteinGSTPercent": "Protein GST %",
    "whatsappSendMode": "WhatsApp Send Mode",
    "whatsappLowBalance": "WhatsApp Low Balance Limit",
}

# The GST fields for the membership bill types.
_BILL_GST_FIELDS = ("admissionGSTPercent", "reAdmissionGSTPercent", "renewalGSTPercent")

# Fields that accept 0, with the largest permitted value.
_ZERO_OK_MAXIMUMS = {
    "admissionFee": 9999999999.99,  # Numeric(12, 2) column
    "reAdmissionFee": 9999999999.99,
    "readmissionDiscount": 100,
    "memberGSTPercent": 100,
    "admissionGSTPercent": 100,
    "reAdmissionGSTPercent": 100,
    "renewalGSTPercent": 100,
    "proteinGSTPercent": 100,
    "whatsappLowBalance": 9999999999.99,  # Numeric(12, 2) column
}


def _check_ranges(update_data: dict) -> None:
    """Reject a number that is out of range. A null passes: it keeps the stored value."""
    for key, value in update_data.items():
        if value is None:
            continue
        message = None
        if key == "whatsappSendMode" and value not in ("MANUAL", "AUTO"):
            message = "must be MANUAL or AUTO."
        elif key in MIN_ONE_FIELDS:
            if value < 1:
                message = "must be 1 or more."
        elif key in _ZERO_OK_MAXIMUMS:
            # A NaN fails each comparison, so it does not pass here.
            if value < 0:
                message = "must be 0 or more."
            elif not value <= _ZERO_OK_MAXIMUMS[key]:
                message = f"must be from 0 to {_ZERO_OK_MAXIMUMS[key]}."
        if message:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"{_FIELD_LABELS[key]} {message}",
            )


async def _check_whatsapp_change(
    db: AsyncSession,
    gym_id,
    settings: GymSettings | None,
    update_data: dict,
    role: str,
) -> None:
    """Only an owner can change the WhatsApp fields. AUTO needs a ready account."""
    changed = {}
    for key in ("whatsappSendMode", "whatsappLowBalance"):
        value = update_data.get(key)
        if value is None:
            continue
        current = effective_setting(settings, key)
        if key == "whatsappLowBalance":
            same = Decimal(str(value)) == Decimal(str(current))
        else:
            same = value == current
        if not same:
            changed[key] = value
    if not changed:
        return
    if role != "OWNER":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only the owner can change the WhatsApp settings.",
        )
    if changed.get("whatsappSendMode") == "AUTO":
        _conn, missing, _uses = await auto_readiness(db, gym_id)
        if missing:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Automatic send is not ready. " + " ".join(missing),
            )


@router.get("", response_model=GymSettingsResponse)
@router.get("/", response_model=GymSettingsResponse)
async def get_settings(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
):
    """Get gym settings. Returns defaults for new gyms without writing to DB (INIT-FIX-01).
    Auto-creation is handled lazily by the first PUT /settings call to prevent
    IntegrityError races when concurrent page-load requests all try to INSERT simultaneously.
    """
    stmt = select(GymSettings).where(GymSettings.gymId == current_gym.id)
    res = await db.execute(stmt)
    settings = res.scalars().first()

    if not settings:
        # Return in-memory defaults — no DB write on GET (prevents race on first login)
        from datetime import datetime, timezone
        from schemas.settings import GymSettingsBase
        import uuid
        defaults = GymSettingsBase().model_dump()
        now = datetime.now(timezone.utc)
        # Construct a minimal response-compatible object
        fake = SimpleNamespace(
            id=str(uuid.uuid4()),
            gymId=str(current_gym.id),
            createdAt=now,
            updatedAt=now,
            **defaults,
        )
        return fake

    return _with_defaults(settings)


@router.put("", response_model=GymSettingsResponse)
@router.put("/", response_model=GymSettingsResponse)
@rate_limit("10/minute")
async def update_settings(
    data: GymSettingsUpdate,
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    caller: tuple[str, str, str | None] = Depends(get_caller_role),
):
    """Update gym settings."""
    update_data = data.model_dump(exclude_unset=True)
    _check_ranges(update_data)  # before any change to the database

    stmt = select(GymSettings).where(GymSettings.gymId == current_gym.id)
    res = await db.execute(stmt)
    settings = res.scalars().first()
    
    await _check_whatsapp_change(db, current_gym.id, settings, update_data, caller[0])

    if not settings:
        settings = GymSettings(gymId=current_gym.id)
        db.add(settings)
    
    # An old app has one membership GST field. Copy a changed value to the three new fields.
    member_gst = update_data.get("memberGSTPercent")
    if (
        member_gst is not None
        and not any(key in update_data for key in _BILL_GST_FIELDS)
        and member_gst != float(effective_setting(settings, "memberGSTPercent"))
    ):
        update_data.update(dict.fromkeys(_BILL_GST_FIELDS, member_gst))

    # Update only the fields in the request.
    # A null keeps the stored value, unless the default of the field is also null.
    for key, value in update_data.items():
        if value is None and GYM_SETTINGS_DEFAULTS[key] is not None:
            continue
        setattr(settings, key, value)
    
    gym_id = current_gym.id

    await db.commit()
    await db.refresh(settings)
    await invalidate_gym_settings(gym_id, db=db)
    return _with_defaults(settings)





# ============ MEMBER PRICING MATRIX ============

@router.get("/pricing/member-matrix")
async def get_member_pricing_matrix(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db)
):
    """Get member pricing as a matrix (plan × period)."""
    stmt = select(MemberPricing).where(
        MemberPricing.gymId == current_gym.id,
        MemberPricing.isActive == True
    )
    res = await db.execute(stmt)
    configs = res.scalars().all()
    
    # Build matrix
    matrix = {}
    for config in configs:
        if config.planType not in matrix:
            matrix[config.planType] = {}
        matrix[config.planType][config.periodType] = {
            "id": config.id,
            "price": config.basePrice,
            "offerDiscount": config.offerDiscount
        }
    
    return matrix


@router.post("/pricing/member-matrix/bulk")
async def update_member_pricing_bulk(
    data: BulkPricingMatrixRequest,  # SW-08: typed; { "matrix": { "Strength": { "Monthly": 1000 } } }
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Bulk update member pricing matrix.
    SW-08: Replaced raw dict with BulkPricingMatrixRequest. Body must be
    { "matrix": { "<PlanType>": { "<PeriodType>": <price> } } }.
    """
    for plan_type, periods in data.matrix.items():
        for period_type, price in periods.items():
            stmt = select(MemberPricing).where(
                MemberPricing.gymId == current_gym.id,
                MemberPricing.planType == plan_type,
                MemberPricing.periodType == period_type
            )
            res = await db.execute(stmt)
            existing = res.scalars().first()
            if existing:
                existing.basePrice = float(price)
                # A deleted plan that is added again must show again.
                existing.isActive = True
            else:
                db.add(MemberPricing(
                    gymId=current_gym.id,
                    planType=plan_type,
                    periodType=period_type,
                    basePrice=float(price)
                ))
    await db.commit()
    return {"message": "Pricing updated successfully"}


@router.delete("/pricing/member-matrix/{plan_type}")
async def delete_member_plan(
    plan_type: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Soft delete all pricing configs for a specific plan type."""
    stmt = select(MemberPricing).where(
        MemberPricing.gymId == current_gym.id,
        MemberPricing.planType == plan_type,
        MemberPricing.isActive == True
    )
    res = await db.execute(stmt)
    configs = res.scalars().all()
    
    if not configs:
        raise HTTPException(status_code=404, detail="Plan not found")
    
    for config in configs:
        config.isActive = False
    
    await db.commit()
    return {"message": f"Plan '{plan_type}' deleted successfully"}


# ============ PROTEIN PRICING DEFAULTS ============

@router.get("/pricing/protein-defaults")
async def get_protein_pricing_defaults(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db)
):
    """Get protein pricing defaults by brand."""
    stmt = select(ProteinPricing).where(
        ProteinPricing.gymId == current_gym.id,
        ProteinPricing.isActive == True
    )
    res = await db.execute(stmt)
    configs = res.scalars().all()
    
    # Build brand defaults
    defaults = {}
    for config in configs:
        defaults[config.brandName] = {
            "id": config.id,
            "marginType": config.marginType,
            "marginValue": config.marginValue,
            "offerDiscount": config.offerDiscount
        }
    
    return defaults


@router.post("/pricing/protein-defaults/bulk")
async def update_protein_pricing_bulk(
    data: BulkProteinPricingRequest,  # SW-08: typed; { "matrix": { "ON": { "marginType": ..., "marginValue": 15 } } }
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Bulk update protein pricing defaults by brand.
    SW-08: Replaced raw dict with BulkProteinPricingRequest. Body must be
    { "matrix": { "<BrandName>": { "marginType": ..., "marginValue": ..., "offerDiscount": ... } } }.
    """
    for brand_name, config_data in data.matrix.items():
        stmt = select(ProteinPricing).where(
            ProteinPricing.gymId == current_gym.id,
            ProteinPricing.brandName == brand_name
        )
        res = await db.execute(stmt)
        existing = res.scalars().first()
        if existing:
            existing.marginType    = config_data.get("marginType", existing.marginType)
            existing.marginValue   = config_data.get("marginValue", existing.marginValue)
            existing.offerDiscount = config_data.get("offerDiscount", existing.offerDiscount)
        else:
            db.add(ProteinPricing(
                gymId=current_gym.id,
                brandName=brand_name,
                basePrice=0,
                marginType=config_data.get("marginType"),
                marginValue=config_data.get("marginValue"),
                offerDiscount=config_data.get("offerDiscount", 0)
            ))
    await db.commit()
    return {"message": "Protein pricing defaults updated successfully"}


# ============ PERSONAL TRAINING PRICING MATRIX ============

@router.get("/pricing/pt-matrix")
async def get_pt_pricing_matrix(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db)
):
    """Get personal training pricing as a matrix (plan × period)."""
    stmt = select(PTPricing).where(
        PTPricing.gymId == current_gym.id,
        PTPricing.isActive == True
    )
    res = await db.execute(stmt)
    configs = res.scalars().all()
    
    # Build matrix
    matrix = {}
    for config in configs:
        if config.planType not in matrix:
            matrix[config.planType] = {}
        matrix[config.planType][config.periodType] = {
            "id": config.id,
            "price": config.basePrice,
            "offerDiscount": config.offerDiscount
        }
    
    return matrix


@router.post("/pricing/pt-matrix/bulk")
async def update_pt_pricing_bulk(
    data: BulkPTPricingRequest,  # SW-08: typed; { "matrix": { "1-on-1": { "Monthly": 3000 } } }
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Bulk update personal training pricing matrix.
    SW-08: Replaced raw dict with BulkPTPricingRequest. Body must be
    { "matrix": { "<PlanType>": { "<PeriodType>": <price> } } }.
    """
    for plan_type, periods in data.matrix.items():
        for period_type, price in periods.items():
            stmt = select(PTPricing).where(
                PTPricing.gymId == current_gym.id,
                PTPricing.planType == plan_type,
                PTPricing.periodType == period_type
            )
            res = await db.execute(stmt)
            existing = res.scalars().first()
            if existing:
                existing.basePrice = float(price)
                # A deleted plan that is added again must show again.
                existing.isActive = True
            else:
                new_config = PTPricing(
                    gymId=current_gym.id,
                    planType=plan_type,
                    periodType=period_type,
                    basePrice=float(price)
                )
                db.add(new_config)
    
    await db.commit()
    return {"message": "PT pricing updated successfully"}


@router.delete("/pricing/pt-matrix/{plan_type}")
async def delete_pt_plan(
    plan_type: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Soft delete all PT pricing configs for a specific plan type."""
    stmt = select(PTPricing).where(
        PTPricing.gymId == current_gym.id,
        PTPricing.planType == plan_type,
        PTPricing.isActive == True
    )
    res = await db.execute(stmt)
    configs = res.scalars().all()
    
    if not configs:
        raise HTTPException(status_code=404, detail="PT plan not found")
    
    for config in configs:
        config.isActive = False
    
    await db.commit()
    return {"message": f"PT plan '{plan_type}' deleted successfully"}
