"""Generate sample Excel templates for each migration step."""

from datetime import date, datetime
from decimal import Decimal, InvalidOperation
import io
import re
from typing import Any

VALID_STEPS = ("customers", "stock", "sales", "transactions")

_TEMPLATE_SPECS = {
    "customers": {
        "sheet": "Customers",
        "headers": ["Name", "Phone"],
        "examples": [
            ("Example Asha", "9000000001"),
            ("Example Ravi", "9000000002"),
        ],
        "instructions": [
            ("Rule", "How to fill the Customers sheet"),
            ("1", "Enter one customer on each row."),
            ("2", "Name is required. Phone is optional (10 digits)."),
            ("3", "Delete the example rows, or leave them as they are."),
            ("4", "Do not change the header names in row 1."),
        ],
    },
    "stock": {
        "sheet": "Stock",
        "headers": ["Product", "Quantity", "Sale price", "Purchase price"],
        "examples": [
            ("Example Whey 1kg", 5, 2200, 1700),
            ("Example Creatine 250g", 10, 850, 600),
        ],
        "instructions": [
            ("Rule", "How to fill the Stock sheet"),
            ("1", "Enter one product on each row."),
            ("2", "Product is required. Quantity must be 0 or more."),
            ("3", "Sale price and Purchase price are per unit."),
            ("4", "Delete the example rows, or leave them as they are."),
            ("5", "Do not change the header names in row 1."),
        ],
    },
    "sales": {
        "sheet": "Sales",
        "headers": [
            "Bill no",
            "Date",
            "Customer",
            "Phone",
            "Item",
            "Quantity",
            "Price",
            "Bill total",
            "Received",
            "Payment mode",
        ],
        "examples": [
            ("EX-101", "26/12/2026", "Example Asha", "9000000001", "Example Whey 1kg", 1, 2200, 2200, 0, ""),
            ("EX-102", "27/12/2026", "Example Ravi", "9000000002", "Example Creatine 250g", 2, 850, 1700, 1700, "UPI"),
        ],
        "instructions": [
            ("Rule", "How to fill the Sales sheet"),
            ("1", "Enter one item on each row."),
            ("2", "Use the same Bill no for all items of one bill."),
            ("3", "Write Date as DD/MM/YYYY (day first)."),
            ("4", "Leave Customer and Phone empty for a walk-in bill."),
            ("5", "Delete the example rows, or leave them as they are."),
            ("6", "Do not change the header names in row 1."),
        ],
    },
    "transactions": {
        "sheet": "Transactions",
        "headers": ["Date", "Customer", "Phone", "You gave", "You got", "Note"],
        "examples": [
            ("26/12/2026", "Example Asha", "9000000001", 2200, "", "Example credit entry"),
            ("27/12/2026", "Example Ravi", "9000000002", "", 1000, "Example payment"),
        ],
        "instructions": [
            ("Rule", "How to fill the Transactions sheet"),
            ("1", "Enter one entry on each row."),
            ("2", "Write Date as DD/MM/YYYY (day first)."),
            ("3", "Fill either You gave or You got on each row, not both."),
            ("4", "Delete the example rows, or leave them as they are."),
            ("5", "Do not change the header names in row 1."),
        ],
    },
}


def get_template_headers(step: str) -> list[str]:
    """Return the exact header list for a step template."""
    if step not in _TEMPLATE_SPECS:
        raise ValueError(f"Unknown step: {step}")
    return list(_TEMPLATE_SPECS[step]["headers"])


def build_template_xlsx(step: str) -> bytes:
    """Build a sample Excel (.xlsx) workbook for the given step."""
    if step not in _TEMPLATE_SPECS:
        raise ValueError(f"Unknown step: {step}")

    import openpyxl

    spec = _TEMPLATE_SPECS[step]
    wb = openpyxl.Workbook()

    ws = wb.active
    ws.title = spec["sheet"]
    ws.append(spec["headers"])
    for row in spec["examples"]:
        ws.append(list(row))

    help_ws = wb.create_sheet("How to fill")
    for row in spec["instructions"]:
        help_ws.append(list(row))

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _norm_cell_for_example(val: Any, kind: str) -> str:
    """Normalize a cell value so untouched example rows match reliably."""
    if val is None:
        return ""
    if kind == "date":
        if isinstance(val, datetime):
            return val.date().strftime("%d/%m/%Y")
        if isinstance(val, date):
            return val.strftime("%d/%m/%Y")
        s = str(val).strip()
        for fmt in ("%d/%m/%Y", "%Y-%m-%d", "%d-%m-%Y"):
            try:
                return datetime.strptime(s, fmt).strftime("%d/%m/%Y")
            except ValueError:
                continue
        return s
    if kind == "phone":
        digits = re.sub(r"\D", "", str(val).split(".")[0])
        if len(digits) == 12 and digits.startswith("91"):
            digits = digits[2:]
        return digits
    if kind == "num":
        if str(val).strip() == "":
            return ""
        try:
            d = Decimal(str(val).strip())
            return str(d.quantize(Decimal("0.01")))
        except (InvalidOperation, ValueError):
            return str(val).strip()
    return str(val).strip()


_EXAMPLE_KINDS = {
    "customers": ("text", "phone"),
    "stock": ("text", "num", "num", "num"),
    "sales": ("text", "date", "text", "phone", "text", "num", "num", "num", "num", "text"),
    "transactions": ("date", "text", "phone", "num", "num", "text"),
}


def is_example_row(step: str, row_values: tuple | list) -> bool:
    """Return True if a row matches one of our untouched template example rows."""
    if step not in _TEMPLATE_SPECS:
        return False
    kinds = _EXAMPLE_KINDS[step]
    norm_row = tuple(
        _norm_cell_for_example(row_values[i] if i < len(row_values) else None, kinds[i])
        for i in range(len(kinds))
    )
    for ex in _TEMPLATE_SPECS[step]["examples"]:
        norm_ex = tuple(
            _norm_cell_for_example(ex[i], kinds[i])
            for i in range(len(kinds))
        )
        if norm_row == norm_ex:
            return True
    return False
