from fastapi import APIRouter, Depends, Request
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from typing import Optional
from datetime import datetime, timedelta
import urllib.parse

from core.database import get_async_db  # RD-01: removed unused sync get_db
from core.dependencies import get_current_gym, require_owner_or_manager
from core.platform_settings import get_setting
from core.rate_limit import rate_limit
from core.queries import low_stock_predicate, invoice_overdue_filters
from core.cache import get_async_gym_settings
from core.gym_settings_defaults import effective_setting
from models import Gym, Member, ProteinStock, Invoice, WhatsAppTemplate
from services.whatsapp.manual_templates import get_published_texts
from services.whatsapp.template_rules import ALLOWED_VARIABLES

router = APIRouter()


async def _resolve_expiry_window_days(db: AsyncSession, days: Optional[int]) -> int:
    """Use caller's explicit `days` or fall back to max(expiry_reminder_days)."""
    if days is not None:
        return days
    reminder_days = await get_setting(db, "expiry_reminder_days")
    if isinstance(reminder_days, list) and reminder_days:
        return max(int(d) for d in reminder_days)
    return 7


@router.get("/expiring-memberships")
async def get_expiring_memberships(
    days: Optional[int] = None,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Get memberships expiring within the specified days."""
    window_days = await _resolve_expiry_window_days(db, days)
    today = datetime.now().date()
    end_date = today + timedelta(days=window_days)

    # SW-08: Use stored column for index-backed filtering
    stmt = select(Member).where(
        Member.gymId == current_gym.id,
        Member.status_computed == "Active",
        Member.NextDuedate >= today,
        Member.NextDuedate <= end_date,
    )
    res = await db.execute(stmt)
    members = res.scalars().all()

    expiring = []
    for m in members:
        exp_date = m.NextDuedate          # Native Date — no parsing
        expiring.append({
            "id":          str(m.id),
            "name":        m.Name,
            "phone":       m.Mobile or m.Whatsapp,
            "expiryDate":  exp_date.strftime("%d/%m/%Y"),
            "daysLeft":    (exp_date - today).days,
            "planType":    m.PlanType,
            "planPeriod":  m.PlanPeriod,
        })

    expiring.sort(key=lambda x: x["daysLeft"])
    return expiring


@router.get("/low-stock-items")
async def get_low_stock_items(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Get products with low stock."""
    settings = await get_async_gym_settings(current_gym.id, db)
    default_threshold = effective_setting(settings, "lowStockThreshold")
    stmt = select(ProteinStock).where(
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False,
        low_stock_predicate(default_threshold),
    ).order_by(ProteinStock.Quantity.asc())
    
    res = await db.execute(stmt)
    proteins = res.scalars().all()

    low_stock = []
    for p in proteins:
        low_stock.append({
            "id":           str(p.id),
            "productName":  p.ProductName,
            "brand":        p.Brand,
            "currentStock": p.Quantity or 0,
            "threshold":    p.StockThreshold or default_threshold,
            "sellingPrice": p.SellingPrice or p.LandingPrice,
        })
    return low_stock


@router.get("/overdue-payments")
async def get_overdue_payments(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Get overdue pending payments. P9: Use date() comparison to avoid timezone drift."""
    # P9: dueDate is TIMESTAMPTZ — compare using today's date to avoid 5.5-hour IST offset
    today = datetime.now().date()

    stmt = select(Invoice).where(
        Invoice.gymId == current_gym.id,
        *invoice_overdue_filters(today),
    )
    res = await db.execute(stmt)
    pending = res.scalars().all()

    return [{
        "id":         str(p.id),
        "entityName": p.customerName,
        "entityType": "member" if p.memberId else "external",
        "phone":      None,
        "amount":     (p.total or 0) - (p.paidAmount or 0),
        "dueDate":    str(p.dueDate) if p.dueDate else None,
    } for p in pending]


@router.get("/smart-suggestions")
async def get_smart_suggestions(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Generate smart suggestions based on current data."""
    suggestions = []
    today = datetime.now().date()
    upcoming = today + timedelta(days=3)

    from sqlalchemy import func

    # SW-08: Use stored column for index-backed filtering
    stmt1 = select(func.count(Member.id)).where(
        Member.gymId == current_gym.id,
        Member.status_computed == "Active",
        Member.NextDuedate >= today,
        Member.NextDuedate <= upcoming,
    )
    res1 = await db.execute(stmt1)
    expiring_soon = res1.scalar() or 0

    if expiring_soon > 0:
        suggestions.append({
            "type":    "warning",
            "title":   "Memberships Expiring Soon",
            "message": f"{expiring_soon} membership(s) expiring in the next 3 days. Send renewal reminders.",
            "action":  "view_expiring",
        })

    settings = await get_async_gym_settings(current_gym.id, db)
    stmt2 = select(func.count(ProteinStock.id)).where(
        ProteinStock.gymId == current_gym.id,
        ProteinStock.isDeleted == False,
        low_stock_predicate(effective_setting(settings, "lowStockThreshold")),
    )
    res2 = await db.execute(stmt2)
    low_stock_count = res2.scalar() or 0

    if low_stock_count > 0:
        suggestions.append({
            "type":    "alert",
            "title":   "Low Stock Alert",
            "message": f"{low_stock_count} product(s) are running low on stock. Consider restocking.",
            "action":  "view_low_stock",
        })

    stmt3 = select(func.count(Invoice.id)).where(
        Invoice.gymId == current_gym.id,
        *invoice_overdue_filters(today),
    )
    res3 = await db.execute(stmt3)
    overdue = res3.scalar() or 0

    if overdue > 0:
        suggestions.append({
            "type":    "warning",
            "title":   "Overdue Payments",
            "message": f"{overdue} payment(s) are overdue. Follow up for collection.",
            "action":  "view_overdue",
        })

    return suggestions


def _render_reminder_template(template_text: str, placeholders: dict[str, str]) -> str:
    """Substitute supported reminder placeholders without failing on literal braces."""
    rendered = template_text
    # A superadmin text can use more variables than a reminder has. Leave those empty.
    placeholders = {**dict.fromkeys(ALLOWED_VARIABLES, ""), **placeholders}
    for key, value in placeholders.items():
        rendered = rendered.replace("{" + key + "}", str(value))
    return rendered


@router.post("/bulk-whatsapp-reminder")
@rate_limit("10/minute")
async def generate_bulk_whatsapp_links(
    request: Request,
    reminder_type: str = "expiring",   # 'expiring' | 'overdue'
    days: Optional[int] = None,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Generate WhatsApp links for bulk reminders."""
    links = []
    today = datetime.now().date()

    template_type = None
    if reminder_type == "expiring":
        template_type = "Membership Expiring"
    elif reminder_type == "overdue":
        template_type = "Membership Expired"

    active_template: str | None = None
    if template_type is not None:
        # A published superadmin text wins. The old gym switch does not apply to it.
        active_template = (await get_published_texts(db, current_gym.id)).get(template_type)

    if template_type is not None and active_template is None:
        tpl_stmt = select(WhatsAppTemplate).where(
            WhatsAppTemplate.gymId == current_gym.id,
            WhatsAppTemplate.templateType == template_type,
            WhatsAppTemplate.isActive == True,
        )
        tpl = (await db.execute(tpl_stmt)).scalars().first()
        if tpl and tpl.messageTemplate:
            active_template = tpl.messageTemplate

    if reminder_type == "expiring":
        window_days = await _resolve_expiry_window_days(db, days)
        end_date = today + timedelta(days=window_days)

        # SW-08: Use stored column for index-backed filtering. Cap at 100 to prevent large payloads.
        stmt = select(Member).where(
            Member.gymId == current_gym.id,
            Member.status_computed == "Active",
            Member.NextDuedate >= today,
            Member.NextDuedate <= end_date,
        ).limit(100)
        res = await db.execute(stmt)
        members = res.scalars().all()

        for m in members:
            exp_date = m.NextDuedate    # Native Date
            phone = m.Mobile or m.Whatsapp
            if phone:
                phone_clean = str(phone).replace("+", "").replace(" ", "")
                if not phone_clean.startswith("91"):
                    phone_clean = "91" + phone_clean

                days_left = (exp_date - today).days
                expiry_str = exp_date.strftime("%d/%m/%Y")
                if active_template:
                    message = _render_reminder_template(
                        active_template,
                        {
                            "customerName": m.Name or "",
                            "gymName": current_gym.gymname or "",
                            "daysLeft": str(days_left),
                            "expiryDate": expiry_str,
                            "planType": m.PlanType or "",
                            "planPeriod": m.PlanPeriod or "",
                            "branchName": current_gym.gymname or "",
                            "date": today.strftime("%d/%m/%Y"),
                        },
                    )
                else:
                    message = (
                        f"Hi {m.Name}, your gym membership expires in {days_left} day(s) "
                        f"on {expiry_str}. "
                        "Please renew to continue your fitness journey! "
                        "Visit us or call for renewal."
                    )
                encoded = urllib.parse.quote(message)

                links.append({
                    "name":       m.Name,
                    "phone":      str(phone),
                    "expiryDate": expiry_str,
                    "daysLeft":   days_left,
                    "link":       f"https://web.whatsapp.com/send?phone={phone_clean}&text={encoded}",
                })

    elif reminder_type == "overdue":
        from sqlalchemy.orm import joinedload
        stmt = select(Invoice).options(joinedload(Invoice.member)).where(
            Invoice.gymId == current_gym.id,
            *invoice_overdue_filters(today),
        ).limit(100)
        res = await db.execute(stmt)
        pending = res.scalars().all()

        for p in pending:
            phone = None
            if p.member:
                phone = p.member.Mobile or p.member.Whatsapp
            if phone:
                phone_clean = str(phone).replace("+", "").replace(" ", "")
                if not phone_clean.startswith("91"):
                    phone_clean = "91" + phone_clean

                remaining = (p.total or 0) - (p.paidAmount or 0)
                if active_template:
                    ref_date = p.dueDate or (p.member.NextDuedate if p.member else None)
                    expiry_str = ref_date.strftime("%d/%m/%Y") if ref_date else ""
                    days_left_val = max(0, (ref_date - today).days) if ref_date else 0
                    customer_name = p.customerName or (p.member.Name if p.member else "") or ""
                    plan_type = p.member.PlanType if p.member and p.member.PlanType else ""
                    message = _render_reminder_template(
                        active_template,
                        {
                            "customerName": customer_name,
                            "gymName": current_gym.gymname or "",
                            "daysLeft": str(days_left_val),
                            "expiryDate": expiry_str,
                            "planType": plan_type,
                            "planPeriod": (p.member.PlanPeriod if p.member else "") or "",
                            "branchName": current_gym.gymname or "",
                            "date": today.strftime("%d/%m/%Y"),
                            "total": f"{p.total or 0:.2f}",
                            "paidAmount": f"{p.paidAmount or 0:.2f}",
                            "balance": f"{remaining:.2f}",
                        },
                    )
                else:
                    message = (
                        f"Hi {p.customerName}, this is a reminder about your pending payment "
                        f"of ₹{remaining:.2f}. The due date was {p.dueDate}. "
                        "Please clear at your earliest convenience. Thank you!"
                    )
                encoded = urllib.parse.quote(message)

                links.append({
                    "name":    p.customerName,
                    "phone":   str(phone),
                    "amount":  remaining,
                    "dueDate": str(p.dueDate) if p.dueDate else None,
                    "link":    f"https://web.whatsapp.com/send?phone={phone_clean}&text={encoded}",
                })

    return links
