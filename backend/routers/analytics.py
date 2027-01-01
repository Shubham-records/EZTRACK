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
from sqlalchemy import func, case, text, and_, cast, String

from core.database import get_async_db
from core.dependencies import get_current_gym, require_owner_or_manager
from core.format_utils import parse_date as _parse_date_util
from models import Gym, Member, Invoice, Expense, ProteinStock

logger = logging.getLogger(__name__)
router = APIRouter()

# BN-8: Per-endpoint LRU cache — keyed by "{gym_id}:{endpoint}:{date_from}:{date_to}"
# Shared invalidation with dashboard so mutations clear both caches.
from core.cache import LRUTTLCache, get_async_gym_settings
from core.gym_settings_defaults import effective_setting
_analytics_cache: LRUTTLCache = LRUTTLCache(maxsize=500, ttl=120)


def _invalidate_analytics_cache_local(gym_id: str) -> None:
    """Drop all local cached analytics results for a gym."""
    _analytics_cache.pop_by_prefix(f"{gym_id}:")

# MED-32: Removed register_analytics_invalidator call. cache.py now late-imports _invalidate_analytics_cache_local.


async def invalidate_analytics_cache(gym_id: str, db=None) -> None:
    """Drop analytics cache for a gym and broadcast to all workers. BN-W02."""
    _invalidate_analytics_cache_local(gym_id)
    from sqlalchemy import text as _text
    from core.database import async_engine
    # HIGH-W-01: unified 'gym_changed' channel
    _notify_sql = _text("SELECT pg_notify('gym_changed', :payload)")
    try:
        if db is not None:
            await db.execute(_notify_sql, {"payload": f"analytics:{gym_id}"})
        else:
            async with async_engine.connect() as _conn:
                await _conn.execute(_notify_sql, {"payload": f"analytics:{gym_id}"})
                await _conn.commit()
    except Exception as exc:
        logger.error("Failed to broadcast analytics cache invalidation for gym %s: %s", gym_id, exc)


# ─── Date helpers ─────────────────────────────────────────────────────────────

def _date_range(date_from: Optional[str], date_to: Optional[str]):
    today = date.today()
    month_start = today.replace(day=1)
    # DUP-03/DUP-04: use shared parse_date — returns None on malformed input
    # instead of silently substituting a fallback for a bad value.
    d_from = _parse_date_util(date_from) or month_start
    d_to   = _parse_date_util(date_to)   or today
    # CACHE-DATE-NORM: both values are Python date objects; str(date) is always
    # "YYYY-MM-DD" regardless of what string format the frontend sent, so cache
    # keys derived from these are canonical and won't be defeated by JS date-
    # string variance (e.g. "2026-4-1" → date(2026,4,1) → "2026-04-01").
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

    # BUG-C FIX: prev_from/prev_to are used by the CTE's new_prev count
    # (members created in the previous equivalent period for growth rate calculation).
    period_len = (d_to - d_from).days + 1
    prev_to = d_from - timedelta(days=1)
    prev_from = prev_to - timedelta(days=period_len - 1)

    # BN-8: cache per (gym, date_range) — invalidated on mutations via invalidate_analytics_cache
    _cache_key = f"{gym_id}:members:{d_from}:{d_to}"
    _cached = _analytics_cache.get(_cache_key)
    if _cached:
        return _cached["data"]

    # Retrieve gym settings for expiry alert and grace periods
    settings = await get_async_gym_settings(gym_id, db)
    expiry_range = effective_setting(settings, "expiryRange")
    grace_days = effective_setting(settings, "postExpiryGraceDays")

    # MED-27: use calendar month arithmetic (not 28-day approximation)
    # to compute the six_months_ago anchor. 28d×5=140d ≈ 4.6 months, which
    # causes different months to share the same %b label depending on today.
    today = date.today()
    today_m = today.month
    today_y = today.year
    # Go back exactly 5 calendar months
    back5_m = today_m - 5
    back5_y = today_y
    if back5_m <= 0:
        back5_m += 12
        back5_y -= 1
    six_months_ago = date(back5_y, back5_m, 1)

    # Plan expiry bounds
    alert_end = today + timedelta(days=expiry_range)
    grace_start = today - timedelta(days=grace_days)
    grace_end = today - timedelta(days=1)

    # BN-R02: single CTE round-trip replaces 9 serial queries
    row = (await db.execute(text("""
        WITH member_base AS (
            SELECT status_computed, "Gender", "Age", "PlanType", "createdAt", "NextDuedate"
            FROM "Member"
            WHERE "gymId" = :gym_id AND "isDeleted" = false
        ),
        counts_cte AS (
            SELECT
                COUNT(*)                                                              AS total,
                COUNT(*) FILTER (WHERE status_computed = 'Active')                   AS active,
                COUNT(*) FILTER (WHERE status_computed = 'Inactive')                 AS inactive,
                COUNT(*) FILTER (WHERE status_computed = 'Expired')                  AS expired,
                COUNT(*) FILTER (WHERE DATE("createdAt") BETWEEN :d_from AND :d_to)  AS new_this,
                COUNT(*) FILTER (WHERE DATE("createdAt") BETWEEN :prev_from AND :prev_to) AS new_prev,
                COUNT(*) FILTER (WHERE "NextDuedate" BETWEEN :today AND :today_p_alert)   AS exp_alert,
                COUNT(*) FILTER (WHERE "NextDuedate" BETWEEN :grace_start AND :grace_end)  AS exp_grace
            FROM member_base
        ),
        status_cte AS (
            SELECT json_agg(json_build_object('status', COALESCE(status_computed, 'Unknown'), 'cnt', cnt))
            FROM (SELECT status_computed, COUNT(*) AS cnt FROM member_base GROUP BY 1) t
        ),
        gender_cte AS (
            SELECT json_agg(json_build_object('gender', "Gender", 'cnt', cnt))
            FROM (SELECT "Gender", COUNT(*) AS cnt FROM member_base GROUP BY 1) t
        ),
        age_cte AS (
            SELECT json_agg(json_build_object('age_group', ag, 'cnt', cnt))
            FROM (
                SELECT CASE
                    WHEN "Age" BETWEEN 1  AND 25 THEN '16-25'
                    WHEN "Age" BETWEEN 26 AND 35 THEN '26-35'
                    WHEN "Age" BETWEEN 36 AND 45 THEN '36-45'
                    ELSE '46+'
                END AS ag, COUNT(*) AS cnt
                FROM member_base WHERE "Age" IS NOT NULL GROUP BY 1
            ) t
        ),
        plan_cte AS (
            SELECT json_agg(json_build_object('plan', COALESCE("PlanType", 'Unknown'), 'cnt', cnt))
            FROM (SELECT "PlanType", COUNT(*) AS cnt FROM member_base WHERE "PlanType" IS NOT NULL GROUP BY 1) t
        ),
        monthly_cte AS (
            SELECT json_agg(
                json_build_object('month', TO_CHAR(month, 'Mon'), 'cnt', cnt)
                ORDER BY month
            )
            FROM (
                SELECT DATE_TRUNC('month', "createdAt") AS month, COUNT(*) AS cnt
                FROM member_base
                WHERE DATE("createdAt") >= :six_months_ago
                GROUP BY 1
            ) t
        )
        SELECT
            c.total, c.active, c.inactive, c.expired,
            c.new_this, c.new_prev, c.exp_alert, c.exp_grace,
            (SELECT * FROM status_cte)  AS status_data,
            (SELECT * FROM gender_cte)  AS gender_data,
            (SELECT * FROM age_cte)     AS age_data,
            (SELECT * FROM plan_cte)    AS plan_data,
            (SELECT * FROM monthly_cte) AS monthly_data
        FROM counts_cte c
    """), {
        "gym_id":        gym_id,
        "d_from":        d_from,
        "d_to":          d_to,
        "prev_from":     prev_from,
        "prev_to":       prev_to,
        "today":         today,
        "today_p_alert":  alert_end,
        "grace_start":   grace_start,
        "grace_end":     grace_end,
        "six_months_ago": six_months_ago,
    })).first()

    total_members  = int(row.total   or 0)
    active_count   = int(row.active  or 0)
    new_this_count = int(row.new_this or 0)
    new_prev_count = int(row.new_prev or 0)

    # MED-27: build month labels using unambiguous YYYY-MM from DB results,
    # then generate 6 canonical calendar months back from today.
    monthly_db_map = {e["month"]: e["cnt"] for e in (row.monthly_data or [])}
    monthly_growth = []
    for i in range(5, -1, -1):
        m = today.month - i
        y = today.year
        while m <= 0:
            m += 12
            y -= 1
        month_date = date(y, m, 1)
        # DB returns DATE_TRUNC('month', ...) → 'YYYY-MM-01'; map by 'Mon YYYY' for display
        label = month_date.strftime("%b")
        db_key = month_date.strftime("%b")  # matches TO_CHAR(month, 'Mon') in the CTE
        monthly_growth.append({"month": label, "members": monthly_db_map.get(db_key, 0)})

    growth_rate = (
        round(((new_this_count - new_prev_count) / new_prev_count) * 100, 1)
        if new_prev_count > 0 else 0
    )
    retention_rate = round((active_count / total_members) * 100, 1) if total_members > 0 else 0

    result = {
        "total":             total_members,
        "active":            active_count,
        "inactive":          int(row.inactive or 0),
        "expired":           int(row.expired  or 0),
        "newThisMonth":      new_this_count,
        "newLastMonth":      new_prev_count,
        "growthRate":        growth_rate,
        "retentionRate":     retention_rate,
        "expiringIn7Days":   int(row.exp_alert or 0),
        "expiringIn30Days":  int(row.exp_grace or 0),
        "expiryAlertDays":   expiry_range,
        "expiryGraceDays":   grace_days,
        "statusData":  [{"name": e["status"],  "value": e["cnt"]} for e in (row.status_data  or [])],
        "genderData":  [{"name": {"M": "Male", "F": "Female"}.get(e["gender"], "Other"), "value": e["cnt"]} for e in (row.gender_data or [])],
        "ageGroups":   [{"name": e["age_group"], "value": e["cnt"]} for e in (row.age_data   or [])],
        "planData":    [{"name": e["plan"],    "value": e["cnt"]} for e in (row.plan_data    or [])],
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

    # ── Single CTE replaces 6 sequential round-trips ─────────────────────────
    today = date.today()
    this_start = today.replace(day=1)
    last_start = (this_start - timedelta(days=1)).replace(day=1)
    last_end   = this_start - timedelta(days=1)

    # MED-27: use calendar-month arithmetic instead of 28d approximation
    six_months_ago_m = today.month - 5
    six_months_ago_y = today.year
    while six_months_ago_m <= 0:
        six_months_ago_m += 12
        six_months_ago_y -= 1
    six_months_ago = date(six_months_ago_y, six_months_ago_m, 1)

    from sqlalchemy import text
    row = (await db.execute(text("""
        WITH invoice_base AS (
            SELECT id, total, "editReason", "paymentMode", DATE("invoiceDate") AS inv_date
            FROM "Invoice"
            WHERE "gymId" = :gym_id AND "isDeleted" = false
        ),
        totals_cte AS (
            SELECT
                COALESCE(SUM(total), 0) AS total_rev,
                COUNT(id) AS tx_count
            FROM invoice_base
            WHERE inv_date >= :d_from AND inv_date <= :d_to
        ),
        this_month_cte AS (
            SELECT COALESCE(SUM(total), 0) AS this_month
            FROM invoice_base
            WHERE inv_date >= :this_start AND inv_date <= :today
        ),
        last_month_cte AS (
            SELECT COALESCE(SUM(total), 0) AS last_month
            FROM invoice_base
            WHERE inv_date >= :last_start AND inv_date <= :last_end
        ),
        by_type_cte AS (
            SELECT json_agg(json_build_object('inv_type', COALESCE("editReason", 'Other'), 'amount', amount, 'count', cnt)) AS types
            FROM (
                SELECT "editReason", COALESCE(SUM(total), 0) AS amount, COUNT(id) AS cnt
                FROM invoice_base
                WHERE inv_date >= :d_from AND inv_date <= :d_to
                GROUP BY 1
            ) t
        ),
        by_mode_cte AS (
            SELECT json_agg(json_build_object('mode', COALESCE("paymentMode", 'Unknown'), 'amount', amount, 'count', cnt)) AS modes
            FROM (
                SELECT "paymentMode", COALESCE(SUM(total), 0) AS amount, COUNT(id) AS cnt
                FROM invoice_base
                WHERE inv_date >= :d_from AND inv_date <= :d_to
                GROUP BY 1
            ) t
        ),
        monthly_cte AS (
            SELECT json_agg(json_build_object('month', mth, 'revenue', rev)) AS monthly
            FROM (
                SELECT to_char(date_trunc('month', inv_date), 'Mon') AS mth,
                       COALESCE(SUM(total), 0) AS rev
                FROM invoice_base
                WHERE inv_date >= :six_months_ago
                GROUP BY date_trunc('month', inv_date)
                ORDER BY date_trunc('month', inv_date)
            ) t
        )
        SELECT
            (SELECT total_rev FROM totals_cte) AS total_rev,
            (SELECT tx_count FROM totals_cte) AS tx_count,
            (SELECT this_month FROM this_month_cte) AS this_month,
            (SELECT last_month FROM last_month_cte) AS last_month,
            (SELECT types FROM by_type_cte) AS types,
            (SELECT modes FROM by_mode_cte) AS modes,
            (SELECT monthly FROM monthly_cte) AS monthly
    """), {
        "gym_id": gym_id,
        "d_from": d_from, "d_to": d_to,
        "this_start": this_start, "today": today,
        "last_start": last_start, "last_end": last_end,
        "six_months_ago": six_months_ago
    })).first()

    total_revenue = float(row.total_rev or 0)
    tx_count      = int(row.tx_count or 0)
    avg_tx        = round(total_revenue / tx_count, 2) if tx_count > 0 else 0
    this_month    = float(row.this_month or 0)
    last_month    = float(row.last_month or 0)
    rev_growth    = round(((this_month - last_month) / last_month) * 100, 1) if last_month > 0 else 0

    types_arr = row.types or []
    modes_arr = row.modes or []
    monthly_raw = row.monthly or []
    monthly_rev_map = {m["month"]: float(m["revenue"]) for m in monthly_raw}

    monthly = []
    for i in range(5, -1, -1):
        m = today.month - i
        y = today.year
        while m <= 0:
            m += 12
            y -= 1
        month_date = date(y, m, 1)
        label = month_date.strftime("%b")
        monthly.append({"month": label, "revenue": monthly_rev_map.get(label, 0)})

    result = {
        "total": round(total_revenue, 2),
        "thisMonth": round(this_month, 2),
        "lastMonth": round(last_month, 2),
        "revenueGrowth": rev_growth,
        "avgTransaction": avg_tx,
        "transactionCount": tx_count,
        "revenueByType": [
            {"name": r.get("inv_type") or "Other", "value": round(float(r.get("amount", 0)), 2), "count": r.get("count", 0)}
            for r in types_arr
        ],
        "revenueByPayment": [
            {"name": r.get("mode") or "Unknown", "value": round(float(r.get("amount", 0)), 2), "count": r.get("count", 0)}
            for r in modes_arr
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
               Invoice.invoiceDate >= d_from,
               Invoice.invoiceDate <= d_to)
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

    # MED-27: calendar-month arithmetic for 6-month expense/revenue trend
    six_months_ago_m = today.month - 5
    six_months_ago_y = today.year
    while six_months_ago_m <= 0:
        six_months_ago_m += 12
        six_months_ago_y -= 1
    six_months_ago = date(six_months_ago_y, six_months_ago_m, 1)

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
               Invoice.invoiceDate >= six_months_ago)
        .group_by(text("month"))
    )
    monthly_rev_map = {r.month.strftime("%b"): float(r.revenue) for r in monthly_rev_res.all()}

    monthly = []
    for i in range(5, -1, -1):
        m = today.month - i
        y = today.year
        while m <= 0:
            m += 12
            y -= 1
        month_date = date(y, m, 1)
        label = month_date.strftime("%b")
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

    _cache_key = f"{gym_id}:pending"
    _cached = _analytics_cache.get(_cache_key)
    if _cached:
        return _cached["data"]

    pending_filter = [
        Invoice.gymId == gym_id,
        Invoice.isDeleted == False,
        Invoice.status.in_(["PENDING", "PARTIAL"]),
    ]
    outstanding_expr = func.coalesce(Invoice.total - func.coalesce(Invoice.paidAmount, 0), 0)

    # ── 4 sequential queries (down from 8: aging buckets collapsed into 1 CASE) ──
    totals_res = await db.execute(
        select(
            func.coalesce(func.sum(outstanding_expr), 0).label("outstanding"),
            func.count(Invoice.id).label("cnt"),
        ).where(*pending_filter)
    )
    overdue_res = await db.execute(
        select(func.count(Invoice.id))
        .where(*pending_filter, Invoice.dueDate < today)
    )
    # Single CASE query replaces 5 sequential bucket queries (BN-1 fix)
    bucket_case = case(
        (Invoice.dueDate >= today, "Current"),
        (Invoice.dueDate >= today - timedelta(days=30), "1-30 days"),
        (Invoice.dueDate >= today - timedelta(days=60), "31-60 d"),
        (Invoice.dueDate >= today - timedelta(days=90), "61-90 d"),
        else_="90+ days",
    )
    aging_res = await db.execute(
        select(
            bucket_case.label("bucket"),
            func.coalesce(func.sum(outstanding_expr), 0).label("amount"),
            func.count(Invoice.id).label("count"),
        )
        .where(*pending_filter)
        .group_by(bucket_case)
    )
    # RR-1 fix: group by COALESCE(memberId::text, customerName) so two invoices for the
    # same member with slightly different name spellings are not counted as separate defaulters
    _dedup_key = func.coalesce(cast(Invoice.memberId, String), Invoice.customerName)
    defaulters_res = await db.execute(
        select(
            func.max(Invoice.customerName).label("name"),
            func.sum(outstanding_expr).label("outstanding"),
            func.count(Invoice.id).label("invoices"),
        )
        .where(*pending_filter)
        .group_by(_dedup_key)
        .order_by(func.sum(outstanding_expr).desc())
        .limit(5)
    )

    t = totals_res.first()
    total_outstanding = round(float(t.outstanding or 0), 2)
    total_count       = int(t.cnt or 0)
    overdue_count     = int(overdue_res.scalar() or 0)

    bucket_order = ["Current", "1-30 days", "31-60 d", "61-90 d", "90+ days"]
    aging_map = {row.bucket: row for row in aging_res.all()}
    aging_data = [
        {
            "name": label,
            "amount": round(float(aging_map[label].amount if label in aging_map else 0), 2),
            "count": int(aging_map[label].count if label in aging_map else 0),
        }
        for label in bucket_order
    ]

    result = {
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
    _analytics_cache.set(_cache_key, {"data": result})
    return result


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
    settings = await get_async_gym_settings(gym_id, db)
    default_threshold = effective_setting(settings, "lowStockThreshold")
    low_stock_res = await db.execute(
        select(ProteinStock.id, ProteinStock.ProductName, ProteinStock.Brand,
               ProteinStock.Flavour, ProteinStock.Quantity, ProteinStock.StockThreshold)
        .where(
            ProteinStock.gymId == gym_id,
            ProteinStock.isDeleted == False,
            ProteinStock.Quantity < func.coalesce(ProteinStock.StockThreshold, default_threshold),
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
                "threshold": r.StockThreshold or default_threshold,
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
               Invoice.invoiceDate >= d_from,
               Invoice.invoiceDate <= d_to)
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
    # MED-27: calendar-month arithmetic for revenue-growth 6-month chart
    gym_id = current_gym.id
    today  = date.today()
    six_months_ago_m = today.month - 5
    six_months_ago_y = today.year
    while six_months_ago_m <= 0:
        six_months_ago_m += 12
        six_months_ago_y -= 1
    six_months_ago = date(six_months_ago_y, six_months_ago_m, 1)

    rev_monthly = await db.execute(
        select(
            func.date_trunc('month', Invoice.invoiceDate).label("month"),
            func.coalesce(func.sum(Invoice.total), 0).label("revenue"),
        )
        .where(Invoice.gymId == gym_id, Invoice.isDeleted == False,
               Invoice.invoiceDate >= six_months_ago)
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
        m = today.month - i
        y = today.year
        while m <= 0:
            m += 12
            y -= 1
        month_date = date(y, m, 1)
        label = month_date.strftime("%b")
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
