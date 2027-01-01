"""
routers/dashboard.py — Dashboard Stats & Alerts
================================================
Endpoints:
  - GET  /api/dashboard/stats             → one-shot stats (polled every 60s by frontend)
  - GET  /api/dashboard/alerts            → member expiry + low stock + overdue balance
  - GET  /api/dashboard/stock-alerts      → detailed lot-level stock alerts
  - GET  /api/dashboard/recent-activity   → latest invoices + members
  - POST /api/dashboard/reconcile-payments → on-demand paidAmount drift correction (ARCH-03)

Architecture note:
  SSE (/stream) and GymDailySummary DB-cache were removed.
  Reason: the frontend polls /stats once on mount and every 60s via setInterval.
  Aggregate stats change infrequently — a 60s poll is simpler, more reliable,
  and removes two sources of production failure (missing table + zombie connections).
  When p99 dashboard latency exceeds ~200ms under real load, introduce an application-layer
  cache (LRUTTLCache keyed on gym_id, TTL=60s) — no Redis required for the first scaling tier.
"""

import logging
from datetime import datetime, timedelta, date
from decimal import Decimal

from fastapi import APIRouter, Depends, status, Request
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import func, text

from core.database import get_async_db
from core.dependencies import get_current_gym, require_owner_or_manager, get_branch_filter
from core.cache import get_async_gym_settings, LRUTTLCache
from core.gym_settings_defaults import effective_setting
from models import (
    Gym, Member, Invoice, ProteinStock, ProteinLot, Expense
)
from core.rate_limit import rate_limit
from core.queries import low_stock_predicate, invoice_overdue_filters
from services.invoice_service import _to_decimal, _quantize_money

logger = logging.getLogger(__name__)
router = APIRouter()


# ─── Alert helpers (inlined from core/dashboard_utils.py) ────────────────────
# Files audit: dashboard_utils had 4 helpers used only here — no separate module needed.

_SEVERITY_HIGH   = "high"
_SEVERITY_MEDIUM = "medium"
_EXPIRY_HIGH_DAYS = 3

def _expiry_severity_and_message(days_diff: int) -> tuple:
    if days_diff < 0:
        return _SEVERITY_HIGH, f"Expired {abs(days_diff)} days ago"
    elif days_diff == 0:
        return _SEVERITY_HIGH, "Expires today"
    sev = _SEVERITY_HIGH if days_diff <= _EXPIRY_HIGH_DAYS else _SEVERITY_MEDIUM
    return sev, f"Expires in {days_diff} days"

def make_expiry_alert(member_id: str, member_name: str, days_diff: int) -> dict:
    sev, msg = _expiry_severity_and_message(days_diff)
    return {"type": "expiry", "severity": sev, "title": f"{member_name}: {msg}",
            "entityId": str(member_id), "entityType": "member_expiry"}

def make_low_stock_alert(protein_id: str, product_name, brand, quantity: int) -> dict:
    name = product_name or brand or "Unknown"
    return {"type": "low_stock", "severity": _SEVERITY_MEDIUM,
            "title": f"{name} is low ({quantity} remaining)",
            "entityId": str(protein_id), "entityType": "protein"}

def make_overdue_balance_alert(invoice_id: str, customer_name, balance: float) -> dict:
    name = customer_name or "Customer"
    return {"type": "overdue_balance", "severity": _SEVERITY_HIGH,
            "title": f"Overdue ₹{balance:.0f} ({name})",
            "entityId": str(invoice_id), "entityType": "pending_balance"}

def sort_alerts(alerts: list) -> list:
    alerts.sort(key=lambda x: 0 if x.get("severity") == _SEVERITY_HIGH else 1)
    return alerts


# ─── Job status endpoint (inlined from routers/jobs.py) ──────────────────────
# Files audit: single endpoint doesn't warrant its own router file.

from core.background import get_job, job_to_dict

jobs_router = APIRouter()

@jobs_router.get("/{job_id}")
async def get_job_status(job_id: str, current_gym: Gym = Depends(get_current_gym), db: AsyncSession = Depends(get_async_db)):
    """SW-06: Poll background job status. Scoped to calling gym — no cross-tenant leakage."""
    job = await get_job(db, job_id, current_gym.id)
    if not job:
        from fastapi import HTTPException
        raise HTTPException(status_code=404, detail="Job not found or expired")
    return job_to_dict(job)


# ─── Stats computation ────────────────────────────────────────────────────────

async def _compute_stats(gym_id: str, db: AsyncSession, branch_filter: list | None = None) -> dict:
    """
    Compute dashboard stats in a single DB round-trip using 4 CTEs.

    PB-06: One CTE per domain (members, invoices, expenses, protein).
    PostgreSQL executes these as a single query plan — no N+1, no cache needed.
    At current scale (~1 gym, <5K members) this runs in 20–80ms.

    When scale demands caching: add Redis with a 60s TTL keyed on gym_id.
    Do NOT add a DB table as a cache — it doubles the write load with no benefit.

    branch_filter: if set (STAFF), member counts are scoped to those branches.
    Financial/expense/protein CTEs remain gym-wide (no branch-level split needed).
    """
    from sqlalchemy import or_
    now         = datetime.now()
    today       = now.date()

    # SCH-06: invoiceDate is now Date — compare with date objects directly
    today_start = today
    week_start  = today - timedelta(days=today.weekday())
    month_start = today.replace(day=1)
    week_end    = today + timedelta(days=7)

    # MED-S-14: pre-load threshold from in-process cache (TTL hit) to avoid a
    # per-row correlated subquery inside the protein_cte.
    _gs = await get_async_gym_settings(gym_id, db)
    _low_stock_threshold = effective_setting(_gs, "lowStockThreshold")

    # ── 1. Member stats CTE ───────────────────────────────────────────────────
    _member_base = select(
        func.count(Member.id).filter(Member.status_computed == "Active").label("active_members"),
        func.count(Member.id).filter(Member.NextDuedate == today).label("expiring_today"),
        func.count(Member.id).filter(
            (Member.NextDuedate >= today) &
            (Member.NextDuedate <= week_end) &
            (Member.status_computed == "Active")
        ).label("expiring_this_week")
    ).where(Member.gymId == gym_id, Member.isDeleted == False)
    # SEC-02: scope member counts to STAFF's assigned branches
    if branch_filter is not None:
        _member_base = _member_base.where(
            or_(Member.branchId.in_(branch_filter), Member.branchId.is_(None))
        )
    member_cte = _member_base.cte("member_stats")

    # ── 2. Invoice stats CTE ──────────────────────────────────────────────────
    invoice_cte = (
        select(
            func.coalesce(func.sum(Invoice.total).filter(Invoice.invoiceDate >= today_start), 0).label("today_collection"),
            func.coalesce(func.sum(Invoice.total).filter(Invoice.invoiceDate >= week_start), 0).label("week_collection"),
            func.coalesce(func.sum(Invoice.total).filter(Invoice.invoiceDate >= month_start), 0).label("month_collection"),
            func.coalesce(
                func.sum(Invoice.total - func.coalesce(Invoice.paidAmount, 0))
                .filter(Invoice.status.in_(["PENDING", "PARTIAL"])),
                0
            ).label("pending_balance")
        )
        .where(Invoice.gymId == gym_id, Invoice.isDeleted == False)
        .cte("invoice_stats")
    )

    # ── 3. Expense stats CTE ──────────────────────────────────────────────────
    expense_cte = (
        select(
            func.coalesce(func.sum(Expense.amount).filter(Expense.date == today), 0).label("today_expenses"),
            func.coalesce(func.sum(Expense.amount).filter(Expense.date >= month_start), 0).label("month_expenses")
        )
        .where(Expense.gymId == gym_id, Expense.isDeleted == False)
        .cte("expense_stats")
    )

    # ── 4. Protein low stock CTE ──────────────────────────────────────────────
    protein_cte = (
        select(
            func.count(ProteinStock.id).label("low_stock_count")
        )
        .where(
            ProteinStock.gymId == gym_id,
            ProteinStock.isDeleted == False,
            low_stock_predicate(_low_stock_threshold)
        )
        .cte("protein_stats")
    )

    # ── Single DB round-trip ──────────────────────────────────────────────────
    stats_row = (
        await db.execute(
            select(
                member_cte.c.active_members,
                member_cte.c.expiring_today,
                member_cte.c.expiring_this_week,
                invoice_cte.c.today_collection,
                invoice_cte.c.week_collection,
                invoice_cte.c.month_collection,
                invoice_cte.c.pending_balance,
                expense_cte.c.today_expenses,
                expense_cte.c.month_expenses,
                protein_cte.c.low_stock_count
            ).select_from(member_cte)
             .join(invoice_cte, text("1=1"))
             .join(expense_cte, text("1=1"))
             .join(protein_cte, text("1=1"))
        )
    ).first()

    active_members     = int(getattr(stats_row, "active_members", 0)     or 0)
    expiring_today     = int(getattr(stats_row, "expiring_today", 0)     or 0)
    expiring_this_week = int(getattr(stats_row, "expiring_this_week", 0) or 0)
    today_collection   = _to_decimal(getattr(stats_row, "today_collection", 0))
    week_collection    = _to_decimal(getattr(stats_row, "week_collection", 0))
    month_collection   = _to_decimal(getattr(stats_row, "month_collection", 0))
    pending_balance    = _to_decimal(getattr(stats_row, "pending_balance", 0))
    today_expenses     = _to_decimal(getattr(stats_row, "today_expenses", 0))
    month_expenses     = _to_decimal(getattr(stats_row, "month_expenses", 0))
    low_stock_count    = int(getattr(stats_row, "low_stock_count", 0)    or 0)

    return {
        "activeMembers":    active_members,
        "expiringToday":    expiring_today,
        "expiringThisWeek": expiring_this_week,
        "todayCollection":  float(_quantize_money(today_collection)),
        "weekCollection":   float(_quantize_money(week_collection)),
        "monthCollection":  float(_quantize_money(month_collection)),
        "pendingBalance":   float(_quantize_money(pending_balance)),
        "todayExpenses":    float(_quantize_money(today_expenses)),
        "monthExpenses":    float(_quantize_money(month_expenses)),
        "netProfit":        float(_quantize_money(month_collection - month_expenses)),
        "lowStockItems":    low_stock_count,
        "lastUpdated":      datetime.now().isoformat(),
    }


# ─── Dashboard Stats Cache (AUDIT-FIX P1-3) ──────────────────────────────────
# In-process cache with 60s TTL per gym. At 200 gyms × 1 poll/60s = 3.3 qps
# of expensive 4-CTE queries. Caching reduces this to ~0.01 qps per worker.

_dashboard_cache = LRUTTLCache(maxsize=500, ttl=60)  # keyed on gym_id, 1-minute TTL with LRU eviction
_alerts_cache = LRUTTLCache(maxsize=500, ttl=60)     # keyed on gym_id, 1-minute TTL with LRU eviction

def _invalidate_dashboard_cache(gym_id: str) -> None:
    """Drop cached stats for a gym after a member/invoice/expense mutation."""
    # The keys are "<gym>:<branches>", so remove all keys of this gym.
    _dashboard_cache.pop_by_prefix(f"{gym_id}:")
    _alerts_cache.pop_by_prefix(f"{gym_id}:")
    _alerts_cache.pop(f"stock:{gym_id}", None)

# SW-02: register local invalidator so cache.py's pg_notify listener can call it
# MED-32: Removed register_dashboard_invalidator call. cache.py now late-imports _invalidate_dashboard_cache.


async def invalidate_dashboard_stats(gym_id, db=None) -> None:
    """Invalidate dashboard + analytics caches locally and broadcast once.

    Issue-19: Previously sent two separate pg_notify round-trips
    (dashboard_stats_changed + analytics_stats_changed).  Now both local
    caches are cleared here and a single notify is sent.  The listener's
    notify_dashboard_callback also triggers the analytics invalidator so
    all workers remain consistent.
    """
    _invalidate_dashboard_cache(gym_id)
    # Invalidate analytics locally WITHOUT sending an extra notify.
    from routers.analytics import _invalidate_analytics_cache_local
    _invalidate_analytics_cache_local(str(gym_id))
    # One notify covers both dashboard and analytics (HIGH-W-01: unified 'gym_changed' channel).
    from sqlalchemy import text as _text
    from core.database import async_engine
    _notify_sql = _text("SELECT pg_notify('gym_changed', :payload)")
    try:
        if db is not None:
            await db.execute(_notify_sql, {"payload": f"dashboard:{gym_id}"})
        else:
            async with async_engine.connect() as _conn:
                await _conn.execute(_notify_sql, {"payload": f"dashboard:{gym_id}"})
                await _conn.commit()
    except Exception as exc:
        logger.error("Failed to broadcast dashboard cache invalidation for gym %s: %s", gym_id, exc)


# ─── One-shot stats (polled every 60s by frontend) ────────────────────────────

@router.get("/stats")
@rate_limit("60/minute")
async def get_dashboard_stats(
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    branch_filter: list | None = Depends(get_branch_filter),
):
    """
    Dashboard stats endpoint. Called on page mount and every 60s via setInterval.
    AUDIT-FIX (P1-3): Cached per gym with 60s TTL — reduces DB load by ~95%.
    NOTE (Issue #5): OWNER/MANAGER see gym-wide financial aggregates.
    STAFF see branch-scoped member counts (their assigned branches only).
    Cache key includes branch scope so STAFF get their own filtered view.
    """
    gym_id = current_gym.id

    # SEC-02: STAFF with no branch assignment → 403
    if branch_filter is not None and len(branch_filter) == 0:
        from fastapi import HTTPException
        raise HTTPException(status_code=403, detail="No branch access assigned. Contact your manager.")

    branch_key = ",".join(sorted(str(b) for b in branch_filter)) if branch_filter is not None else "all"
    cache_key = f"{gym_id}:{branch_key}"

    cached = _dashboard_cache.get(cache_key)
    if cached is not None:
        return cached

    stats = await _compute_stats(gym_id, db, branch_filter=branch_filter)
    _dashboard_cache.set(cache_key, stats)
    return stats


# ─── Alerts ──────────────────────────────────────────────────────────────────

@router.get("/alerts")
async def get_dashboard_alerts(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    branch_filter: list | None = Depends(get_branch_filter),
):
    """Member expiry + low stock + overdue balance alerts.

    Issue #5 FIX: Cache key now includes branch_filter so MANAGER at branch A
    cannot receive cached alerts that include branch B member names.
    Member expiry alerts are filtered by branch for MANAGER-level callers.
    """
    # SEC-02: STAFF with no branch assignment → 403
    if branch_filter is not None and len(branch_filter) == 0:
        from fastapi import HTTPException
        raise HTTPException(status_code=403, detail="No branch access assigned. Contact your manager.")

    gym_id = str(current_gym.id)
    # Issue #5: include branch scope in cache key to prevent cross-branch leakage
    branch_key = ",".join(sorted(str(b) for b in branch_filter)) if branch_filter is not None else "all"
    alerts_cache_key = f"{gym_id}:{branch_key}"
    cached = _alerts_cache.get(alerts_cache_key)
    if cached is not None:
        return cached

    today    = datetime.now().date()
    alerts   = []
    settings = await get_async_gym_settings(current_gym.id, db)

    default_stock_threshold = effective_setting(settings, "lowStockThreshold")
    expiry_range  = effective_setting(settings, "expiryRange")
    grace_period  = effective_setting(settings, "postExpiryGraceDays")

    # 1. Member expiry alerts — filtered by branch for MANAGER callers
    grace_cutoff = today - timedelta(days=grace_period)
    alert_end    = today + timedelta(days=expiry_range)

    from sqlalchemy import or_
    stmt_members = select(Member).where(
        Member.gymId == current_gym.id,
        Member.NextDuedate.isnot(None),
        Member.NextDuedate >= grace_cutoff,
        Member.NextDuedate <= alert_end,
        Member.isDeleted == False,
    )
    # Issue #5 FIX: MANAGER sees only their branches' members (branch_filter is a list of branch IDs).
    # OWNER gets branch_filter=None (unrestricted).
    if branch_filter is not None:
        stmt_members = stmt_members.where(
            or_(Member.branchId.in_(branch_filter), Member.branchId.is_(None))
        )
    stmt_members = stmt_members.order_by(Member.NextDuedate).limit(50)
    res_members = await db.execute(stmt_members)
    members = res_members.scalars().all()

    for m in members:
        if not m.NextDuedate:
            continue
        try:
            days_diff = (m.NextDuedate - today).days
            alerts.append(make_expiry_alert(m.id, m.Name or "Member", days_diff))
        except Exception:
            continue

    # 2. Low stock — SQL aggregate, no Python loop (ARCH-02)
    # Low stock is not branch-scoped (protein inventory is gym-wide)
    stmt_low_stock = select(
        ProteinStock.id,
        ProteinStock.ProductName,
        ProteinStock.Brand,
        ProteinStock.Quantity,
        ProteinStock.StockThreshold,
    ).where(
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False,
        low_stock_predicate(default_stock_threshold),
    )
    res_low_stock = await db.execute(stmt_low_stock)
    low_stock_proteins = res_low_stock.all()

    for p in low_stock_proteins:
        qty = p.Quantity or 0
        alerts.append(make_low_stock_alert(p.id, p.ProductName, p.Brand, qty))

    # 3. Overdue pending balances — Issue-12: push LIMIT into SQL, not Python slice
    stmt_pending = select(Invoice).where(
        Invoice.gymId == current_gym.id,
        *invoice_overdue_filters(today),
    ).order_by(Invoice.dueDate).limit(20)
    res_pending = await db.execute(stmt_pending)
    pending = res_pending.scalars().all()

    for pb in pending:
        balance = float(_quantize_money(max(_to_decimal(pb.total) - _to_decimal(pb.paidAmount), Decimal("0.00"))))
        alerts.append(make_overdue_balance_alert(pb.id, pb.customerName, balance))

    sort_alerts(alerts)
    response_payload = {"count": len(alerts), "alerts": alerts[:20]}
    _alerts_cache.set(alerts_cache_key, response_payload)
    return response_payload


# ─── Recent activity ──────────────────────────────────────────────────────────

@router.get("/recent-activity")
async def get_recent_activity(
    limit: int = 10,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    branch_filter: list | None = Depends(get_branch_filter),
):
    from sqlalchemy import or_

    # SEC-02: STAFF with no branch assignment → 403
    if branch_filter is not None and len(branch_filter) == 0:
        from fastapi import HTTPException
        raise HTTPException(status_code=403, detail="No branch access assigned. Contact your manager.")

    activities = []

    stmt_inv = select(Invoice).where(
        Invoice.gymId == current_gym.id,
        Invoice.isDeleted == False,
    ).order_by(Invoice.createdAt.desc()).limit(limit)
    res_inv = await db.execute(stmt_inv)
    recent_invoices = res_inv.scalars().all()

    for inv in recent_invoices:
        activities.append({
            "type": "invoice",
            "title": f"Invoice for {inv.customerName[0]}***" if inv.customerName else "Invoice",
            "amount": float(inv.total or 0),
            "timestamp": inv.createdAt.isoformat() if inv.createdAt else None,
            "entityId": str(inv.id),
        })

    stmt_mem = select(Member).where(
        Member.gymId == current_gym.id,
        Member.isDeleted == False,
    )
    # SEC-02: STAFF see only their branch members in recent activity
    if branch_filter is not None:
        stmt_mem = stmt_mem.where(
            or_(Member.branchId.in_(branch_filter), Member.branchId.is_(None))
        )
    stmt_mem = stmt_mem.order_by(Member.createdAt.desc()).limit(limit)
    res_mem = await db.execute(stmt_mem)
    recent_members = res_mem.scalars().all()

    for m in recent_members:
        activities.append({
            "type": "member",
            "title": f"New member: {m.Name[0]}***" if m.Name else "New member",
            # SEC-HIGH: LastPaymentAmount dropped — recent-activity is visible to MANAGER
            # and the denormalized field may expose raw payment data inconsistently.
            # Invoice totals are the authoritative source; use those for amounts.
            "timestamp": m.createdAt.isoformat() if m.createdAt else None,
            "entityId": str(m.id),
        })

    activities.sort(key=lambda x: x.get("timestamp") or "", reverse=True)
    return activities[:limit]


# ─── Stock alerts ─────────────────────────────────────────────────────────────

@router.get("/stock-alerts")
async def get_dashboard_stock_alerts(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
):
    """
    SCH-NEW-04: Uses two SQL aggregate queries for low-stock and expiring lots.
    """
    gym_id = str(current_gym.id)
    cached = _alerts_cache.get(f"stock:{gym_id}")
    if cached is not None:
        return cached


    settings = await get_async_gym_settings(current_gym.id, db)
    default_threshold   = effective_setting(settings, "lowStockThreshold")
    expiry_warning_days = effective_setting(settings, "expiryWarningDays")

    today      = datetime.now().date()
    expiry_end = today + timedelta(days=expiry_warning_days)

    stmt_low_stock = select(
        ProteinLot.id.label("lotId"),
        ProteinLot.lotNumber,
        ProteinLot.quantity,
        ProteinLot.sellingPrice,
        ProteinStock.id.label("proteinId"),
        ProteinStock.ProductName,
        ProteinStock.Brand,
        ProteinStock.Flavour,
        ProteinStock.StockThreshold,
        ProteinStock.SellingPrice.label("proteinSellingPrice"),
    ).join(
        ProteinStock, ProteinLot.proteinId == ProteinStock.id
    ).where(
        ProteinLot.gymId == current_gym.id,
        ProteinStock.isDeleted == False,
        ProteinLot.quantity < func.coalesce(ProteinStock.StockThreshold, default_threshold),
    ).order_by(ProteinLot.quantity).limit(50)
    res_low_stock = await db.execute(stmt_low_stock)
    low_stock_rows = res_low_stock.all()

    low_stock_lots = []
    seen_protein_ids = set()
    for row in low_stock_rows:
        seen_protein_ids.add(str(row.proteinId))
        flavor    = f" - {row.Flavour}" if row.Flavour else ""
        full_name = f"{row.ProductName or row.Brand or 'Unknown'}{flavor}"
        threshold = row.StockThreshold or default_threshold
        low_stock_lots.append({
            "lotId": str(row.lotId), "lotNumber": row.lotNumber,
            "productName": full_name,
            "quantity": row.quantity, "threshold": threshold,
            "sellingPrice": row.sellingPrice or row.proteinSellingPrice or 0,
        })

    # Also include ProteinStock rows below threshold that have no matching ProteinLot alert
    stmt_stock_low = select(ProteinStock).where(
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False,
        ProteinStock.Quantity < func.coalesce(ProteinStock.StockThreshold, default_threshold),
    ).order_by(ProteinStock.Quantity).limit(50)
    res_stock_low = await db.execute(stmt_stock_low)
    for p in res_stock_low.scalars().all():
        if str(p.id) in seen_protein_ids:
            continue
        flavor = f" - {p.Flavour}" if p.Flavour else ""
        full_name = f"{p.ProductName or p.Brand or 'Unknown'}{flavor}"
        threshold = p.StockThreshold if p.StockThreshold is not None else default_threshold
        low_stock_lots.append({
            "lotId": str(p.id), "lotNumber": getattr(p, "LotNumber", None) or "Main",
            "productName": full_name,
            "quantity": p.Quantity, "threshold": threshold,
            "sellingPrice": p.SellingPrice or 0,
        })

    stmt_expiring = select(
        ProteinLot.id.label("lotId"),
        ProteinLot.lotNumber,
        ProteinLot.quantity,
        ProteinLot.expiryDate,
        ProteinStock.id.label("proteinId"),
        ProteinStock.ProductName,
        ProteinStock.Brand,
        ProteinStock.Flavour,
    ).join(
        ProteinStock, ProteinLot.proteinId == ProteinStock.id
    ).where(
        ProteinLot.gymId == current_gym.id,
        ProteinStock.isDeleted == False,
        ProteinLot.expiryDate.isnot(None),
        ProteinLot.expiryDate <= expiry_end,
    ).order_by(ProteinLot.expiryDate).limit(50)
    res_expiring = await db.execute(stmt_expiring)
    expiring_rows = res_expiring.all()

    expiring_lots = []
    seen_expiring_protein_ids = set()
    for row in expiring_rows:
        try:
            seen_expiring_protein_ids.add(str(row.proteinId))
            days_to_expiry = (row.expiryDate - today).days
            flavor    = f" - {row.Flavour}" if row.Flavour else ""
            full_name = f"{row.ProductName or row.Brand or 'Unknown'}{flavor}"
            expiring_lots.append({
                "lotId": str(row.lotId), "lotNumber": row.lotNumber,
                "productName": full_name,
                "expiryDate": row.expiryDate.strftime("%d/%m/%Y"),
                "daysToExpiry": days_to_expiry,
                "quantity": row.quantity,
            })
        except (TypeError, AttributeError):
            pass

    # Also include ProteinStock rows expiring soon that have no matching ProteinLot alert
    stmt_stock_expiring = select(ProteinStock).where(
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False,
        ProteinStock.ExpiryDate.isnot(None),
        ProteinStock.ExpiryDate <= expiry_end,
    ).order_by(ProteinStock.ExpiryDate).limit(50)
    res_stock_expiring = await db.execute(stmt_stock_expiring)
    for p in res_stock_expiring.scalars().all():
        if str(p.id) in seen_expiring_protein_ids:
            continue
        try:
            days_to_expiry = (p.ExpiryDate - today).days
            flavor = f" - {p.Flavour}" if p.Flavour else ""
            full_name = f"{p.ProductName or p.Brand or 'Unknown'}{flavor}"
            expiring_lots.append({
                "lotId": str(p.id), "lotNumber": getattr(p, "LotNumber", None) or "Main",
                "productName": full_name,
                "expiryDate": p.ExpiryDate.strftime("%d/%m/%Y"),
                "daysToExpiry": days_to_expiry,
                "quantity": p.Quantity,
            })
        except (TypeError, AttributeError):
            pass

    response_payload = {
        "lowStock": low_stock_lots,
        "expiring": expiring_lots
    }
    _alerts_cache.set(f"stock:{gym_id}", response_payload)
    return response_payload


# ─── Payment reconciliation (ARCH-03, on-demand) ─────────────────────────────

@router.post("/reconcile-payments", status_code=status.HTTP_200_OK)
@rate_limit("10/minute")
async def reconcile_payments(
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    _rbac=Depends(require_owner_or_manager),
    db: AsyncSession = Depends(get_async_db),
):
    """
    ARCH-03: Detect and fix Invoice.paidAmount drift vs SUM(PaymentEvent.amount).
    Scoped to the current gym — never touches other gyms' data.
    """
    from sqlalchemy import select, update, func
    from models import Invoice, PaymentEvent

    stmt = (
        select(
            Invoice.id,
            Invoice.paidAmount,
            func.coalesce(func.sum(PaymentEvent.amount), 0).label("actual_paid")
        )
        .outerjoin(PaymentEvent, PaymentEvent.invoiceId == Invoice.id)
        .where(
            Invoice.gymId == current_gym.id,
            Invoice.isDeleted == False,
            Invoice.status.in_(["PENDING", "PARTIAL"])
        )
        .group_by(Invoice.id, Invoice.paidAmount)
        .having(func.abs(func.coalesce(Invoice.paidAmount, 0) - func.coalesce(func.sum(PaymentEvent.amount), 0)) > Decimal("0.01"))
        # MED-21: cap at 1000 per call to prevent a malicious OWNER from triggering
        # a full-table scan across 500K invoices via the 10/min rate-limited endpoint.
        .limit(1000)
    )

    res = await db.execute(stmt)
    rows = res.fetchall()

    corrected = []
    for row in rows:
        inv_id, stored_paid, actual_paid = row
        actual_dec = _quantize_money(_to_decimal(actual_paid))
        stored_dec = _quantize_money(_to_decimal(stored_paid))
        update_stmt = (
            update(Invoice)
            .where(Invoice.id == inv_id, Invoice.gymId == current_gym.id)
            .values(paidAmount=actual_dec)
        )
        await db.execute(update_stmt)
        corrected.append({
            "invoiceId": inv_id,
            "was": float(stored_dec),
            "correctedTo": float(actual_dec),
        })
        logger.warning(
            "Reconciliation: Invoice %s corrected %s -> %s (gym %s)",
            inv_id, stored_paid, actual_paid, current_gym.id,
        )

    await db.commit()
    return {
        "corrected": len(corrected),
        "details":   corrected,
        "hasMore":   len(corrected) == 1000,  # True when limit was hit; run again to continue
        "message":   "All invoices balanced." if not corrected else f"{len(corrected)} invoice(s) corrected.",
    }
