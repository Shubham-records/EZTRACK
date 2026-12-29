"""One rule for the paid part and the due part of a bill.

A bill with status PAID is fully paid. This is true also when paidAmount is
empty or lower than the total. Keep this module free of model imports, because
Alembic 018 uses it.
"""

from decimal import Decimal, ROUND_HALF_UP

from sqlalchemy import case, func

_ZERO = Decimal("0.00")
_TWO_PLACES = Decimal("0.01")


def _money(value) -> Decimal:
    if value is None:
        return _ZERO
    return Decimal(str(value)).quantize(_TWO_PLACES, rounding=ROUND_HALF_UP)


def bill_paid(invoice) -> Decimal:
    """Return the paid part of a bill."""
    if invoice.status == "PAID":
        return _money(invoice.total)
    return _money(invoice.paidAmount)


def bill_due(invoice) -> Decimal:
    """Return the unpaid part of a bill. It is never below 0."""
    return max(_ZERO, _money(invoice.total) - bill_paid(invoice))


def bill_paid_sql(total_col, paid_col, status_col):
    """SQL form of bill_paid."""
    return case(
        (status_col == "PAID", func.coalesce(total_col, _ZERO)),
        else_=func.coalesce(paid_col, _ZERO),
    )


def bill_due_sql(total_col, paid_col, status_col):
    """SQL form of bill_due."""
    return func.greatest(
        func.coalesce(total_col, _ZERO) - bill_paid_sql(total_col, paid_col, status_col),
        _ZERO,
    )
