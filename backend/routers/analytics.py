"""
routers/analytics.py — Backend-aggregated Analytics Endpoints
=============================================================
All analytics data is computed in PostgreSQL using GROUP BY / SUM / COUNT
aggregations — NO raw row fetches to the frontend.

Endpoints (all scoped to the current gym via get_current_gym):
  GET /api/analytics/members?date_from=&date_to=   → member-tab stats
  GET /api/analytics/revenue?date_from=&date_to=   → revenue-tab stats
  GET /api/analytics/expenses?date_from=&date_to=  → expenses-tab stats
  GET /api/analytics/pending                        → pending-tab stats
  GET /api/analytics/protein?brand=                → protein-tab stats
  GET /api/analytics/sankey?date_from=&date_to=    → dashboard Sankey
  GET /api/analytics/revenue-growth                → dashboard area chart
  GET /api/analytics/expenses/summary              → Expenses page summary cards

Filter convention:
  date_from / date_to  — YYYY-MM-DD strings, inclusive, defaults to current month
"""

import logging
import time as _time
from datetime import datetime, date, timedelta
from typing import Optional

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import func, case, text, and_

from core.database import get_async_db
from core.dependencies import get_current_gym, require_owner_or_manager
from models import Gym, Member, Invoice, Expense, ProteinStock

logger = logging.getLogger(__name__)
router = APIRouter()

# BN-8: Per-endpoint LRU cache — keyed by "{gym_id}:{endpoint}:{date_from}:{date_to}"
# Shared invalidation with dashboard so mutations clear both caches.
from core.cache import LRUTTLCache
_analytics_cache: LRUTTLCache = LRUTTLCache(maxsize=500, ttl=120)


def invalidate_analytics_cache(gym_id: str) -> None:
    """Drop all cached analytics results for a gym. Called after any mutation."""
    prefix = f"{gym_id}:"
    keys_to_del = [k for k in _analytics_cache.cache.keys() if k.startswith(prefix)]
    for k in keys_to_del:
        _analytics_cache.pop(k, None)


# ─── Date helpers ─────────────────────────────────────────────────────────────

def _month_bounds():
    """Return (first_day_of_month, today) as date objects."""
    today = date.today()
    return today.replace(day=1), today


def _parse_date(value: Optional[str], fallback: date) -> date:
    if not value:
        return fallback
    try:
        return date.fromisoformat(value)
    except ValueError:
        return fallback


def _date_range(date_from: Optional[str], date_to: Optional[str]):
    month_start, today = _month_bounds()
    d_from = _parse_date(date_from, month_start)
    d_to   = _parse_date(date_to,   today)
    return d_from, d_to


# ─── /members ─────────────────────────────────────────────────────────────────

@router.get("/members")
async def analytics_members(
    date_from: Optional[str] = None,
    date_to:   Optional[str] = None,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """
    Member analytics: counts by status, gender, age group, plan type,
    monthly new-member growth (last 6 months), and expiry alerts.
    """
    gym_id = current_gym.id
    d_from, d_to = _date_range(date_from, date_to)

    # BN-8: cache per (gym, date_range) — invalidated on mutations via invalidate_analytics_cache
    _cache_key = f"{gym_id}:members:{d_from}:{d_to}"
    _cached = _analytics_cache.get(_cache_key)
    if _cached:
        return _cached["data"]

    today = date.today()

    # ── 1. Status / gender / age / plan breakdowns ─────────────────────────
    status_counts = await db.execute(
        select(
            Member.status_computed.label("status"),
            func.count(Member.id).label("cnt"),
        )
        .where(Member.gymId == gym_id, Member.isDeleted == False)
        .group_by(Member.status_computed)
    )
    status_rows = status_counts.all()
    status_map = {r.status: r.cnt for r in status_rows}
    total_members = sum(status_map.values())
    active_count  = status_map.get("Active", 0)

    gender_counts = await db.execute(
        select(
            Member.Gender.label("gender"),
            func.count(Member.id).label("cnt"),
        )
        .where(Member.gymId == gym_id, Member.isDeleted == False)
        .group_by(Member.Gender)
    )
    gender_rows = gender_counts.all()

    age_counts = await db.execute(
        select(
            case(
                (and_(Member.Age >= 1,  Member.Age <= 25), "16-25"),
                (and_(Member.Age >= 26, Member.Age <= 35), "26-35"),
                (and_(Member.Age >= 36, Member.Age <= 45), "36-45"),
                else_="46+"
            ).label("age_group"),
            func.count(Member.id).label("cnt"),
        )
        .where(Member.gymId == gym_id, Member.isDeleted == False, Member.Age.isnot(None))
        .group_by(text("age_group"))
    )
    age_rows = age_counts.all()

    plan_counts = await db.execute(
        select(
            Member.PlanType.label("plan"),
            func.count(Member.id).label("cnt"),
        )
        .where(Member.gymId == gym_id, Member.isDeleted == False, Member.PlanType.isnot(None))
        .group_by(Member.PlanType)
    )
    plan_rows = plan_counts.all()

    # ── 2. New members this period & last period ────────────────────────────
    prev_from = d_from - (d_to - d_from + timedelta(days=1))
    prev_to   = d_from - timedelta(days=1)

    new_this = await db.execute(
        select(func.count(Member.id))
        .where(
            Member.gymId == gym_id,
            Member.isDeleted == False,
            func.date(Member.createdAt) >= d_from,
            func.date(Member.createdAt) <= d_to,
        )
    )
    new_this_count = new_this.scalar() or 0

    new_prev = await db.execute(
        select(func.count(Member.id))
        .where(
            Member.gymId == gym_id,
            Member.isDeleted == False,
            func.date(Member.createdAt) >= prev_from,
            func.date(Member.createdAt) <= prev_to,
        )
    )
    new_prev_count = new_prev.scalar() or 0

    # ── 3. Monthly growth (last 6 months) — FAIL-03: Single GROUP BY ─────
    six_months_ago = (today.replace(day=1) - timedelta(days=5 * 28)).replace(day=1)
    monthly_growth_res = await db.execute(
        select(
            func.date_trunc('month', Member.createdAt).label("month"),
            func.count(Member.id).label("cnt"),
        )
        .where(
            Member.gymId == gym_id,
            Member.isDeleted == False,
            func.date(Member.createdAt) >= six_months_ago,
        )
        .group_by(text("month"))
        .order_by(text("month"))
    )
    monthly_map = {r.month.strftime("%b"): r.cnt for r in monthly_growth_res.all()}

    monthly_growth = []
    for i in range(5, -1, -1):
        d = today.replace(day=1) - timedelta(days=i * 28)
        m_start = d.replace(day=1)
        label = m_start.strftime("%b")
        monthly_growth.append({"month": label, "members": monthly_map.get(label, 0)})

    # ── 4. Expiry alerts ────────────────────────────────────────────────────
    exp_7 = await db.execute(
        select(func.count(Member.id))
        .where(
            Member.gymId == gym_id,
            Member.isDeleted == False,
            Member.NextDuedate >= today,
            Member.NextDuedate <= today + timedelta(days=7),
        )
    )
    exp_30 = await db.execute(
        select(func.count(Member.id))
        .where(
            Member.gymId == gym_id,
            Member.isDeleted == False,
            Member.NextDuedate >= today,
            Member.NextDuedate <= today + timedelta(days=30),
        )
    )

    growth_rate = (
        round(((new_this_count - new_prev_count) / new_prev_count) * 100, 1)
        if new_prev_count > 0 else 0
    )
    retention_rate = round((active_count / total_members) * 100, 1) if total_members > 0 else 0

    result = {
        "total": total_members,
        "active": active_count,
        "inactive": status_map.get("Inactive", 0),
        "expired": status_map.get("Expired", 0),
        "newThisMonth": new_this_count,
        "newLastMonth": new_prev_count,
        "growthRate": growth_rate,
        "retentionRate": retention_rate,
        "expiringIn7Days": exp_7.scalar() or 0,
        "expiringIn30Days": exp_30.scalar() or 0,
        "statusData": [{"name": r.status or "Unknown", "value": r.cnt} for r in status_rows],
        "genderData": [{"name": {"M": "Male", "F": "Female"}.get(r.gender, "Other"), "value": r.cnt} for r in gender_rows],
        "ageGroups": [{"name": r.age_group, "value": r.cnt} for r in age_rows],
        "planData": [{"name": r.plan or "Unknown", "value": r.cnt} for r in plan_rows],
        "monthlyGrowth": monthly_growth,
    }
    _analytics_cache.set(_cache_key, {"data": result})
    return result


# ─── /revenue ─────────────────────────────────────────────────────────────────

@router.get("/revenue")
async def analytics_revenue(
    date_from: Optional[str] = None,
    date_to:   Optional[str] = None,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """Revenue analytics: totals, by type, by payment mode, monthly trend."""
    gym_id = current_gym.id
    d_from, d_to = _date_range(date_from, date_to)

    _cache_key = f"{gym_id}:revenue:{d_from}:{d_to}"
    _cached = _analytics_cache.get(_cache_key)
    if _cached:
        return _cached["data"]

    # ── Totals ──────────────────────────────────────────────────────────────
    totals = await db.execute(
        select(
            func.coalesce(func.sum(Invoice.total), 0).label("total"),
            func.count(Invoice.id).label("tx_count"),
        )
        .where(
            Invoice.gymId == gym_id,
            Invoice.isDeleted == False,
            func.date(Invoice.invoiceDate) >= d_from,
            func.date(Invoice.invoiceDate) <= d_to,
        )
    )
    t = totals.first()
    total_revenue  = float(t.total or 0)
    tx_count       = int(t.tx_count or 0)
    avg_tx         = round(total_revenue / tx_count, 2) if tx_count > 0 else 0

    # ── This month vs last month comparison ─────────────────────────────────
    today      = date.today()
    this_start = today.replace(day=1)
    last_start = (this_start - timedelta(days=1)).replace(day=1)
    last_end   = this_start - timedelta(days=1)

    this_month_res = await db.execute(
        select(func.coalesce(func.sum(Invoice.total), 0))
        .where(Invoice.gymId == gym_id, Invoice.isDeleted == False,
               func.date(Invoice.invoiceDate) >= this_start,
               func.date(Invoice.invoiceDate) <= today)
    )
    last_month_res = await db.execute(
        select(func.coalesce(func.sum(Invoice.total), 0))
        .where(Invoice.gymId == gym_id, Invoice.isDeleted == False,
               func.date(Invoice.invoiceDate) >= last_start,
               func.date(Invoice.invoiceDate) <= last_end)
    )
    this_month = float(this_month_res.scalar() or 0)
    last_month = float(last_month_res.scalar() or 0)
    rev_growth = (
        round(((this_month - last_month) / last_month) * 100, 1)
        if last_month > 0 else 0
    )

    # ── By invoice type ──────────────────────────────────────────────────────
    by_type = await db.execute(
        select(
            Invoice.editReason.label("inv_type"),
            func.coalesce(func.sum(Invoice.total), 0).label("amount"),
            func.count(Invoice.id).label("count"),
        )
        .where(Invoice.gymId == gym_id, Invoice.isDeleted == False,
               func.date(Invoice.invoiceDate) >= d_from,
               func.date(Invoice.invoiceDate) <= d_to)
        .group_by(Invoice.editReason)
    )

    # ── By payment mode ──────────────────────────────────────────────────────
    by_mode = await db.execute(
        select(
            Invoice.paymentMode.label("mode"),
            func.coalesce(func.sum(Invoice.total), 0).label("amount"),
            func.count(Invoice.id).label("count"),
        )
        .where(Invoice.gymId == gym_id, Invoice.isDeleted == False,
               func.date(Invoice.invoiceDate) >= d_from,
               func.date(Invoice.invoiceDate) <= d_to)
        .group_by(Invoice.paymentMode)
    )

    # ── Monthly trend (last 6 months) — FAIL-03: Single GROUP BY ──────────
    six_months_ago = (today.replace(day=1) - timedelta(days=5 * 28)).replace(day=1)
    monthly_rev_res = await db.execute(
        select(
            func.date_trunc('month', Invoice.invoiceDate).label("month"),
            func.coalesce(func.sum(Invoice.total), 0).label("revenue"),
        )
        .where(
            Invoice.gymId == gym_id, Invoice.isDeleted == False,
            func.date(Invoice.invoiceDate) >= six_months_ago,
        )
        .group_by(text("month"))
        .order_by(text("month"))
    )
    monthly_rev_map = {r.month.strftime("%b"): float(r.revenue) for r in monthly_rev_res.all()}

    monthly = []
    for i in range(5, -1, -1):
        d = today.replace(day=1) - timedelta(days=i * 28)
        m_start = d.replace(day=1)
        label = m_start.strftime("%b")
        monthly.append({"month": label, "revenue": monthly_rev_map.get(label, 0)})

    result = {
        "total": round(total_revenue, 2),
        "thisMonth": round(this_month, 2),
        "lastMonth": round(last_month, 2),
        "revenueGrowth": rev_growth,
        "avgTransaction": avg_tx,
        "transactionCount": tx_count,
        "revenueByType": [
            {"name": r.inv_type or "Other", "value": round(float(r.amount), 2), "count": r.count}
            for r in by_type.all()
        ],
        "revenueByPayment": [
            {"name": r.mode or "Unknown", "value": round(float(r.amount), 2), "count": r.count}
            for r in by_mode.all()
        ],
        "monthlyRevenue": monthly,
    }
    _analytics_cache.set(_cache_key, {"data": result})
    return result


# ─── /expenses (analytics tab) ────────────────────────────────────────────────

@router.get("/expenses")
async def analytics_expenses(
    date_from: Optional[str] = None,
    date_to:   Optional[str] = None,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """Expenses analytics: totals by category, monthly trend, profit margin."""
    gym_id = current_gym.id
    d_from, d_to = _date_range(date_from, date_to)

    _cache_key = f"{gym_id}:expenses:{d_from}:{d_to}"
    _cached = _analytics_cache.get(_cache_key)
    if _cached:
        return _cached["data"]

    today  = date.today()

    # ── Total expenses in range ──────────────────────────────────────────────
    total_res = await db.execute(
        select(func.coalesce(func.sum(Expense.amount), 0))
        .where(Expense.gymId == gym_id, Expense.isDeleted == False,
               Expense.date >= d_from, Expense.date <= d_to)
    )
    total_exp = float(total_res.scalar() or 0)

    # ── Total revenue in same range (for profit margin) ──────────────────────
    total_rev_res = await db.execute(
        select(func.coalesce(func.sum(Invoice.total), 0))
        .where(Invoice.gymId == gym_id, Invoice.isDeleted == False,
               func.date(Invoice.invoiceDate) >= d_from,
               func.date(Invoice.invoiceDate) <= d_to)
    )
    total_rev = float(total_rev_res.scalar() or 0)

    # ── This month total ────────────────────────────────────────────────────
    this_start = today.replace(day=1)
    this_month_res = await db.execute(
        select(func.coalesce(func.sum(Expense.amount), 0))
        .where(Expense.gymId == gym_id, Expense.isDeleted == False,
               Expense.date >= this_start, Expense.date <= today)
    )
    this_month = float(this_month_res.scalar() or 0)

    # ── By category ─────────────────────────────────────────────────────────
    by_cat = await db.execute(
        select(
            Expense.category.label("cat"),
            func.coalesce(func.sum(Expense.amount), 0).label("amount"),
            func.count(Expense.id).label("count"),
        )
        .where(Expense.gymId == gym_id, Expense.isDeleted == False,
               Expense.date >= d_from, Expense.date <= d_to)
        .group_by(Expense.category)
    )

    # ── Monthly trend — FAIL-03: Single GROUP BY for both expenses + revenue ──
    six_months_ago = (today.replace(day=1) - timedelta(days=5 * 28)).replace(day=1)

    monthly_exp_res = await db.execute(
        select(
            func.date_trunc('month', Expense.date).label("month"),
            func.coalesce(func.sum(Expense.amount), 0).label("expenses"),
        )
        .where(Expense.gymId == gym_id, Expense.isDeleted == False,
               Expense.date >= six_months_ago)
        .group_by(text("month"))
    )
    monthly_exp_map = {r.month.strftime("%b"): float(r.expenses) for r in monthly_exp_res.all()}

    monthly_rev_res = await db.execute(
        select(
            func.date_trunc('month', Invoice.invoiceDate).label("month"),
            func.coalesce(func.sum(Invoice.total), 0).label("revenue"),
        )
        .where(Invoice.gymId == gym_id, Invoice.isDeleted == False,
               func.date(Invoice.invoiceDate) >= six_months_ago)
        .group_by(text("month"))
    )
    monthly_rev_map = {r.month.strftime("%b"): float(r.revenue) for r in monthly_rev_res.all()}

    monthly = []
    for i in range(5, -1, -1):
        d = today.replace(day=1) - timedelta(days=i * 28)
        m_start = d.replace(day=1)
        label = m_start.strftime("%b")
        m_exp = monthly_exp_map.get(label, 0)
        m_rev = monthly_rev_map.get(label, 0)
        monthly.append({
            "month": label,
            "expenses": m_exp,
            "revenue": m_rev,
            "profit": round(m_rev - m_exp, 2),
        })

    profit_margin = round(((total_rev - total_exp) / total_rev) * 100, 1) if total_rev > 0 else 0

    result = {
        "total": round(total_exp, 2),
        "thisMonth": round(this_month, 2),
        "netProfit": round(total_rev - total_exp, 2),
        "profitMargin": profit_margin,
        "categoryData": [
            {"name": r.cat or "Other", "value": round(float(r.amount), 2), "count": r.count}
            for r in by_cat.all()
        ],
        "monthlyExpenses": monthly,
    }
    _analytics_cache.set(_cache_key, {"data": result})
    return result


# ─── /pending ─────────────────────────────────────────────────────────────────

@router.get("/pending")
async def analytics_pending(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """Pending analytics: total outstanding, aging buckets, top defaulters."""
    gym_id = current_gym.id
    today  = date.today()

    # ── Overall totals ───────────────────────────────────────────────────────
    totals = await db.execute(
        select(
            func.coalesce(
                func.sum(Invoice.total - func.coalesce(Invoice.paidAmount, 0)), 0
            ).label("outstanding"),
            func.count(Invoice.id).label("cnt"),
        )
        .where(Invoice.gymId == gym_id, Invoice.isDeleted == False,
               Invoice.status.in_(["PENDING", "PARTIAL"]))
    )
    t = totals.first()
    total_outstanding = round(float(t.outstanding or 0), 2)
    total_count       = int(t.cnt or 0)

    # ── Overdue count ────────────────────────────────────────────────────────
    overdue_res = await db.execute(
        select(func.count(Invoice.id))
        .where(Invoice.gymId == gym_id, Invoice.isDeleted == False,
               Invoice.status.in_(["PENDING", "PARTIAL"]),
               Invoice.dueDate < today)
    )
    overdue_count = int(overdue_res.scalar() or 0)

    # ── Aging buckets: <30, 30-60, 60-90, 90+ days overdue ──────────────────
    aging_buckets = [
        {"label": "Current",   "min": None,  "max": 0},
        {"label": "1-30 days", "min": 1,     "max": 30},
        {"label": "31-60 d",   "min": 31,    "max": 60},
        {"label": "61-90 d",   "min": 61,    "max": 90},
        {"label": "90+ days",  "min": 91,    "max": None},
    ]
    aging_data = []
    for bucket in aging_buckets:
        lo, hi = bucket["min"], bucket["max"]
        cond = [
            Invoice.gymId == gym_id,
            Invoice.isDeleted == False,
            Invoice.status.in_(["PENDING", "PARTIAL"]),
        ]
        if lo is None:
            # Current means not yet overdue
            cond.append(Invoice.dueDate >= today)
        elif hi is None:
            cond.append(Invoice.dueDate <= today - timedelta(days=lo))
        else:
            cond.append(Invoice.dueDate >= today - timedelta(days=hi))
            cond.append(Invoice.dueDate <= today - timedelta(days=lo))

        bucket_res = await db.execute(
            select(
                func.coalesce(
                    func.sum(Invoice.total - func.coalesce(Invoice.paidAmount, 0)), 0
                ).label("amount"),
                func.count(Invoice.id).label("count"),
            )
            .where(*cond)
        )
        row = bucket_res.first()
        aging_data.append({
            "name": bucket["label"],
            "amount": round(float(row.amount or 0), 2),
            "count": int(row.count or 0),
        })

    # ── Top defaulters (top 5 by outstanding balance) ───────────────────────
    defaulters_res = await db.execute(
        select(
            Invoice.customerName.label("name"),
            func.sum(Invoice.total - func.coalesce(Invoice.paidAmount, 0)).label("outstanding"),
            func.count(Invoice.id).label("invoices"),
        )
        .where(Invoice.gymId == gym_id, Invoice.isDeleted == False,
               Invoice.status.in_(["PENDING", "PARTIAL"]))
        .group_by(Invoice.customerName)
        .order_by(func.sum(Invoice.total - func.coalesce(Invoice.paidAmount, 0)).desc())
        .limit(5)
    )

    return {
        "total": total_outstanding,
        "count": total_count,
        "overdueCount": overdue_count,
        "agingData": aging_data,
        "topDefaulters": [
            {
                "name": r.name or "Unknown",
                "outstanding": round(float(r.outstanding or 0), 2),
                "invoices": int(r.invoices or 0),
            }
            for r in defaulters_res.all()
        ],
    }


# ─── /protein ─────────────────────────────────────────────────────────────────

@router.get("/protein")
async def analytics_protein(
    brand: Optional[str] = None,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """Protein analytics: stock overview, low stock, brand breakdown."""
    gym_id = current_gym.id

    stmt = select(
        ProteinStock.Brand.label("brand"),
        func.count(ProteinStock.id).label("products"),
        func.coalesce(func.sum(ProteinStock.Quantity), 0).label("total_qty"),
        func.coalesce(func.sum(ProteinStock.Quantity * ProteinStock.SellingPrice), 0).label("stock_value"),
        func.coalesce(func.avg(
            (ProteinStock.SellingPrice - ProteinStock.LandingPrice)
            / func.nullif(ProteinStock.SellingPrice, 0) * 100
        ), 0).label("avg_margin"),
    ).where(ProteinStock.gymId == gym_id, ProteinStock.isDeleted == False)

    if brand and brand != "all":
        stmt = stmt.where(ProteinStock.Brand == brand)

    stmt = stmt.group_by(ProteinStock.Brand)
    brand_res = await db.execute(stmt)
    brand_rows = brand_res.all()

    # ── Overall totals ───────────────────────────────────────────────────────
    total_res = await db.execute(
        select(
            func.count(ProteinStock.id).label("products"),
            func.coalesce(func.sum(ProteinStock.Quantity * ProteinStock.SellingPrice), 0).label("stock_value"),
            func.coalesce(func.avg(
                (ProteinStock.SellingPrice - ProteinStock.LandingPrice)
                / func.nullif(ProteinStock.SellingPrice, 0) * 100
            ), 0).label("avg_margin"),
        )
        .where(ProteinStock.gymId == gym_id, ProteinStock.isDeleted == False)
    )
    t = total_res.first()

    # ── Low stock ────────────────────────────────────────────────────────────
    low_stock_res = await db.execute(
        select(ProteinStock.id, ProteinStock.ProductName, ProteinStock.Brand,
               ProteinStock.Flavour, ProteinStock.Quantity, ProteinStock.StockThreshold)
        .where(
            ProteinStock.gymId == gym_id,
            ProteinStock.isDeleted == False,
            ProteinStock.Quantity < func.coalesce(ProteinStock.StockThreshold, 5),
        )
    )
    low_stock_rows = low_stock_res.all()

    return {
        "totalProducts": int(t.products or 0),
        "totalStockValue": round(float(t.stock_value or 0), 2),
        "avgMargin": round(float(t.avg_margin or 0), 2),
        "lowStockCount": len(low_stock_rows),
        "lowStockItems": [
            {
                "id": str(r.id),
                "name": f"{r.ProductName or r.Brand or 'Unknown'}{' - ' + r.Flavour if r.Flavour else ''}",
                "quantity": r.Quantity,
                "threshold": r.StockThreshold or 5,
            }
            for r in low_stock_rows
        ],
        "brandData": [
            {
                "name": r.brand or "Unknown",
                "products": r.products,
                "quantity": int(r.total_qty or 0),
                "stockValue": round(float(r.stock_value or 0), 2),
                "margin": round(float(r.avg_margin or 0), 2),
            }
            for r in brand_rows
        ],
    }


# ─── /sankey (dashboard chart) ────────────────────────────────────────────────

@router.get("/sankey")
async def analytics_sankey(
    date_from: Optional[str] = None,
    date_to:   Optional[str] = None,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """
    Pre-compute Sankey chart data for dashboard.
    Returns Google Charts compatible [From, To, Amount] rows.
    """
    gym_id = current_gym.id
    d_from, d_to = _date_range(date_from, date_to)

    # ── Revenue by invoice type ──────────────────────────────────────────────
    income_res = await db.execute(
        select(
            Invoice.editReason.label("inv_type"),
            func.coalesce(func.sum(Invoice.total), 0).label("amount"),
        )
        .where(Invoice.gymId == gym_id, Invoice.isDeleted == False,
               func.date(Invoice.invoiceDate) >= d_from,
               func.date(Invoice.invoiceDate) <= d_to)
        .group_by(Invoice.editReason)
        .having(func.sum(Invoice.total) > 0)
    )
    income_rows = income_res.all()
    total_revenue = sum(float(r.amount) for r in income_rows)

    # ── Expenses by category ─────────────────────────────────────────────────
    expense_res = await db.execute(
        select(
            Expense.category.label("cat"),
            func.coalesce(func.sum(Expense.amount), 0).label("amount"),
        )
        .where(Expense.gymId == gym_id, Expense.isDeleted == False,
               Expense.date >= d_from, Expense.date <= d_to)
        .group_by(Expense.category)
        .having(func.sum(Expense.amount) > 0)
    )
    expense_rows = expense_res.all()
    total_expense = sum(float(r.amount) for r in expense_rows)

    # Build Google Charts Sankey format
    sankey_data = [["From", "To", "Amount"]]
    for r in income_rows:
        label = str(r.inv_type or "Other").capitalize()
        sankey_data.append([label, "Total Revenue", round(float(r.amount), 2)])

    for r in expense_rows:
        sankey_data.append(["Total Revenue", r.cat or "Other", round(float(r.amount), 2)])

    if total_revenue > total_expense:
        sankey_data.append(["Total Revenue", "Net Profit", round(total_revenue - total_expense, 2)])

    return {
        "sankeyData": sankey_data if len(sankey_data) > 1 else None,
        "totalRevenue": round(total_revenue, 2),
        "totalExpense": round(total_expense, 2),
        "netProfit": round(total_revenue - total_expense, 2),
    }


# ─── /revenue-growth (dashboard area chart) ───────────────────────────────────

@router.get("/revenue-growth")
async def analytics_revenue_growth(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """Last 6 months revenue vs expenses vs profit — for dashboard area chart.
    FAIL-03: Replaced 12 sequential DB queries with 2 GROUP BY queries.
    """
    gym_id = current_gym.id
    today  = date.today()
    six_months_ago = (today.replace(day=1) - timedelta(days=5 * 28)).replace(day=1)

    rev_monthly = await db.execute(
        select(
            func.date_trunc('month', Invoice.invoiceDate).label("month"),
            func.coalesce(func.sum(Invoice.total), 0).label("revenue"),
        )
        .where(Invoice.gymId == gym_id, Invoice.isDeleted == False,
               func.date(Invoice.invoiceDate) >= six_months_ago)
        .group_by(text("month"))
    )
    rev_map = {r.month.strftime("%b"): float(r.revenue) for r in rev_monthly.all()}

    exp_monthly = await db.execute(
        select(
            func.date_trunc('month', Expense.date).label("month"),
            func.coalesce(func.sum(Expense.amount), 0).label("expenses"),
        )
        .where(Expense.gymId == gym_id, Expense.isDeleted == False,
               Expense.date >= six_months_ago)
        .group_by(text("month"))
    )
    exp_map = {r.month.strftime("%b"): float(r.expenses) for r in exp_monthly.all()}

    result = []
    for i in range(5, -1, -1):
        d = today.replace(day=1) - timedelta(days=i * 28)
        m_start = d.replace(day=1)
        label = m_start.strftime("%b")
        rev = rev_map.get(label, 0)
        exp = exp_map.get(label, 0)
        result.append({
            "name": label,
            "revenue": round(rev, 2),
            "expenses": round(exp, 2),
            "profit": round(rev - exp, 2),
        })

    return result


# ─── /expenses/summary (Expenses CRUD page summary cards) ─────────────────────

@router.get("/expenses/summary")
async def analytics_expenses_summary(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
):
    """
    Summary cards for the Expenses CRUD page:
    Total all-time, this month, count, average.
    """
    gym_id = current_gym.id
    today  = date.today()
    this_start = today.replace(day=1)

    all_time = await db.execute(
        select(
            func.coalesce(func.sum(Expense.amount), 0).label("total"),
            func.count(Expense.id).label("cnt"),
        )
        .where(Expense.gymId == gym_id, Expense.isDeleted == False)
    )
    a = all_time.first()
    total_all   = float(a.total or 0)
    total_count = int(a.cnt or 0)

    this_m = await db.execute(
        select(func.coalesce(func.sum(Expense.amount), 0))
        .where(Expense.gymId == gym_id, Expense.isDeleted == False,
               Expense.date >= this_start, Expense.date <= today)
    )
    this_month = float(this_m.scalar() or 0)

    return {
        "total": round(total_all, 2),
        "thisMonth": round(this_month, 2),
        "count": total_count,
        "average": round(total_all / total_count, 2) if total_count > 0 else 0,
    }
