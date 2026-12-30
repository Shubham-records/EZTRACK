from fastapi import APIRouter, Depends, HTTPException, status, Request
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from typing import List

from core.database import get_async_db
from core.dependencies import get_current_gym, require_owner_or_manager
from models import Gym, GymSettings, MemberPricing, ProteinPricing, PTPricing
from schemas.settings import GymSettingsCreate, GymSettingsUpdate, GymSettingsResponse, BulkPricingMatrixRequest, BulkProteinPricingRequest, BulkPTPricingRequest
from core.cache import invalidate_gym_settings
from core.rate_limit import rate_limit

router = APIRouter()


# ============ GYM SETTINGS ============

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
        from types import SimpleNamespace
        fake = SimpleNamespace(
            id=str(uuid.uuid4()),
            gymId=str(current_gym.id),
            createdAt=now,
            updatedAt=now,
            **defaults,
        )
        return fake

    return settings


@router.put("", response_model=GymSettingsResponse)
@router.put("/", response_model=GymSettingsResponse)
@rate_limit("10/minute")
async def update_settings(
    data: GymSettingsUpdate,
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Update gym settings."""
    stmt = select(GymSettings).where(GymSettings.gymId == current_gym.id)
    res = await db.execute(stmt)
    settings = res.scalars().first()
    
    if not settings:
        settings = GymSettings(gymId=current_gym.id)
        db.add(settings)
    
    # Update only provided fields
    update_data = data.model_dump(exclude_unset=True)
    for key, value in update_data.items():
        setattr(settings, key, value)
    
    gym_id = current_gym.id

    await db.commit()
    await db.refresh(settings)
    await invalidate_gym_settings(gym_id, db=db)
    return settings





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
