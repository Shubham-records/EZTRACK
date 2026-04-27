import logging
from fastapi import APIRouter, Depends, HTTPException, status, UploadFile, File, Request
from fastapi.responses import Response, RedirectResponse
from sqlalchemy.orm import Session
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import update, delete
from typing import List, Optional

from pydantic import BaseModel, Field

from core.database import get_async_db
from core.dependencies import get_current_gym, require_owner_or_manager
from core.format_utils import parse_date, format_date
from core.cache import get_async_gym_settings
from models import Gym, ProteinStock, GymSettings, ProteinLot
from schemas.protein import ProteinCreate, ProteinUpdate, ProteinInlineUpdate, BulkProteinCreate, ProteinResponse, BulkDeleteRequest, ProteinLotCreate, ProteinLotUpdate
from sqlalchemy.sql import func
from core.audit_utils import log_audit
from core.storage import upload_image, get_signed_url, delete_image, StorageFolder, get_signed_url_or_none
from core.rate_limit import rate_limit

logger = logging.getLogger(__name__)
router = APIRouter()


async def _resync_protein_quantity(db: AsyncSession, protein_id) -> None:
    """WA-4: Lock the ProteinStock row and recompute Quantity from ProteinLot SUM.
    Replaces the DB trigger — eliminates hot-row contention from concurrent lot inserts."""
    locked = await db.execute(
        select(ProteinStock).where(ProteinStock.id == protein_id).with_for_update()
    )
    protein = locked.scalars().first()
    if protein is None:
        return
    sum_res = await db.execute(
        select(func.coalesce(func.sum(ProteinLot.quantity), 0)).where(
            ProteinLot.proteinId == protein_id
        )
    )
    protein.Quantity = int(sum_res.scalar())

class StockAdjustment(BaseModel):
    adjustment: int = Field(..., ge=-10000, le=10000)
    reason: Optional[str] = Field(None, max_length=500)


def calculate_selling_price(landing_price, margin: float, offer: float) -> float:
    """Calculate selling price: Landing + Margin - Offer"""
    try:
        landing = float(landing_price) if landing_price else 0
        return landing + (margin or 0) - (offer or 0)
    except (ValueError, TypeError):
        return 0


def calculate_profit_amount(selling_price, landing_price) -> float:
    """Calculate profit amount per pcs: Selling - Landing"""
    try:
        selling = float(selling_price) if selling_price else 0
        landing = float(landing_price) if landing_price else 0
        return round(selling - landing, 2)
    except (ValueError, TypeError):
        return 0


def recalculate_computed_fields(protein):
    """Always recalculate ProfitAmount after any edit. TotalPrice is computed in response."""
    try:
        landing = protein.LandingPrice or 0
        selling = float(protein.SellingPrice) if protein.SellingPrice else 0
        protein.ProfitAmount = round(selling - landing, 2)
    except (ValueError, TypeError):
        pass



def map_protein_response(p: ProteinStock, low_stock_threshold: int = 5):
    """SEC-VULN-12: Uses explicit allowlist instead of __dict__.copy()
    to prevent leaking new model columns to API responses."""
    ALLOWED_FIELDS = {
        'id', 'Brand', 'ProductName', 'Flavour', 'Weight',
        'Quantity', 'MRPPrice', 'LandingPrice', 'SellingPrice',
        'MarginPrice', 'OfferPrice', 'ProfitAmount', 'StockThreshold',
        'Remark', 'createdAt', 'updatedAt',
    }
    p_dict = {k: getattr(p, k, None) for k in ALLOWED_FIELDS}
    p_dict['_id'] = p.id
    p_dict['hasImage'] = getattr(p, 'hasImage', False) or False
    p_dict['imageUrl'] = get_signed_url_or_none(getattr(p, 'imageUrl', None))

    # Always recompute TotalPrice and ProfitAmount dynamically
    qty = p.Quantity or 0
    landing = p.LandingPrice or 0
    selling = float(p.SellingPrice) if p.SellingPrice else 0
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
                'id': lot.id,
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
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Get proteins with server-side pagination."""
    # Get gym settings for default threshold
    settings = await get_async_gym_settings(current_gym.id, db)
    default_threshold = settings.lowStockThreshold if settings and getattr(settings, 'lowStockThreshold', None) is not None else 5
    
    query = select(ProteinStock).where(
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False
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
        query = query.where(ProteinStock.Quantity < ProteinStock.StockThreshold)
    
    # Issue-16: build a separate count expression with the same WHERE conditions
    # instead of wrapping the data-shaped query as a subquery.  The subquery form
    # prevents the planner from using simple COUNT(*) optimisations.
    from sqlalchemy import func
    count_query = select(func.count(ProteinStock.id)).where(
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False,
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
        count_query = count_query.where(ProteinStock.Quantity < ProteinStock.StockThreshold)
    total_res = await db.execute(count_query)
    total = total_res.scalar() or 0
    
    if page_size > 0:
        page_size = min(page_size, 5000)
        offset = (page - 1) * page_size
        query = query.order_by(ProteinStock.createdAt.desc()).offset(offset).limit(page_size)
        proteins_res = await db.execute(query)
        proteins = proteins_res.scalars().all()
        total_pages = (total + page_size - 1) // page_size
    else:
        query = query.order_by(ProteinStock.createdAt.desc())
        proteins_res = await db.execute(query)
        proteins = proteins_res.scalars().all()
        total_pages = 1
        page_size = total
    
    return {
        "data": [map_protein_response(p, default_threshold) for p in proteins],
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages
    }


@router.get("/brands")
async def get_protein_brands(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Get list of unique brands."""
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
    _rbac=Depends(require_owner_or_manager)
):
    """Get proteins below stock threshold."""
    settings = await get_async_gym_settings(current_gym.id, db)
    default_threshold = settings.lowStockThreshold if settings and getattr(settings, 'lowStockThreshold', None) is not None else 5
    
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
    db: AsyncSession = Depends(get_async_db)
):
    """Get protein stock summary statistics.

    SW-13 / PB-06: Replaced Python-loop aggregation with SQL aggregates.
    Previously loaded ALL protein rows into memory — O(n) CPU + memory.
    Now runs a single SQL GROUP aggregate — O(1) from application perspective.
    """
    settings = await get_async_gym_settings(current_gym.id, db)
    default_threshold = settings.lowStockThreshold if settings and getattr(settings, 'lowStockThreshold', None) is not None else 5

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
    
    return map_protein_response(protein)


@router.post("", response_model=ProteinResponse, status_code=status.HTTP_201_CREATED)
@router.post("/", response_model=ProteinResponse, status_code=status.HTTP_201_CREATED)
@rate_limit("30/minute")
async def create_protein(
    data: ProteinCreate,
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)  # SEC-VULN-12: only owner/manager can create protein stock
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

    return map_protein_response(protein)


@router.post("/bulk-create", status_code=202)
@rate_limit("10/minute")
async def bulk_create_proteins(
    data: BulkProteinCreate,
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db)
):
    """SW-06: Bulk create proteins — returns 202 with jobId for large imports."""
    import asyncio
    from core.background import create_job, update_job, complete_job, fail_job
    from core.database import AsyncSessionLocal

    # Small imports (≤100 rows) — process inline
    if len(data.stocks) <= 100:
        created_count: int = 0
        failed_count: int = 0
        batch_size = 100
        for i in range(0, len(data.stocks), batch_size):
            batch = data.stocks[i : i + batch_size]
            try:
                async with db.begin_nested():
                    for stock_data in batch:
                        landing = float(stock_data.LandingPrice or 0)
                        margin  = float(stock_data.MarginPrice or 0)
                        offer   = float(stock_data.OfferPrice or 0)
                        if stock_data.SellingPrice is not None:
                            selling = float(stock_data.SellingPrice)
                        elif margin or offer:
                            selling = landing + margin - offer
                        else:
                            selling = 0
                        protein = ProteinStock(
                            gymId=current_gym.id,
                            Brand=stock_data.Brand, ProductName=stock_data.ProductName,
                            Flavour=stock_data.Flavour, Weight=str(stock_data.Weight or ""),
                            Quantity=int(stock_data.Quantity or 0), MRPPrice=float(stock_data.MRPPrice or 0),
                            LandingPrice=landing, Remark=stock_data.Remark,
                            MarginPrice=margin, OfferPrice=offer, SellingPrice=selling,
                            ExpiryDate=parse_date(stock_data.ExpiryDate),
                            StockThreshold=int(stock_data.StockThreshold or 5),
                        )
                        recalculate_computed_fields(protein)
                        db.add(protein)
                    await db.flush()
                created_count += len(batch)
            except Exception as e:
                logger.error("Bulk protein batch %d failed: %s", i // batch_size, type(e).__name__)
                failed_count += len(batch)
                continue
        # WA-audit: audit the inline path — previously no audit was logged for ≤100 rows
        log_audit(db, current_gym.id, "ProteinStock", "bulk", "BULK_CREATE",
                  {"created": created_count, "failed": failed_count, "total": len(data.stocks)},
                  current_gym.username)
        await db.commit()
        return {"message": f"Created {created_count} proteins, {failed_count} failed", "count": created_count, "failed": failed_count}

    # Large imports (>100 rows) — offload to background
    job_id = await create_job(db, current_gym.id, "bulk_create_proteins", total=len(data.stocks))
    gym_id = current_gym.id
    stocks_data = data.stocks  # capture before request scope ends

    async def _bg_bulk_create_proteins():
        created_count = 0
        failed_count = 0
        batch_size = 100
        try:
            async with AsyncSessionLocal() as bg_db:
                from sqlalchemy import text
                await bg_db.execute(text("SET app.current_gym_id = :gym_id"), {"gym_id": gym_id})

                for i in range(0, len(stocks_data), batch_size):
                    batch = stocks_data[i : i + batch_size]
                    try:
                        async with bg_db.begin_nested():
                            for stock_data in batch:
                                landing = float(stock_data.LandingPrice or 0)
                                margin  = float(stock_data.MarginPrice or 0)
                                offer   = float(stock_data.OfferPrice or 0)
                                if stock_data.SellingPrice is not None:
                                    selling = float(stock_data.SellingPrice)
                                elif margin or offer:
                                    selling = landing + margin - offer
                                else:
                                    selling = 0
                                protein = ProteinStock(
                                    gymId=gym_id,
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
                        created_count += len(batch)
                    except Exception as e:
                        logger.error("BG bulk protein batch %d failed: %s", i // batch_size, type(e).__name__)
                        failed_count += len(batch)
                        continue
                    await update_job(bg_db, job_id, created_count + failed_count)
                await bg_db.commit()
            async with AsyncSessionLocal() as fin_db:
                await complete_job(fin_db, job_id, {"count": created_count, "failed": failed_count})
        except Exception as exc:
            logger.exception("BG bulk_create_proteins job %s crashed", job_id)
            async with AsyncSessionLocal() as err_db:
                await fail_job(err_db, job_id, str(exc))

    asyncio.create_task(_bg_bulk_create_proteins())
    return {"jobId": job_id, "message": f"Import of {len(data.stocks)} proteins started in background. Poll GET /api/jobs/{job_id} for status."}


@router.post("/bulk-delete")
async def bulk_delete_proteins(
    data: BulkDeleteRequest,   # SW-06: typed, max 500 ids enforced by Pydantic
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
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


async def _apply_protein_update(protein: ProteinStock, update_dict: dict, current_gym: Gym, db: AsyncSession):
    # Capture old prices before mutation for audit diff
    old_prices = {k: getattr(protein, k, None) for k in ['SellingPrice', 'LandingPrice', 'MarginPrice', 'OfferPrice', 'MRPPrice']}
    
    # Parse ExpiryDate string → native Date
    if 'ExpiryDate' in update_dict and isinstance(update_dict['ExpiryDate'], str):
        update_dict['ExpiryDate'] = parse_date(update_dict['ExpiryDate'])
    
    for key, value in update_dict.items():
        if hasattr(protein, key):
            setattr(protein, key, value)
    
    # Only recalculate selling price if margin/offer pricing fields changed
    # AND the user did NOT explicitly set SellingPrice in this request
    if any(k in update_dict for k in ['LandingPrice', 'MarginPrice', 'OfferPrice']) and 'SellingPrice' not in update_dict:
        protein.SellingPrice = calculate_selling_price(
            protein.LandingPrice,
            protein.MarginPrice,
            protein.OfferPrice
        )
    
    # Recalculate computed fields only if relevant fields changed
    if any(k in update_dict for k in ['Quantity', 'LandingPrice', 'SellingPrice', 'MarginPrice', 'OfferPrice']):
        recalculate_computed_fields(protein)
    
    # Audit log for price changes (powers price history endpoint)
    price_fields = ['SellingPrice', 'LandingPrice', 'MarginPrice', 'OfferPrice', 'MRPPrice']
    price_diff = {}
    for k in price_fields:
        if k in update_dict and getattr(protein, k, None) != old_prices.get(k):
            price_diff[k] = {"from": old_prices.get(k), "to": getattr(protein, k, None)}
    if price_diff:
        log_audit(db, current_gym.id, "ProteinStock", protein.id, "UPDATE",
                  price_diff, current_gym.username)

@router.put("/{protein_id}", response_model=ProteinResponse)
async def update_protein(
    protein_id: str,
    data: ProteinUpdate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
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
        
    await _apply_protein_update(protein, update_data, current_gym, db)
    await db.commit()
    await db.refresh(protein)
    return map_protein_response(protein)


# TODO-EOL: Remove after Q3 2026. All known callers use PUT /proteins/{id}.
@router.patch("/update")
async def update_protein_body(
    data: ProteinInlineUpdate,
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """DEPRECATED — use PUT /proteins/{id} instead.
    Legacy body-ID variant kept for backward compat until Q3 2026.
    SEC-CRIT-01: Now uses ProteinInlineUpdate typed schema — no raw dict.
    """
    logger.warning("DEPRECATED: PATCH /proteins/update called from %s — migrate to PUT /proteins/{id}", request.client.host if request.client else "unknown")
    protein_id = data.id
    if not protein_id:
        raise HTTPException(status_code=400, detail="Protein ID required")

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
        updatable_data = data.model_dump(exclude_unset=True, exclude={"id"})
    except AttributeError:
        updatable_data = data.dict(exclude_unset=True, exclude={"id"})

    await _apply_protein_update(protein, updatable_data, current_gym, db)
    await db.commit()
    await db.refresh(protein)
    return map_protein_response(protein)


@router.delete("/{protein_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_protein(
    protein_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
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
    log_audit(db, current_gym.id, "ProteinStock", protein_id, "DELETE", None, current_gym.username)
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
    db: AsyncSession = Depends(get_async_db)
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
    db: AsyncSession = Depends(get_async_db)
):
    """Get signed URL for a protein product image, then redirect to it."""
    stmt = select(ProteinStock).where(
        ProteinStock.id == protein_id,
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False
    )
    res = await db.execute(stmt)
    protein = res.scalars().first()
    
    if not protein or not getattr(protein, 'imageUrl', None):
        raise HTTPException(status_code=404, detail="Image not found")
    
    signed_url = get_signed_url(protein.imageUrl)
    return RedirectResponse(url=signed_url)


@router.delete("/{protein_id}/image", status_code=status.HTTP_204_NO_CONTENT)
async def delete_protein_image(
    protein_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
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
    _rbac=Depends(require_owner_or_manager)
):
    adjustment = data.adjustment
    reason = data.reason
    """Adjust protein stock quantity by creating an adjustment lot."""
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
    
    # Create an adjustment lot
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
    await _resync_protein_quantity(db, protein.id)

    log_audit(db, current_gym.id, "ProteinStock", protein_id, "ADJUST_STOCK",
              {"adjustment": adjustment, "new_qty": new_qty, "reason": reason},
              current_gym.username)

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
    db: AsyncSession = Depends(get_async_db)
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
    _rbac=Depends(require_owner_or_manager)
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
    await _resync_protein_quantity(db, protein_id)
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
    _rbac=Depends(require_owner_or_manager)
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
        await _resync_protein_quantity(db, lot.proteinId)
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
    _rbac=Depends(require_owner_or_manager)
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
    await db.execute(delete(ProteinLot).where(ProteinLot.id == lot.id))
    await _resync_protein_quantity(db, protein_id)
    await db.commit()

    return None
