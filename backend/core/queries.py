"""
Shared SQLAlchemy predicate helpers.

MED-D-03: low_stock_predicate — replaces 4 copies of
    ProteinStock.Quantity < func.coalesce(ProteinStock.StockThreshold, default_threshold)

MED-D-04: invoice_overdue_filters — replaces 5 copies of
    status IN ('PENDING','PARTIAL') AND dueDate < today AND isDeleted = False
"""
from datetime import date as _date
from sqlalchemy import func
from sqlalchemy.sql.elements import BinaryExpression


def low_stock_predicate(default_threshold: int = 5):
    """Return a SQLAlchemy clause: Quantity < COALESCE(StockThreshold, default_threshold)."""
    from models import ProteinStock
    return ProteinStock.Quantity < func.coalesce(ProteinStock.StockThreshold, default_threshold)


def invoice_overdue_filters(today: _date | None = None):
    """Return a tuple of SQLAlchemy clauses for overdue invoice detection.

    Usage:
        select(Invoice).where(*invoice_overdue_filters())
    """
    from models import Invoice
    if today is None:
        today = _date.today()
    return (
        Invoice.status.in_(["PENDING", "PARTIAL"]),
        Invoice.dueDate < today,
        Invoice.isDeleted == False,
    )
