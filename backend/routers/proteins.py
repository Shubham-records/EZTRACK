import logging
import math
from fastapi import APIRouter, Depends, HTTPException, status, UploadFile, File, Request, BackgroundTasks
from fastapi.responses import Response
from sqlalchemy.orm import Session
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import update, delete
from typing import List, Optional

from pydantic import BaseModel, Field

from core.database import get_async_db
from core.dependencies import get_current_gym, require_owner_or_manager
from core.format_utils import parse_date, format_date, safe_orm_to_dict
from core.cache import get_async_gym_settings
from core.gym_settings_defaults import effective_setting
from core.queries import low_stock_predicate
from models import Gym, ProteinStock, GymSettings, ProteinLot
from schemas.protein import ProteinCreate, ProteinUpdate, ProteinInlineUpdate, BulkProteinCreate, ProteinResponse, BulkDeleteRequest, ProteinLotCreate, ProteinLotUpdate
from sqlalchemy.sql import func
from core.audit_utils import log_audit
from core.storage import upload_image, get_signed_url, delete_image, StorageFolder, get_signed_url_or_none
from core.rate_limit import rate_limit
from core.idempotency import IdempotentRoute

logger = logging.getLogger(__name__)
router = APIRouter(route_class=IdempotentRoute)


async def _resync_protein_quantity(db: AsyncSession, protein_id: str, gym_id: str, delta: int = None) -> None:
    """WA-4: Lock the ProteinStock row and update Quantity by delta (or recompute).
    Replaces the DB trigger — eliminates hot-row contention from concurrent lot inserts."""
    locked = await db.execute(
        select(ProteinStock).where(
            ProteinStock.id == protein_id,
            ProteinStock.gymId == gym_id,
        ).with_for_update()
    )
    protein = locked.scalars().first()
    if protein is None:
        return
        
    if delta is not None:
        protein.Quantity = max(0, (protein.Quantity or 0) + delta)
    else:
        sum_res = await db.execute(
            select(func.coalesce(func.sum(ProteinLot.quantity), 0)).where(
                ProteinLot.proteinId == protein_id,
                ProteinLot.gymId == gym_id,
            )
        )
        protein.Quantity = int(sum_res.scalar())

class StockAdjustment(BaseModel):
    adjustment: int = Field(..., ge=-10000, le=10000)
    reason: Optional[str] = Field(None, max_length=500)


def _to_float(value) -> float:
    """Convert value to a finite float. Return 0.0 for None."""
    if value is None:
        return 0.0
    if isinstance(value, bool):
        raise TypeError("Boolean is not a valid price.")
    num = float(value)
    if not math.isfinite(num):
        raise ValueError("Price must be finite.")
    return num


def calculate_selling_price(landing_price, margin: float = 0, offer: float = 0) -> float:
    """Calculate selling price: Landing + Margin - Offer."""
    landing = _to_float(landing_price)
    margin_val = _to_float(margin)
    offer_val = _to_float(offer)
    return round(landing + margin_val - offer_val, 2)


def calculate_profit_amount(selling_price, landing_price) -> float:
    """Calculate profit amount per unit: Selling - Landing."""
    selling = _to_float(selling_price)
    landing = _to_float(landing_price)
    return round(selling - landing, 2)


def recalculate_computed_fields(protein):
    """Recalculate ProfitAmount after an edit. Keep the old value on invalid input."""
    try:
        landing = _to_float(protein.LandingPrice)
        selling = _to_float(protein.SellingPrice)
        protein.ProfitAmount = round(selling - landing, 2)
    except (ValueError, TypeError) as exc:
        logger.warning("Keep old ProfitAmount after invalid price input: %s", exc)



async def _gym_low_stock_threshold(gym_id, db: AsyncSession) -> int:
    """The low stock limit of the gym, for a product that has no own limit."""
    settings = await get_async_gym_settings(gym_id, db)
    return effective_setting(settings, "lowStockThreshold")


def map_protein_response(p: ProteinStock, low_stock_threshold: int, resolve_image: bool = True):
    """SEC-VULN-12: Uses explicit allowlist instead of __dict__.copy()
    to prevent leaking new model columns to API responses."""
    _PROTEIN_ALLOWED_FIELDS = {
        'id', 'Brand', 'ProductName', 'Flavour', 'Weight',
        'Quantity', 'MRPPrice', 'LandingPrice', 'SellingPrice',
        'MarginPrice', 'OfferPrice', 'ProfitAmount', 'StockThreshold',
        'Remark', 'createdAt', 'updatedAt', 'gymId', 'Year', 'Month',
        'isDeleted',
    }
    p_dict = safe_orm_to_dict(p, _PROTEIN_ALLOWED_FIELDS)
    p_dict['id'] = str(p.id)
    p_dict['_id'] = str(p.id)
    p_dict['gymId'] = str(p.gymId)
    p_dict['hasImage'] = getattr(p, 'hasImage', False) or False
    p_dict['isDeleted'] = bool(p.isDeleted)
    p_dict['status'] = 'Archived' if p.isDeleted else 'Active'
    p_dict['qty_limit'] = '5 or less' if (p.Quantity or 0) <= 5 else 'All'
    
    if p.ExpiryDate:
        from datetime import date, timedelta
        expiry_date = p.ExpiryDate
        today = date.today()
        two_months_later = today + timedelta(days=60)
        p_dict['expiry_limit'] = 'Expiring in 2 months' if (expiry_date >= today and expiry_date <= two_months_later) else 'All'
    else:
        p_dict['expiry_limit'] = 'All'
    
    if resolve_image:
        p_dict['imageUrl'] = get_signed_url_or_none(getattr(p, 'imageUrl', None))

    # Always recompute TotalPrice and ProfitAmount dynamically
    qty = p.Quantity or 0
    landing = float(p.LandingPrice) if p.LandingPrice else 0.0
    selling = float(p.SellingPrice) if p.SellingPrice else 0.0
    p_dict['TotalPrice'] = round(qty * landing, 2)
    p_dict['ProfitAmount'] = round(selling - landing, 2)

    # Calculate low stock indicator
    threshold = p.StockThreshold or low_stock_threshold
    p_dict['isLowStock'] = qty < threshold
    # Format ExpiryDate for JSON response
    p_dict['ExpiryDate'] = format_date(p.ExpiryDate)
    # Attach lots summary
    try:
        p_dict['lots'] = []
        for lot in getattr(p, 'lots', []) or []:
            p_dict['lots'].append({
                'id': str(lot.id),
                'lotNumber': lot.lotNumber,
                'quantity': lot.quantity,
                'purchasePrice': lot.purchasePrice,
                'sellingPrice': lot.sellingPrice,
                'expiryDate': format_date(lot.expiryDate),
            })
    except Exception:
        p_dict['lots'] = []

    # Return the validated Pydantic model dump to prevent field leakage
    return ProteinResponse.model_validate(p_dict).model_dump(by_alias=True)


@router.get("")
@router.get("/")
async def get_proteins(
    page: int = 1,
    page_size: int = 30,
    search: str = "",
    brand: Optional[str] = None,
    low_stock_only: Optional[bool] = False,
    qty_five_or_less: bool = False,
    expiring_soon: bool = False,
    show_deleted: bool = False,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None
):
    """Get proteins with server-side pagination. STAFF can read to support protein billing."""
    # Get gym settings for default threshold
    settings = await get_async_gym_settings(current_gym.id, db)
    default_threshold = effective_setting(settings, "lowStockThreshold")
    
    query = select(ProteinStock).where(
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == show_deleted
    )
    
    if brand:
        query = query.where(ProteinStock.Brand == brand)
    
    if search:
        # SEC-VULN-08: Escape backslash first, then ILIKE wildcards.
        # Without escaping backslash first, \\% becomes \\\\% which PostgreSQL
        # interprets as literal \\ + unescaped % (wildcard injection).
        safe_search = search.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
        search_term = f"%{safe_search}%"
        from sqlalchemy import or_
        query = query.where(
            or_(
                ProteinStock.ProductName.ilike(search_term),
                ProteinStock.Brand.ilike(search_term),
                ProteinStock.Flavour.ilike(search_term),
            )
        )
    
    if low_stock_only:
        query = query.where(low_stock_predicate(default_threshold))

    if qty_five_or_less:
        query = query.where(ProteinStock.Quantity <= 5)

    if expiring_soon:
        from datetime import date, timedelta
        today = date.today()
        two_months_later = today + timedelta(days=60)
        query = query.where(ProteinStock.ExpiryDate >= today, ProteinStock.ExpiryDate <= two_months_later)
    
    # Issue-16: build a separate count expression with the same WHERE conditions
    # instead of wrapping the data-shaped query as a subquery.  The subquery form
    # prevents the planner from using simple COUNT(*) optimisations.
    from sqlalchemy import func
    count_query = select(func.count(ProteinStock.id)).where(
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == show_deleted,
    )
    if brand:
        count_query = count_query.where(ProteinStock.Brand == brand)
    if search:
        count_query = count_query.where(
            or_(
                ProteinStock.ProductName.ilike(search_term),
                ProteinStock.Brand.ilike(search_term),
                ProteinStock.Flavour.ilike(search_term),
            )
        )
    if low_stock_only:
        count_query = count_query.where(low_stock_predicate(default_threshold))
    if qty_five_or_less:
        count_query = count_query.where(ProteinStock.Quantity <= 5)
    if expiring_soon:
        from datetime import date, timedelta
        today = date.today()
        two_months_later = today + timedelta(days=60)
        count_query = count_query.where(ProteinStock.ExpiryDate >= today, ProteinStock.ExpiryDate <= two_months_later)
    total_res = await db.execute(count_query)
    total = total_res.scalar() or 0
    
    # MED-AUDIT: Cap page size at 200 to prevent event loop blockage on max-page list
    page_size = max(1, min(page_size, 200))
    offset = (page - 1) * page_size
    query = query.order_by(ProteinStock.createdAt.desc()).offset(offset).limit(page_size)
    proteins_res = await db.execute(query)
    proteins = proteins_res.scalars().all()
    total_pages = (total + page_size - 1) // page_size if page_size > 0 else 1
    
    # Pre-map the dicts without signed URLs
    data = [map_protein_response(p, default_threshold, resolve_image=False) for p in proteins]
    
    # Resolve images concurrently
    from core.storage import async_get_signed_url_or_none
    import asyncio
    
    async def resolve_img(idx, storage_key):
        url = await async_get_signed_url_or_none(storage_key)
        data[idx]['imageUrl'] = url

    tasks = []
    for i, p in enumerate(proteins):
        key = getattr(p, 'imageUrl', None)
        if key:
            tasks.append(resolve_img(i, key))
            
    if tasks:
        await asyncio.gather(*tasks)
    
    return {
        "data": data,
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages
    }


@router.get("/brands")
async def get_protein_brands(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None
):
    """Get list of unique brands. STAFF can read for protein billing filter."""
    stmt = select(ProteinStock.Brand).where(
        ProteinStock.gymId == current_gym.id,
        ProteinStock.Brand != None
    ).distinct()
    res = await db.execute(stmt)
    proteins = res.all()
    return [p[0] for p in proteins if p[0]]


@router.get("/low-stock")
async def get_low_stock_proteins(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """Get proteins below stock threshold."""
    settings = await get_async_gym_settings(current_gym.id, db)
    default_threshold = effective_setting(settings, "lowStockThreshold")
    
    from sqlalchemy import func
    
    # SEC-PERF: Filter directly in DB using coalesce
    stmt = select(ProteinStock).where(
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False,
        ProteinStock.Quantity < func.coalesce(ProteinStock.StockThreshold, default_threshold)
    )
    proteins_res = await db.execute(stmt)
    proteins = proteins_res.scalars().all()
    
    low_stock = [map_protein_response(p, default_threshold) for p in proteins]
    
    return {
        "count": len(low_stock),
        "items": low_stock
    }


@router.get("/summary")
async def get_protein_summary(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """Get protein stock summary statistics.

    SW-13 / PB-06: Replaced Python-loop aggregation with SQL aggregates.
    Previously loaded ALL protein rows into memory — O(n) CPU + memory.
    Now runs a single SQL GROUP aggregate — O(1) from application perspective.
    """
    settings = await get_async_gym_settings(current_gym.id, db)
    default_threshold = effective_setting(settings, "lowStockThreshold")

    # Single SQL aggregate — no Python iteration over rows
    from sqlalchemy import case, func
    agg_stmt = select(
        func.count().label("total_items"),
        func.coalesce(func.sum(ProteinStock.Quantity), 0).label("total_quantity"),
        func.coalesce(
            func.sum(ProteinStock.Quantity * ProteinStock.LandingPrice), 0
        ).label("total_stock_value"),
        func.coalesce(
            func.sum(ProteinStock.Quantity * ProteinStock.SellingPrice), 0
        ).label("total_potential_revenue"),
        # Count items where Quantity < COALESCE(StockThreshold, default_threshold)
        func.sum(
            case(
                (ProteinStock.Quantity < func.coalesce(ProteinStock.StockThreshold, default_threshold), 1),
                else_=0
            )
        ).label("low_stock_count"),
    ).where(
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False,
    )
    agg_res = await db.execute(agg_stmt)
    agg = agg_res.one()

    # Unique brands — separate lightweight query (COUNT DISTINCT)
    ub_stmt = select(
        func.count(func.distinct(ProteinStock.Brand))
    ).where(
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False,
        ProteinStock.Brand.isnot(None),
        ProteinStock.Brand != "",
    )
    ub_res = await db.execute(ub_stmt)
    unique_brands = ub_res.scalar() or 0

    total_stock  = float(agg.total_stock_value or 0)
    total_rev    = float(agg.total_potential_revenue or 0)

    return {
        "totalItems":           int(agg.total_items or 0),
        "totalQuantity":        int(agg.total_quantity or 0),
        "totalStockValue":      round(total_stock, 2),
        "totalPotentialRevenue": round(total_rev, 2),
        "potentialProfit":      round(total_rev - total_stock, 2),
        "lowStockCount":        int(agg.low_stock_count or 0),
        "uniqueBrands":         int(unique_brands),
    }


@router.get("/{protein_id}", response_model=ProteinResponse)
async def get_protein(
    protein_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),  # SEC-HIGH: LandingPrice (cost data) must not leak to STAFF
    background_tasks: BackgroundTasks = None
):
    """Get single protein by ID."""
    stmt = select(ProteinStock).where(
        ProteinStock.id == protein_id,
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False
    )
    res = await db.execute(stmt)
    protein = res.scalars().first()
    
    if not protein:
        raise HTTPException(status_code=404, detail="Protein not found")
    
    return map_protein_response(protein, await _gym_low_stock_threshold(current_gym.id, db))


@router.post("", response_model=ProteinResponse, status_code=status.HTTP_201_CREATED)
@router.post("/", response_model=ProteinResponse, status_code=status.HTTP_201_CREATED)
@rate_limit("30/minute")
async def create_protein(
    data: ProteinCreate,
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager), # SEC-VULN-12: only owner/manager can create protein stock
    background_tasks: BackgroundTasks = None
):
    """Create a new protein stock entry."""
    protein_data = data.model_dump()
    
    # Auto-calculate selling price if not provided
    if protein_data.get('LandingPrice') and not protein_data.get('SellingPrice'):
        protein_data['SellingPrice'] = calculate_selling_price(
            protein_data.get('LandingPrice'),
            protein_data.get('MarginPrice', 0),
            protein_data.get('OfferPrice', 0)
        )
    
    # Auto-calculate profit amount
    selling = protein_data.get('SellingPrice')
    landing = protein_data.get('LandingPrice')
    if selling and landing:
        protein_data['ProfitAmount'] = calculate_profit_amount(selling, landing)
    # Parse ExpiryDate string to native Date
    if protein_data.get('ExpiryDate'):
        protein_data['ExpiryDate'] = parse_date(protein_data['ExpiryDate'])
    
    protein = ProteinStock(gymId=current_gym.id, **protein_data)
    db.add(protein)
    await db.commit()
    await db.refresh(protein)

    return map_protein_response(protein, await _gym_low_stock_threshold(current_gym.id, db))


@router.post("/bulk-create", status_code=202)
@rate_limit("10/minute")
async def bulk_create_proteins(
    data: BulkProteinCreate,
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None
):
    """SW-06: Bulk create proteins — returns 202 with jobId for large imports."""
    import asyncio
    from core.background import create_job

    gym_id = current_gym.id
    stocks_data = data.stocks  # capture before request scope ends

    async def _protein_batch_fn(bg_db, batch):
        for stock_data in batch:
            landing = float(stock_data.LandingPrice or 0)
            margin  = float(stock_data.MarginPrice or 0)
            offer   = float(stock_data.OfferPrice or 0)
            if stock_data.SellingPrice is not None:
                selling = float(stock_data.SellingPrice)
            else:
                selling = calculate_selling_price(landing, margin, offer)
            protein = ProteinStock(
                gymId=gym_id,
                Year=stock_data.Year, Month=stock_data.Month,
                Brand=stock_data.Brand, ProductName=stock_data.ProductName,
                Flavour=stock_data.Flavour, Weight=str(stock_data.Weight or ""),
                Quantity=int(stock_data.Quantity or 0), MRPPrice=float(stock_data.MRPPrice or 0),
                LandingPrice=landing, Remark=stock_data.Remark,
                MarginPrice=margin, OfferPrice=offer, SellingPrice=selling,
                ExpiryDate=parse_date(stock_data.ExpiryDate),
                StockThreshold=int(stock_data.StockThreshold or 5),
            )
            recalculate_computed_fields(protein)
            bg_db.add(protein)
        await bg_db.flush()

    # Small imports (≤100 rows) — process inline
    if len(data.stocks) <= 100:
        from core.bulk import bulk_runner
        created_count, failed_count = await bulk_runner(
            stocks_data, _protein_batch_fn,
            gym_id=gym_id, job_label="bulk_create_proteins",
            inline=True, db=db
        )
        # WA-audit: audit the inline path — previously no audit was logged for ≤100 rows
        log_audit(db, current_gym.id, "ProteinStock", "bulk", "BULK_CREATE",
                  {"created": created_count, "failed": failed_count, "total": len(data.stocks)},
                  current_gym.username)
        await db.commit()
        return {"message": f"Created {created_count} proteins, {failed_count} failed", "count": created_count, "failed": failed_count}

    # Large imports (>100 rows) — offload to background
    job_id = await create_job(db, current_gym.id, "bulk_create_proteins", total=len(data.stocks))

    async def _bg_bulk_create_proteins():
        from core.bulk import bulk_runner
        await bulk_runner(
            stocks_data, _protein_batch_fn,
            gym_id=gym_id, job_id=job_id, job_label="bulk_create_proteins",
        )

    asyncio.create_task(_bg_bulk_create_proteins())
    return {"jobId": job_id, "message": f"Import of {len(data.stocks)} proteins started in background. Poll GET /api/jobs/{job_id} for status."}


@router.post("/bulk-delete")
async def bulk_delete_proteins(
    data: BulkDeleteRequest,   # SW-06: typed, max 500 ids enforced by Pydantic
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """SW-06: Replaced raw dict with BulkDeleteRequest schema.
    Pydantic validates ids is a non-empty list of strings with at most 500 items.
    """
    ids = data.ids

    try:
        from datetime import datetime, timezone
        stmt = update(ProteinStock).where(
            ProteinStock.id.in_(ids),
            ProteinStock.gymId == current_gym.id
        ).values(isDeleted=True, deletedAt=datetime.now(timezone.utc))
        result = await db.execute(stmt)
        # SEC-NEW-04: Audit log for bulk soft-deletes
        log_audit(db, current_gym.id, "ProteinStock", "bulk", "DELETE",
                  {"ids_count": result.rowcount, "requested_ids": len(ids)},
                  current_gym.username)
        await db.commit()
        return {"message": f"Deleted {result.rowcount} proteins", "count": result.rowcount}
    except Exception as e:
        await db.rollback()
        logger.error(str(e))
        raise HTTPException(status_code=500, detail="Operation failed. Please try again.")


async def _apply_protein_update(
    protein: ProteinStock,
    update_dict: dict,
    current_gym: Gym,
    db: AsyncSession,
    background_tasks: BackgroundTasks = None,
):
    # Capture old prices as float before mutation for JSON-safe audit diff.
    price_fields = ['SellingPrice', 'LandingPrice', 'MarginPrice', 'OfferPrice', 'MRPPrice']
    old_prices = {
        k: (float(getattr(protein, k)) if getattr(protein, k, None) is not None else None)
        for k in price_fields
    }
    old_landing = old_prices.get('LandingPrice') or 0.0
    old_selling = old_prices.get('SellingPrice') or 0.0
    
    # Parse ExpiryDate string → native Date
    if 'ExpiryDate' in update_dict and isinstance(update_dict['ExpiryDate'], str):
        update_dict['ExpiryDate'] = parse_date(update_dict['ExpiryDate'])
    
    # MED-29: Explicit allowlist at the persistence boundary.
    _PROTEIN_UPDATE_ALLOWLIST = frozenset({
        "Year", "Month", "Brand", "ProductName", "Flavour", "Weight", "Quantity", "MRPPrice",
        "LandingPrice", "Remark", "SellingPrice", "ProfitAmount", "ExpiryDate",
        "MarginPrice", "OfferPrice", "StockThreshold"
    })

    for key, value in update_dict.items():
        if key in _PROTEIN_UPDATE_ALLOWLIST and hasattr(protein, key):
            setattr(protein, key, value)
    
    has_new_selling = update_dict.get('SellingPrice') is not None
    has_new_margin = update_dict.get('MarginPrice') is not None
    try:
        new_landing = _to_float(update_dict.get('LandingPrice')) if update_dict.get('LandingPrice') is not None else 0.0
    except (ValueError, TypeError):
        new_landing = 0.0
    has_new_landing = update_dict.get('LandingPrice') is not None and new_landing > 0
    is_first_landing = (
        has_new_landing
        and old_landing == 0.0
        and not has_new_selling
        and not has_new_margin
        and old_selling > 0.0
    )

    if is_first_landing:
        # Keep existing SellingPrice when first LandingPrice is entered without SellingPrice or MarginPrice.
        protein.SellingPrice = old_selling
        try:
            offer = _to_float(protein.OfferPrice)
            landing = _to_float(protein.LandingPrice)
            protein.MarginPrice = round(old_selling - landing + offer, 2)
        except (ValueError, TypeError) as exc:
            logger.warning("Keep old MarginPrice after invalid price input: %s", exc)
            protein.MarginPrice = old_prices.get('MarginPrice')
    elif any(k in update_dict for k in ['LandingPrice', 'MarginPrice', 'OfferPrice']) and 'SellingPrice' not in update_dict:
        # Recalculate SellingPrice when pricing fields change without an explicit SellingPrice.
        # Keep the old SellingPrice if any input is invalid.
        try:
            protein.SellingPrice = calculate_selling_price(
                protein.LandingPrice,
                protein.MarginPrice,
                protein.OfferPrice,
            )
        except (ValueError, TypeError) as exc:
            logger.warning("Keep old SellingPrice after invalid price input: %s", exc)
            protein.SellingPrice = old_prices.get('SellingPrice')
    
    # Recalculate computed fields only if relevant fields changed
    if any(k in update_dict for k in ['Quantity', 'LandingPrice', 'SellingPrice', 'MarginPrice', 'OfferPrice']):
        recalculate_computed_fields(protein)
    
    # Audit log for price changes (powers price history endpoint)
    price_diff = {}
    for k in price_fields:
        new_raw = getattr(protein, k, None)
        try:
            new_val = float(new_raw) if new_raw is not None else None
        except (ValueError, TypeError):
            continue
        old_val = old_prices.get(k)
        if (k in update_dict or (is_first_landing and k == 'MarginPrice')) and new_val != old_val:
            price_diff[k] = {"from": old_val, "to": new_val}
    if price_diff:
        log_audit(db, current_gym.id, "ProteinStock", protein.id, "UPDATE",
                  price_diff, current_gym.username, background_tasks=background_tasks)

@router.put("/{protein_id}", response_model=ProteinResponse)
async def update_protein(
    protein_id: str,
    data: ProteinUpdate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """Update a protein stock entry."""
    stmt = select(ProteinStock).where(
        ProteinStock.id == protein_id,
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False
    )
    res = await db.execute(stmt)
    protein = res.scalars().first()
    
    if not protein:
        raise HTTPException(status_code=404, detail="Protein not found")
    
    try:
        update_data = data.model_dump(exclude_unset=True)
    except AttributeError:
        update_data = data.dict(exclude_unset=True)
        
    await _apply_protein_update(protein, update_data, current_gym, db, background_tasks=background_tasks)
    await db.commit()
    await db.refresh(protein)
    return map_protein_response(protein, await _gym_low_stock_threshold(current_gym.id, db))



@router.delete("/{protein_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_protein(
    protein_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """Delete a protein stock entry."""
    stmt = select(ProteinStock).where(
        ProteinStock.id == protein_id,
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False
    )
    res = await db.execute(stmt)
    protein = res.scalars().first()
    
    if not protein:
        raise HTTPException(status_code=404, detail="Protein not found")
    
    from datetime import datetime, timezone
    protein.isDeleted = True
    protein.deletedAt = datetime.now(timezone.utc)
    
    # Audit log
    log_audit(db, current_gym.id, "ProteinStock", protein_id, "DELETE", None, current_gym.username, background_tasks=background_tasks)
    await db.commit()
    return None


# ============ IMAGE ENDPOINTS ============

@router.post("/{protein_id}/image")
@rate_limit("10/minute")
async def upload_protein_image(
    protein_id: str,
    request: Request,
    file: UploadFile = File(...),
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None
):
    """Upload image for a protein product.
    SEC-HIGH-04 & SEC-HIGH-05: Uses object storage with size + magic byte validation.
    """
    stmt = select(ProteinStock).where(
        ProteinStock.id == protein_id,
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False
    )
    res = await db.execute(stmt)
    protein = res.scalars().first()
    
    if not protein:
        raise HTTPException(status_code=404, detail="Protein not found")
    
    image_data = await file.read()
    
    if getattr(protein, 'imageUrl', None):
        delete_image(protein.imageUrl)
        
    storage_key = await upload_image(image_data, folder=StorageFolder.PROTEINS, mime_type=file.content_type)
    
    protein.imageUrl = storage_key
    protein.hasImage = True
    
    await db.commit()
    return {"message": "Image uploaded successfully", "imageUrl": get_signed_url(storage_key)}


@router.get("/{protein_id}/image")
async def get_protein_image(
    protein_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """Proxy-stream protein product image. LOW-SEC-12: avoids signed URL in browser history."""
    from core.storage import download_image
    stmt = select(ProteinStock).where(
        ProteinStock.id == protein_id,
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False
    )
    res = await db.execute(stmt)
    protein = res.scalars().first()

    if not protein or not getattr(protein, 'imageUrl', None):
        raise HTTPException(status_code=404, detail="Image not found")

    image_bytes, content_type = await download_image(protein.imageUrl)
    return Response(content=image_bytes, media_type=content_type)


@router.delete("/{protein_id}/image", status_code=status.HTTP_204_NO_CONTENT)
async def delete_protein_image(
    protein_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """Delete image for a protein product."""
    stmt = select(ProteinStock).where(
        ProteinStock.id == protein_id,
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False
    )
    res = await db.execute(stmt)
    protein = res.scalars().first()
    
    if not protein:
        raise HTTPException(status_code=404, detail="Protein not found")
    
    if getattr(protein, 'imageUrl', None):
        delete_image(protein.imageUrl)
    
    protein.imageUrl = None
    protein.hasImage = False
    
    await db.commit()
    return None


# ============ STOCK ADJUSTMENT ============

@router.post("/{protein_id}/adjust-stock")
async def adjust_protein_stock(
    protein_id: str,
    data: StockAdjustment,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None
):
    adjustment = data.adjustment
    reason = data.reason
    """Adjust protein stock quantity by creating an adjustment lot. STAFF can do this when processing a protein sale."""
    stmt = select(ProteinStock).where(
        ProteinStock.id == protein_id,
        ProteinStock.gymId == current_gym.id
    )
    res = await db.execute(stmt)
    protein = res.scalars().first()
    
    if not protein:
        raise HTTPException(status_code=404, detail="Protein not found")

    # SCH-NORM-03: Explicit cross-tenant guard before inserting ProteinLot.
    # Same invariant as create_protein_lot — documents that lot.gymId must
    # always equal the parent stock's gymId.
    if protein.gymId != current_gym.id:
        raise HTTPException(
            status_code=403,
            detail="Protein does not belong to this gym",
        )

    current_qty = protein.Quantity or 0
    new_qty = current_qty + adjustment
    
    if new_qty < 0:
        raise HTTPException(status_code=400, detail="Stock cannot be negative")
    
    # Handle stock adjustment by adding/deducting lot quantities
    if adjustment > 0:
        # Create a new purchase lot
        lot = ProteinLot(
            gymId=current_gym.id,
            proteinId=protein.id,
            lotNumber=f"ADJ-{reason or 'Manual'}",
            quantity=adjustment,
            purchasePrice=protein.LandingPrice,
            sellingPrice=protein.SellingPrice,
            expiryDate=protein.ExpiryDate
        )
        db.add(lot)
        await db.flush()
        await _resync_protein_quantity(db, protein.id, current_gym.id)
    else:
        # Deduct from existing lots (FIFO)
        lots_res = await db.execute(
            select(ProteinLot).where(
                ProteinLot.proteinId == protein.id,
                ProteinLot.gymId == current_gym.id,
                ProteinLot.isDeleted == False,
                ProteinLot.quantity > 0
            ).order_by(ProteinLot.createdAt.asc())
        )
        lots = lots_res.scalars().all()
        
        qty_to_deduct = abs(adjustment)
        for lot in lots:
            if qty_to_deduct <= 0:
                break
            if lot.quantity >= qty_to_deduct:
                lot.quantity -= qty_to_deduct
                qty_to_deduct = 0
            else:
                qty_to_deduct -= lot.quantity
                lot.quantity = 0
            db.add(lot)
            
        await db.flush()
        
        # If no lots or not enough lot quantities exist, deduct directly from parent Quantity
        if qty_to_deduct > 0:
            protein.Quantity = max(0, (protein.Quantity or 0) - qty_to_deduct)
            db.add(protein)
        else:
            await _resync_protein_quantity(db, protein.id, current_gym.id)

    log_audit(db, current_gym.id, "ProteinStock", protein_id, "ADJUST_STOCK",
              {"adjustment": adjustment, "new_qty": new_qty, "reason": reason},
              current_gym.username, background_tasks=background_tasks)

    await db.commit()
    await db.refresh(protein)

    return {
        "message": f"Stock adjusted by {adjustment}",
        "previousQuantity": current_qty,
        "newQuantity": protein.Quantity,
        "reason": reason
    }


@router.get("/{protein_id}/lots")
async def get_protein_lots(
    protein_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    stmt = select(ProteinStock).where(
        ProteinStock.id == protein_id,
        ProteinStock.gymId == current_gym.id
    )
    res = await db.execute(stmt)
    protein = res.scalars().first()
    
    if not protein:
        raise HTTPException(status_code=404, detail="Protein not found")

    lots_stmt = select(ProteinLot).where(ProteinLot.proteinId == protein_id, ProteinLot.gymId == current_gym.id)
    lots_res = await db.execute(lots_stmt)
    lots = lots_res.scalars().all()
    
    return [{
        'id': l.id,
        'lotNumber': l.lotNumber,
        'quantity': l.quantity,
        'purchasePrice': l.purchasePrice,
        'sellingPrice': l.sellingPrice,
        'expiryDate': format_date(l.expiryDate),
        'purchaseDate': format_date(l.purchaseDate),
    } for l in lots]


@router.post("/{protein_id}/lots")
@rate_limit("30/minute")
async def create_protein_lot(
    protein_id: str,
    request: Request,
    data: ProteinLotCreate,   # SW-07: typed schema replaces raw dict
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    stmt = select(ProteinStock).where(ProteinStock.id == protein_id, ProteinStock.gymId == current_gym.id)
    res = await db.execute(stmt)
    protein = res.scalars().first()
    
    if not protein:
        raise HTTPException(status_code=404, detail="Protein not found")

    # SCH-NORM-03: Explicit cross-tenant guard
    if protein.gymId != current_gym.id:
        raise HTTPException(status_code=403, detail="Protein does not belong to this gym")

    lot = ProteinLot(
        gymId=current_gym.id,
        proteinId=protein_id,
        quantity=data.quantity,
        expiryDate=parse_date(data.expiryDate),
        purchaseDate=parse_date(data.purchaseDate),
    )
    # Apply optional fields only if present
    if data.notes is not None:
        lot.notes = data.notes
    if data.batchNumber is not None:
        lot.lotNumber = data.batchNumber

    db.add(lot)
    await db.flush()
    await _resync_protein_quantity(db, protein_id, current_gym.id, delta=data.quantity)
    await db.commit()
    await db.refresh(lot)

    return {
        'id': lot.id,
        'lotNumber': lot.lotNumber,
        'quantity': lot.quantity,
        'purchasePrice': lot.purchasePrice,
        'sellingPrice': lot.sellingPrice,
        'expiryDate': format_date(lot.expiryDate),
        'purchaseDate': format_date(lot.purchaseDate),
    }


@router.put("/lots/{lot_id}")
async def update_protein_lot(
    lot_id: str,
    data: ProteinLotUpdate,   # SW-07: typed schema replaces raw dict
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    stmt = select(ProteinLot).where(ProteinLot.id == lot_id, ProteinLot.gymId == current_gym.id)
    res = await db.execute(stmt)
    lot = res.scalars().first()
    
    if not lot:
        raise HTTPException(status_code=404, detail="Lot not found")

    p_stmt = select(ProteinStock).where(ProteinStock.id == lot.proteinId, ProteinStock.gymId == current_gym.id)
    p_res = await db.execute(p_stmt)
    protein = p_res.scalars().first()

    update_data = data.model_dump(exclude_unset=True)

    old_quantity = lot.quantity

    if 'quantity' in update_data and update_data['quantity'] is not None:
        lot.quantity = update_data['quantity']
    if 'expiryDate' in update_data:
        lot.expiryDate = parse_date(update_data['expiryDate'])
    if 'purchaseDate' in update_data:
        lot.purchaseDate = parse_date(update_data['purchaseDate'])
    if 'notes' in update_data:
        lot.notes = update_data['notes']
    if 'batchNumber' in update_data:
        lot.lotNumber = update_data['batchNumber']

    if 'quantity' in update_data:
        delta = lot.quantity - old_quantity
        await _resync_protein_quantity(db, lot.proteinId, current_gym.id, delta=delta)
    await db.commit()
    await db.refresh(lot)

    return {
        'id': lot.id,
        'lotNumber': lot.lotNumber,
        'quantity': lot.quantity,
        'purchasePrice': lot.purchasePrice,
        'sellingPrice': lot.sellingPrice,
        'expiryDate': format_date(lot.expiryDate),
        'purchaseDate': format_date(lot.purchaseDate),
    }


@router.delete("/lots/{lot_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_protein_lot(
    lot_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    stmt = select(ProteinLot).where(ProteinLot.id == lot_id, ProteinLot.gymId == current_gym.id)
    res = await db.execute(stmt)
    lot = res.scalars().first()
    
    if not lot:
        raise HTTPException(status_code=404, detail="Lot not found")

    p_stmt = select(ProteinStock).where(ProteinStock.id == lot.proteinId, ProteinStock.gymId == current_gym.id)
    p_res = await db.execute(p_stmt)
    protein = p_res.scalars().first()
    
    protein_id = lot.proteinId
    delta = -lot.quantity
    await db.execute(delete(ProteinLot).where(ProteinLot.id == lot.id, ProteinLot.gymId == current_gym.id))
    await _resync_protein_quantity(db, protein_id, current_gym.id, delta=delta)
    await db.commit()

    return None
