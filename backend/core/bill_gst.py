"""Invoice type detection and included GST helpers."""

from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Optional

from core.gym_settings_defaults import effective_setting

_ZERO = Decimal("0.00")
_TWO_PLACES = Decimal("0.01")
_HUNDRED = Decimal("100")

_GST_SETTING_BY_TYPE = {
    "Admission": "admissionGSTPercent",
    "Re-Admission": "reAdmissionGSTPercent",
    "Renewal": "renewalGSTPercent",
    "Protein": "proteinGSTPercent",
}


def _to_decimal(value: Any) -> Decimal:
    """Convert a number to Decimal without binary float drift."""
    if value is None:
        return Decimal("0")
    if isinstance(value, Decimal):
        return value
    return Decimal(str(value))


def _quantize_money(value: Decimal) -> Decimal:
    """Round money to two decimal places with half-up rounding."""
    return value.quantize(_TWO_PLACES, rounding=ROUND_HALF_UP)


def detect_invoice_type(
    edit_reason: Optional[str],
    first_item_description: Optional[str],
    has_protein_stock: bool = False,
) -> str:
    """Return the invoice type from editReason, product links or the first item description."""
    # Billing writes reasons that start with the type, such as "New Admission | Paid: 100".
    # Match only the start, so a free-text reason ("Corrected admission fee") does not set the type.
    reason = (edit_reason or "").strip().lower()
    if reason.startswith(("re-admission", "readmission")):
        return "Re-Admission"
    if reason.startswith(("new admission", "admission")):
        return "Admission"
    if reason.startswith("renewal"):
        return "Renewal"
    if reason.startswith(("protein", "supplement")):
        return "Protein"

    # A product link is more sure than a product name such as "Renewal Whey".
    if has_protein_stock:
        return "Protein"

    desc = (first_item_description or "").lower()
    if "re-admission" in desc or "readmission" in desc:
        return "Re-Admission"
    if "admission" in desc:
        return "Admission"
    if "renewal" in desc:
        return "Renewal"

    return "Other"


def gst_percent_for(settings: Any, invoice_type: str) -> Optional[Decimal]:
    """Return the GST percent as a Decimal, or None when GST does not apply."""
    if not effective_setting(settings, "enableGST"):
        return None
    key = _GST_SETTING_BY_TYPE.get(invoice_type)
    if key is None:
        return None
    percent = _quantize_money(_to_decimal(effective_setting(settings, key)))
    if percent <= Decimal("0"):
        return None
    return percent


def included_gst(total: Any, percent: Optional[Any]) -> Decimal:
    """Return the GST part inside an inclusive total, rounded to 2 decimal places."""
    if percent is None:
        return _ZERO
    pct = _to_decimal(percent)
    if pct <= Decimal("0"):
        return _ZERO
    total_dec = _to_decimal(total)
    if total_dec <= Decimal("0"):
        return _ZERO
    return _quantize_money((total_dec * pct) / (_HUNDRED + pct))
