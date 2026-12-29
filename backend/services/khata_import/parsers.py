"""Pure file parsers and item-to-bill DP matcher for Khata migration."""

from datetime import date, datetime
from decimal import Decimal, InvalidOperation, ROUND_DOWN, ROUND_HALF_UP
import io
import re
from typing import Any, Optional
import zipfile

from schemas.khata import normalize_khata_phone, today_ist
from .templates import VALID_STEPS, get_template_headers, is_example_row

MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_PDF_PAGES = 300
MAX_PDF_CHARS = 5_000_000
MAX_ROWS = 20000
MAX_XLSX_COLS = 40
MAX_XLSX_ROWS_READ = MAX_ROWS + 10
MAX_XLSX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024
MAX_BILL_SPAN = 40
MAX_DP_WORK = 25_000_000
MAX_MONEY = Decimal("9999999999.99")
MAX_INT_QTY = 2_000_000_000

_TWO_PLACES = Decimal("0.01")
_ZERO = Decimal("0.00")

_MONTH_ABBR = {
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
    "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
}
_FULL_MONTHS = (
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
)

_AMT_RE = re.compile(r"^\d{1,3}(?:,\d{2,3})*\.\d{2}$")
_PHONE_10_RE = re.compile(r"^\d{10}$")
_PAGE_FOOTER_RE = re.compile(r"^Page\s+\d+\s+of\s+\d+$", re.IGNORECASE)
_MONTH_YEAR_RE = re.compile(r"^([A-Z][a-z]+)\s+(\d{4})$")
_MONTH_TOTAL_RE = re.compile(
    r"^(January|February|March|April|May|June|July|August|September|October|November|December)\s+Total\b",
    re.IGNORECASE,
)
_MONEY_STRIP_RE = re.compile(r"(?i)(?:₹|rs\.?|inr|,|\s|/-)")
_MONEY_FULL_RE = re.compile(r"^-?\d+(?:\.\d{1,2})?$")


class ParseError(ValueError):
    """Raised when an uploaded file cannot be parsed or fails validation."""


def _q2(val: Decimal) -> Decimal:
    return val.quantize(_TWO_PLACES, rounding=ROUND_HALF_UP)


def _money_str(val: Decimal) -> str:
    return str(_q2(val))


def _format_problems(problems: list[tuple[str, str]]) -> tuple[Optional[str], list[dict[str, str]]]:
    if not problems:
        return None, []
    return "; ".join(msg for _, msg in problems), [
        {"code": code, "message": msg} for code, msg in problems
    ]


def _parse_money(raw: Any, allow_negative: bool = False, default: Optional[Decimal] = None) -> Decimal:
    """Parse money text into a 2-decimal Decimal within database column limits."""
    if raw is None:
        if default is not None:
            return default
        raise ParseError("Missing money value.")
    if isinstance(raw, bool):
        raise ParseError("Invalid money value.")
    if isinstance(raw, Decimal):
        dec = raw
    elif isinstance(raw, (int, float)):
        if isinstance(raw, float) and (raw != raw or raw in (float("inf"), float("-inf"))):
            raise ParseError("Invalid money value.")
        dec = Decimal(str(raw))
    else:
        s = str(raw).strip()
        if not s or s == "-":
            if default is not None:
                return default
            raise ParseError("Missing money value.")
        cleaned = _MONEY_STRIP_RE.sub("", s)
        if not _MONEY_FULL_RE.fullmatch(cleaned):
            raise ParseError(f"Invalid money value: {s}")
        try:
            dec = Decimal(cleaned)
        except (InvalidOperation, ValueError):
            raise ParseError(f"Invalid money value: {s}")

    if not dec.is_finite():
        raise ParseError("Invalid money value.")
    if not allow_negative and dec < _ZERO:
        raise ParseError(f"Negative money value is not allowed: {dec}")
    if dec > MAX_MONEY or dec < -MAX_MONEY:
        raise ParseError("Amount exceeds database limit.")
    return _q2(dec)


def _try_parse_money(
    raw: Any,
    allow_negative: bool = False,
    default: Optional[Decimal] = None,
    row_num: Optional[int] = None,
) -> tuple[Decimal, Optional[str]]:
    """Parse money safely and return (value, problem_message_or_none)."""
    try:
        return _parse_money(raw, allow_negative=allow_negative, default=default), None
    except ParseError as exc:
        msg = f"Row {row_num}: {exc}" if row_num is not None else str(exc)
        return (default if default is not None else _ZERO), msg


def _parse_decimal(raw: Any, default: Optional[Decimal] = None) -> Decimal:
    """Parse a general Decimal number."""
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        if default is not None:
            return default
        raise ParseError("Missing number.")
    if isinstance(raw, bool):
        raise ParseError("Invalid number.")
    if isinstance(raw, Decimal):
        dec = raw
    elif isinstance(raw, (int, float)):
        if isinstance(raw, float) and (raw != raw or raw in (float("inf"), float("-inf"))):
            raise ParseError("Invalid number.")
        dec = Decimal(str(raw))
    else:
        s = str(raw).strip().replace(",", "")
        try:
            dec = Decimal(s)
        except (InvalidOperation, ValueError):
            raise ParseError(f"Invalid number: {raw}")
    if not dec.is_finite():
        raise ParseError("Invalid number.")
    if dec > MAX_MONEY or dec < -MAX_MONEY:
        raise ParseError("Number exceeds database limit.")
    return dec


def _try_parse_decimal(
    raw: Any,
    default: Optional[Decimal] = None,
    row_num: Optional[int] = None,
) -> tuple[Decimal, Optional[str]]:
    """Parse a Decimal safely and return (value, problem_message_or_none)."""
    try:
        return _parse_decimal(raw, default=default), None
    except ParseError as exc:
        msg = f"Row {row_num}: {exc}" if row_num is not None else str(exc)
        return (default if default is not None else Decimal("0")), msg


def _parse_day_first_date(raw: Any, excel_datemode: Optional[int] = None) -> Optional[date]:
    """Parse a date using day-first formats."""
    if raw is None:
        return None
    if isinstance(raw, datetime):
        return raw.date()
    if isinstance(raw, date):
        return raw
    if excel_datemode is not None and isinstance(raw, (int, float)):
        import xlrd
        try:
            return xlrd.xldate_as_datetime(raw, excel_datemode).date()
        except Exception:
            return None

    s = re.sub(r"\s+", " ", str(raw).strip())
    if not s or s == "-":
        return None

    for fmt in (
        "%d/%m/%Y",
        "%d-%m-%Y",
        "%d.%m.%Y",
        "%d/%m/%y",
        "%d-%m-%y",
        "%d %b %y",
        "%d %b %Y",
        "%d %B %Y",
        "%Y-%m-%d",
    ):
        try:
            return datetime.strptime(s, fmt).date()
        except ValueError:
            continue
    return None


def _clean_phone_raw(raw: Any) -> Optional[str]:
    """Convert raw Excel/PDF phone cell to clean string or None."""
    if raw is None:
        return None
    if isinstance(raw, (int, float)):
        if isinstance(raw, float) and raw.is_integer():
            s = str(int(raw))
        else:
            s = str(raw)
    else:
        s = str(raw).strip()
        if re.fullmatch(r"\d+\.0+", s):
            s = s.split(".", 1)[0]
    s = s.strip()
    return s or None


def _try_normalize_phone(raw: Any) -> tuple[Optional[str], Optional[str]]:
    """Return (normalized_phone, problem_message_or_none)."""
    cleaned = _clean_phone_raw(raw)
    if not cleaned:
        return None, None
    try:
        return normalize_khata_phone(cleaned), None
    except ValueError as exc:
        return None, str(exc)


def _norm_space(val: Any) -> str:
    if val is None:
        return ""
    return re.sub(r"\s+", " ", str(val).strip())


def _detect_file_type(data: bytes) -> str:
    """Detect file type from content bytes ('pdf', 'xlsx', 'xls')."""
    if not data or len(data) == 0:
        raise ParseError("File is empty.")
    if len(data) > MAX_FILE_BYTES:
        raise ParseError("File exceeds the 10 MB size limit.")

    if data.lstrip()[:5] == b"%PDF-" or b"%PDF-" in data[:1024]:
        return "pdf"

    if data[:4] == b"PK\x03\x04":
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                infos = zf.infolist()
                total_uncompressed = sum(max(0, info.file_size) for info in infos)
                if total_uncompressed > MAX_XLSX_UNCOMPRESSED_BYTES:
                    raise ParseError("Excel file uncompressed size exceeds 50 MB.")
                for info in infos:
                    if info.flag_bits & 0x1:
                        raise ParseError("This Excel file is password protected.")
                names = set(zf.namelist())
                if "[Content_Types].xml" not in names and not any(n.startswith("xl/") for n in names):
                    raise ParseError("File is not a valid Excel (.xlsx) workbook.")
        except zipfile.BadZipFile:
            raise ParseError("Excel file is broken or unreadable.")
        return "xlsx"

    if data[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
        if b"E\x00n\x00c\x00r\x00y\x00p\x00t\x00e\x00d\x00P\x00a\x00c\x00k\x00a\x00g\x00e" in data[:8192]:
            raise ParseError("This Excel file is password protected.")
        return "xls"

    raise ParseError("Unsupported or broken file. Upload a PDF or Excel file.")


def _open_pdf(data: bytes):
    """Open a PDF with pdfplumber and validate page limit and encryption."""
    import pdfplumber

    try:
        pdf = pdfplumber.open(io.BytesIO(data))
    except Exception as exc:
        msg = str(exc).lower()
        if "password" in msg or "encrypt" in msg:
            raise ParseError("This PDF is password protected. Remove the password and upload again.")
        raise ParseError("PDF file is broken or unreadable.")

    try:
        if hasattr(pdf, "doc") and getattr(pdf.doc, "is_extractable", True) is False:
            pdf.close()
            raise ParseError("This PDF is protected and cannot be read.")
        if len(pdf.pages) == 0:
            pdf.close()
            raise ParseError("PDF has no pages.")
        if len(pdf.pages) > MAX_PDF_PAGES:
            pdf.close()
            raise ParseError("PDF exceeds the 300 page limit.")
    except ParseError:
        raise
    except Exception as exc:
        pdf.close()
        if "password" in str(exc).lower():
            raise ParseError("This PDF is password protected.")
        raise ParseError("PDF file is broken or unreadable.")
    return pdf


def _extract_pdf_words(page, char_state: dict[str, int]) -> list[dict]:
    """Extract words from one PDF page and stop when text exceeds MAX_PDF_CHARS."""
    words = page.extract_words() or []
    char_state["chars"] += sum(len(w.get("text", "")) for w in words)
    if char_state["chars"] > MAX_PDF_CHARS:
        raise ParseError("PDF exceeds the 5,000,000 character limit.")
    return words


def _detect_pdf_kind(first_page_words: list[dict]) -> str:
    """Detect whether a PDF is 'customers', 'transactions', or 'unknown'."""
    text = " ".join(w["text"] for w in first_page_words)
    if "Account Statement" in text or ("Debit(-)" in text and "Credit(+)" in text) or "No. of Entries:" in text:
        return "transactions"
    if "Customer List Report" in text or ("You'll" in text and "Get" in text and "Give" in text) or "No. of Customers:" in text:
        return "customers"
    return "unknown"


def _is_footer_line(txt: str) -> bool:
    if _PAGE_FOOTER_RE.match(txt):
        return True
    if txt.startswith("Help:") or "Start Using" in txt or txt == "T&C Apply" or txt.startswith("Report Generated"):
        return True
    return False


def _group_words_by_top(words: list[dict]) -> list[tuple[int, list[dict]]]:
    if not words:
        return []
    sorted_words = sorted(words, key=lambda x: (x["top"], x["x0"]))
    groups: list[tuple[float, list[dict]]] = []
    for w in sorted_words:
        if groups and abs(w["top"] - groups[-1][0]) <= 2.5:
            groups[-1][1].append(w)
        else:
            groups.append((w["top"], [w]))
    return [(round(top), sorted(lw, key=lambda x: x["x0"])) for top, lw in groups]


def _extract_customers_pdf_summary(lines: list[tuple[int, list[dict]]], col_header_top: Optional[int]) -> dict:
    limit_top = col_header_top if col_header_top is not None else 260
    summary_lines = [(t, lw) for t, lw in lines if t < limit_top]

    expected_count: Optional[int] = None
    get_header_x: Optional[float] = None
    give_header_x: Optional[float] = None
    header_top: Optional[int] = None

    for t, lw in summary_lines:
        txt = " ".join(w["text"] for w in lw)
        m = re.search(r"No\.\s*of\s*Customers:\s*(\d+)", txt)
        if m:
            expected_count = int(m.group(1))
        if "You'll" in txt and "Get" in txt and "Give" in txt:
            header_top = t
            for i, w in enumerate(lw):
                if w["text"] == "Get" and i > 0 and lw[i - 1]["text"] == "You'll":
                    get_header_x = lw[i - 1]["x0"]
                if w["text"] == "Give" and i > 0 and lw[i - 1]["text"] == "You'll":
                    give_header_x = lw[i - 1]["x0"]

    expected_get: Optional[Decimal] = None
    expected_give: Optional[Decimal] = None
    if header_top is not None and get_header_x is not None and give_header_x is not None:
        amt_tokens: list[tuple[float, Decimal]] = []
        for t, lw in summary_lines:
            if t <= header_top:
                continue
            if any("Customers:" in w["text"] for w in lw):
                break
            for w in lw:
                m = re.search(r"(\d{1,3}(?:,\d{2,3})*\.\d{2})", w["text"])
                if m:
                    amt, err = _try_parse_money(m.group(1))
                    if err is None:
                        amt_tokens.append((w["x0"], amt))
        if len(amt_tokens) >= 2:
            get_tok = min(amt_tokens, key=lambda x: abs(x[0] - get_header_x))
            give_tok = min(amt_tokens, key=lambda x: abs(x[0] - give_header_x))
            if get_tok is not give_tok:
                expected_get = get_tok[1]
                expected_give = give_tok[1]

    return {
        "count": expected_count,
        "get_total": expected_get,
        "give_total": expected_give,
    }


def _parse_customers_pdf(data: bytes) -> dict[str, Any]:
    with _open_pdf(data) as pdf:
        char_state = {"chars": 0}
        first_words = _extract_pdf_words(pdf.pages[0], char_state)
        kind = _detect_pdf_kind(first_words)
        if kind == "transactions":
            raise ParseError("This looks like a Transactions PDF. Upload it in the transactions step.")
        if kind != "customers":
            raise ParseError("Unrecognized PDF layout. Upload the Customers PDF or sample Excel file.")

        out: list[dict[str, Any]] = []
        warnings: list[str] = []
        unassigned_name_words = 0
        last_get: Optional[float] = None
        last_give: Optional[float] = None
        shop_lines: set[str] = set()
        expected_summary: dict[str, Any] = {}

        for pi, page in enumerate(pdf.pages):
            words = first_words if pi == 0 else _extract_pdf_words(page, char_state)
            lines = _group_words_by_top(words)

            col_header_top: Optional[int] = None
            grand_total_top: Optional[int] = None
            header_tops: set[int] = set()

            for t, lw in lines:
                txt = " ".join(w["text"] for w in lw)
                if "Name" in txt and ("You'll" in txt or "Get" in txt or "Give" in txt):
                    col_header_top = t
                    header_tops.add(t)
                    for w in lw:
                        if w["text"] == "Get":
                            last_get = w["x1"]
                        elif w["text"] == "Give":
                            last_give = w["x1"]
                elif _is_footer_line(txt) or txt in ("Collection", "Date", "Collection Date"):
                    header_tops.add(t)
                elif txt.startswith("Grand Total"):
                    grand_total_top = t
                    header_tops.add(t)

            if pi == 0:
                for t, lw in lines:
                    txt = " ".join(w["text"] for w in lw)
                    if "Customer List Report" in txt:
                        break
                    if t < 80 and txt:
                        shop_lines.add(txt)
                expected_summary = _extract_customers_pdf_summary(lines, col_header_top)

            if pi == 0:
                top_min = (col_header_top + 6) if col_header_top is not None else 200
            else:
                top_min = (col_header_top + 6) if col_header_top is not None else 55

            # Filter out subheaders ("Collection", "Date") right around the column header.
            for t, lw in lines:
                txt = " ".join(w["text"] for w in lw)
                if col_header_top is not None and abs(t - col_header_top) <= 15:
                    if txt in ("Collection", "Date") or ("Name" in txt and "Details" in txt):
                        header_tops.add(t)
                if txt in shop_lines and t < 80:
                    header_tops.add(t)
                if grand_total_top is not None and t >= grand_total_top:
                    header_tops.add(t)

            top_max = (grand_total_top - 2) if grand_total_top is not None else 780

            body = [
                w for w in words
                if top_min < w["top"] < top_max and round(w["top"]) not in header_tops
            ]
            anchors = [w for w in body if _AMT_RE.match(w["text"]) and w["x0"] > 320]
            anchors.sort(key=lambda w: w["top"])
            if not anchors:
                continue

            page_rows: list[dict[str, Any]] = []
            for a in anchors:
                side = "GET"
                if last_get is not None and last_give is not None:
                    side = "GET" if abs(a["x1"] - last_get) <= abs(a["x1"] - last_give) else "GIVE"
                amt, amt_err = _try_parse_money(a["text"], allow_negative=False, default=_ZERO)
                page_rows.append({
                    "page": pi + 1,
                    "top": a["top"],
                    "amount": amt,
                    "amt_err": amt_err,
                    "side": side,
                    "name_words": [],
                    "phone": None,
                })

            tops = [r["top"] for r in page_rows]

            def _nearest(t: float) -> tuple[int, float]:
                best = min(range(len(tops)), key=lambda k: (abs(tops[k] - t), k))
                return best, abs(tops[best] - t)

            anchor_ids = {id(a) for a in anchors}
            for w in body:
                if id(w) in anchor_ids:
                    continue
                if _PHONE_10_RE.match(w["text"]) and 130 <= w["x0"] < 170:
                    k, _ = _nearest(w["top"])
                    norm_p, _ = _try_normalize_phone(w["text"])
                    page_rows[k]["phone"] = norm_p
                elif 30 <= w["x0"] < 140 and not _AMT_RE.match(w["text"]):
                    k, dist = _nearest(w["top"])
                    if dist > 45:
                        unassigned_name_words += 1
                    else:
                        page_rows[k]["name_words"].append((round(w["top"]), w["x0"], w["text"]))

            for r in page_rows:
                name = " ".join(t for _, _, t in sorted(r.pop("name_words")))
                name = re.sub(r"\s+", " ", name).strip()
                r["name"] = name
                out.append(r)
                if len(out) > MAX_ROWS:
                    raise ParseError("File exceeds the 20,000 row limit.")

        if not out:
            raise ParseError("No customer rows found in PDF.")

        if unassigned_name_words > 0:
            warnings.append(f"{unassigned_name_words} name words could not be matched to a row.")

        get_total = sum((r["amount"] for r in out if r["side"] == "GET"), _ZERO)
        give_total = sum((r["amount"] for r in out if r["side"] == "GIVE"), _ZERO)

        exp_count = expected_summary.get("count")
        exp_get = expected_summary.get("get_total")
        exp_give = expected_summary.get("give_total")
        if exp_count is None or exp_get is None or exp_give is None:
            warnings.append("Page 1 summary could not be read; totals were not checked.")
        if exp_count is not None and exp_count != len(out):
            raise ParseError(
                f"Page 1 summary says {exp_count} customers, but parsed {len(out)} rows."
            )
        if exp_get is not None and exp_get != get_total:
            raise ParseError(
                f"Page 1 summary You'll Get ({exp_get}) does not match parsed total ({get_total})."
            )
        if exp_give is not None and exp_give != give_total:
            raise ParseError(
                f"Page 1 summary You'll Give ({exp_give}) does not match parsed total ({give_total})."
            )

        rows = []
        with_phone = 0
        for idx, r in enumerate(out, start=1):
            if r["phone"]:
                with_phone += 1
            problems: list[tuple[str, str]] = []
            if not r["name"]:
                problems.append(("name", "Missing customer name."))
            if r.get("amt_err"):
                problems.append(("amount", f"Row {idx}: {r['amt_err']}"))
            prob_str, prob_list = _format_problems(problems)
            rows.append({
                "rowIndex": idx,
                "rowKey": f"c-{idx}",
                "name": r["name"],
                "phone": r["phone"],
                "amount": _money_str(r["amount"]),
                "side": r["side"],
                "problem": prob_str,
                "problems": prob_list,
            })

        return {
            "format": "pdf",
            "rows": rows,
            "totals": {
                "count": len(rows),
                "withPhone": with_phone,
                "withoutPhone": len(rows) - with_phone,
                "youGetTotal": _money_str(get_total),
                "youGiveTotal": _money_str(give_total),
            },
            "warnings": warnings,
        }


def _extract_transactions_pdf_summary(lines: list[tuple[int, list[dict]]], col_header_top: Optional[int]) -> dict:
    limit_top = col_header_top if col_header_top is not None else 100
    expected_count: Optional[int] = None
    expected_debit: Optional[Decimal] = None
    expected_credit: Optional[Decimal] = None

    for t, lw in lines:
        if t >= limit_top:
            break
        txt = " ".join(w["text"] for w in lw)
        m_cnt = re.search(r"No\.\s*of\s*Entries:\s*(\d+)", txt)
        if m_cnt:
            expected_count = int(m_cnt.group(1))
        m_deb = re.search(r"Total\s+Debit\(-\)\s*[^\d]*(\d{1,3}(?:,\d{2,3})*\.\d{2})", txt)
        if m_deb:
            amt, err = _try_parse_money(m_deb.group(1))
            if err is None:
                expected_debit = amt
        m_crd = re.search(r"Total\s+Credit\(\+\)\s*[^\d]*(\d{1,3}(?:,\d{2,3})*\.\d{2})", txt)
        if m_crd:
            amt, err = _try_parse_money(m_crd.group(1))
            if err is None:
                expected_credit = amt

    return {
        "count": expected_count,
        "debit_total": expected_debit,
        "credit_total": expected_credit,
    }


def _parse_transactions_pdf(data: bytes) -> dict[str, Any]:
    with _open_pdf(data) as pdf:
        char_state = {"chars": 0}
        first_words = _extract_pdf_words(pdf.pages[0], char_state)
        kind = _detect_pdf_kind(first_words)
        if kind == "customers":
            raise ParseError("This looks like a Customers PDF. Upload it in the customers step.")
        if kind != "transactions":
            raise ParseError("Unrecognized PDF layout. Upload the Transactions PDF or sample Excel file.")

        parsed_rows: list[dict[str, Any]] = []
        warnings: list[str] = []
        month: Optional[int] = None
        year: Optional[int] = None
        last_debit_x1: Optional[float] = None
        last_credit_x1: Optional[float] = None
        shop_lines: set[str] = set()
        expected_summary: dict[str, Any] = {}

        for pi, page in enumerate(pdf.pages):
            words = first_words if pi == 0 else _extract_pdf_words(page, char_state)
            lines = _group_words_by_top(words)

            col_header_top: Optional[int] = None
            for t, lw in lines:
                txt = " ".join(w["text"] for w in lw)
                if "Debit(-)" in txt or "Credit(+)" in txt:
                    if "Date" in txt and "Name" in txt:
                        col_header_top = t
                    for w in lw:
                        if w["text"] == "Debit(-)":
                            last_debit_x1 = w["x1"]
                        elif w["text"] == "Credit(+)":
                            last_credit_x1 = w["x1"]

            if pi == 0:
                for t, lw in lines:
                    txt = " ".join(w["text"] for w in lw)
                    if "Account Statement" in txt:
                        break
                    if t < 80 and txt:
                        shop_lines.add(txt)
                expected_summary = _extract_transactions_pdf_summary(lines, col_header_top)

            top_min = (col_header_top + 4) if col_header_top is not None else (95 if pi == 0 else 40)

            body_lines: list[tuple[int, list[dict], Optional[int], Optional[int]]] = []
            for t, lw in lines:
                txt = " ".join(w["text"] for w in lw)
                m_my = _MONTH_YEAR_RE.match(txt)
                if m_my and m_my.group(1)[:3].lower() in _MONTH_ABBR:
                    if t > top_min and t < 780:
                        month = _MONTH_ABBR[m_my.group(1)[:3].lower()]
                        year = int(m_my.group(2))
                    continue

                if t <= top_min or t > 780:
                    continue
                if _is_footer_line(txt) or _MONTH_TOTAL_RE.match(txt) or txt.startswith("Grand Total"):
                    continue
                if txt in shop_lines and t < 80:
                    continue
                if "Debit(-)" in txt and "Credit(+)" in txt:
                    continue
                body_lines.append((t, lw, month, year))

            page_rows: list[dict[str, Any]] = []
            for t, lw, row_month, row_year in body_lines:
                day_toks = [w for w in lw if w["x0"] < 50 and re.match(r"^\d{2}$", w["text"])]
                if not day_toks:
                    continue
                amts = [w for w in lw if _AMT_RE.match(w["text"]) and w["x0"] > 300]
                if not amts:
                    continue
                a = amts[-1]
                amount, amt_err = _try_parse_money(a["text"], allow_negative=False, default=_ZERO)
                side = "GAVE"
                if last_debit_x1 is not None and last_credit_x1 is not None:
                    side = "GAVE" if abs(a["x1"] - last_debit_x1) <= abs(a["x1"] - last_credit_x1) else "GOT"

                # Check if month abbreviation appears on the row too.
                mon_toks = [w for w in lw if 45 <= w["x0"] < 80 and w["text"][:3].lower() in _MONTH_ABBR]
                eff_month = _MONTH_ABBR[mon_toks[0]["text"][:3].lower()] if mon_toks else row_month
                page_rows.append({
                    "top": t,
                    "day": int(day_toks[0]["text"]),
                    "month": eff_month,
                    "year": row_year,
                    "side": side,
                    "amount": amount,
                    "amt_err": amt_err,
                    "name_w": [],
                    "det_w": [],
                    "page": pi + 1,
                })

            if not page_rows:
                continue

            tops = [r["top"] for r in page_rows]
            for t, lw, _m, _y in body_lines:
                for w in lw:
                    if w["x0"] < 50 or (_AMT_RE.match(w["text"]) and w["x0"] > 300):
                        continue
                    k = min(range(len(tops)), key=lambda j: (abs(tops[j] - t), j))
                    if abs(tops[k] - t) > 20:
                        continue
                    if 100 <= w["x0"] < 232:
                        page_rows[k]["name_w"].append((t, w["x0"], w["text"]))
                    elif 232 <= w["x0"] < 395:
                        page_rows[k]["det_w"].append((t, w["x0"], w["text"]))

            for r in page_rows:
                if r["month"] is None or r["year"] is None:
                    raise ParseError("Transaction row found without a month heading.")
                try:
                    entry_date = date(r["year"], r["month"], r["day"])
                except ValueError:
                    raise ParseError(f"Invalid date in PDF on page {r['page']}.")
                name = re.sub(r"\s+", " ", " ".join(t for _, _, t in sorted(r["name_w"]))).strip()
                note = re.sub(r"\s+", " ", " ".join(t for _, _, t in sorted(r["det_w"]))).strip() or None
                parsed_rows.append({
                    "date": entry_date.isoformat(),
                    "date_obj": entry_date,
                    "name": name,
                    "phone": None,
                    "side": r["side"],
                    "amount": r["amount"],
                    "amt_err": r.get("amt_err"),
                    "note": note,
                })
                if len(parsed_rows) > MAX_ROWS:
                    raise ParseError("File exceeds the 20,000 row limit.")

        if not parsed_rows:
            raise ParseError("No transaction rows found in PDF.")

        gave_total = sum((r["amount"] for r in parsed_rows if r["side"] == "GAVE"), _ZERO)
        got_total = sum((r["amount"] for r in parsed_rows if r["side"] == "GOT"), _ZERO)

        exp_count = expected_summary.get("count")
        exp_debit = expected_summary.get("debit_total")
        exp_credit = expected_summary.get("credit_total")
        if exp_count is None or exp_debit is None or exp_credit is None:
            warnings.append("Page 1 summary could not be read; totals were not checked.")
        if exp_count is not None and exp_count != len(parsed_rows):
            raise ParseError(
                f"Page 1 summary says {exp_count} entries, but parsed {len(parsed_rows)} rows."
            )
        if exp_debit is not None and exp_debit != gave_total:
            raise ParseError(
                f"Page 1 summary Total Debit ({exp_debit}) does not match parsed GAVE total ({gave_total})."
            )
        if exp_credit is not None and exp_credit != got_total:
            raise ParseError(
                f"Page 1 summary Total Credit ({exp_credit}) does not match parsed GOT total ({got_total})."
            )

        rows = []
        gave_count = 0
        got_count = 0
        ist_today = today_ist()
        for seq, r in enumerate(parsed_rows, start=1):
            if r["side"] == "GAVE":
                gave_count += 1
            else:
                got_count += 1
            problems: list[tuple[str, str]] = []
            if r["date_obj"] > ist_today:
                problems.append(("date", f"Row {seq}: date cannot be in the future."))
            if not r["name"]:
                problems.append(("name", "Missing customer name."))
            if r.get("amt_err"):
                problems.append(("amount", f"Row {seq}: {r['amt_err']}"))
            prob_str, prob_list = _format_problems(problems)
            rows.append({
                "rowIndex": seq,
                "rowKey": f"t-{seq}",
                "seq": seq,
                "date": r["date"],
                "name": r["name"],
                "phone": None,
                "side": r["side"],
                "amount": _money_str(r["amount"]),
                "note": r["note"],
                "problem": prob_str,
                "problems": prob_list,
            })

        return {
            "format": "pdf",
            "rows": rows,
            "totals": {
                "entries": len(rows),
                "gaveCount": gave_count,
                "gotCount": got_count,
                "gaveTotal": _money_str(gave_total),
                "gotTotal": _money_str(got_total),
                "firstDate": rows[0]["date"],
                "lastDate": rows[-1]["date"],
            },
            "warnings": warnings,
        }


def _open_xlsx(data: bytes):
    import openpyxl

    try:
        return openpyxl.load_workbook(io.BytesIO(data), data_only=True, read_only=True)
    except Exception as exc:
        msg = str(exc).lower()
        if "password" in msg or "encrypt" in msg:
            raise ParseError("This Excel file is password protected.")
        raise ParseError("Excel (.xlsx) file is broken or unreadable.")


def _open_xls(data: bytes):
    import xlrd

    try:
        return xlrd.open_workbook(file_contents=data)
    except xlrd.biffh.XLRDError as exc:
        msg = str(exc).lower()
        if "encrypt" in msg or "password" in msg:
            raise ParseError("This Excel file is password protected.")
        raise ParseError("Excel (.xls) file is broken or unreadable.")
    except Exception:
        raise ParseError("Excel (.xls) file is broken or unreadable.")


def _norm_headers(row_vals: tuple | list) -> list[str]:
    return [re.sub(r"\s+", " ", str(v or "").strip()).lower() for v in row_vals]


def _detect_excel_kind(sheet_names: list[str], first_row: list[str]) -> Optional[str]:
    """Identify which step an Excel workbook belongs to."""
    if "Sales Report" in sheet_names and "Sale Items" in sheet_names:
        return "sales_export"
    if "Inventory Summary" in sheet_names:
        return "stock_export"

    hdr = [h for h in first_row if h]
    if hdr[:5] == [
        "item name",
        "stock count",
        "current sale price",
        "stock value (sale price)",
        "stock value (purchase price)",
    ]:
        return "stock_export"
    if hdr[:5] == ["s.no", "date", "party name", "party phone no.", "inv no."]:
        return "sales_export"

    for step in VALID_STEPS:
        expected = [h.lower() for h in get_template_headers(step)]
        if hdr[: len(expected)] == expected:
            return f"{step}_template"
    return None


def _raise_wrong_excel_step(detected: Optional[str], expected_step: str) -> None:
    if detected is None:
        raise ParseError("Unrecognized Excel columns. Use the sample template or original export file.")
    actual_step = detected.split("_", 1)[0]
    if actual_step != expected_step:
        raise ParseError(f"This looks like a {actual_step} file. Upload it in the {actual_step} step.")


def _read_sheet_raw_rows_xlsx(ws) -> list[tuple[Any, ...]]:
    """Read non-empty rows from an xlsx sheet with dimension reset, col cap, and total row cap."""
    ws.reset_dimensions()
    rows_iter = ws.iter_rows(values_only=True, max_col=MAX_XLSX_COLS)
    rows: list[tuple[Any, ...]] = []
    read_count = 0
    for row in rows_iter:
        read_count += 1
        if read_count > MAX_XLSX_ROWS_READ:
            raise ParseError("File exceeds the 20,000 row limit.")
        if row is None or all(v is None or str(v).strip() == "" for v in row):
            continue
        rows.append(tuple(row))
    if not rows:
        raise ParseError("Excel sheet is empty.")
    return rows


def _read_first_sheet_rows_xlsx(wb) -> tuple[list[str], list[tuple[Any, ...]]]:
    ws = wb.worksheets[0]
    raw_rows = _read_sheet_raw_rows_xlsx(ws)
    header = _norm_headers(raw_rows[0])
    return header, raw_rows[1:]


def _parse_customers_template_xlsx(data: bytes) -> dict[str, Any]:
    wb = _open_xlsx(data)
    try:
        header, body = _read_first_sheet_rows_xlsx(wb)
        detected = _detect_excel_kind(wb.sheetnames, header)
        if detected != "customers_template":
            _raise_wrong_excel_step(detected, "customers")

        rows = []
        with_phone = 0
        skipped_examples = 0
        for row in body:
            if is_example_row("customers", row):
                skipped_examples += 1
                continue
            name = _norm_space(row[0] if len(row) > 0 else "")
            raw_phone = row[1] if len(row) > 1 else None
            phone, phone_err = _try_normalize_phone(raw_phone)
            if phone:
                with_phone += 1
            problems: list[tuple[str, str]] = []
            if not name:
                problems.append(("name", "Missing customer name."))
            if phone_err:
                problems.append(("phone", phone_err))
            idx = len(rows) + 1
            prob_str, prob_list = _format_problems(problems)
            rows.append({
                "rowIndex": idx,
                "rowKey": f"c-{idx}",
                "name": name,
                "phone": phone,
                "amount": None,
                "side": None,
                "problem": prob_str,
                "problems": prob_list,
            })
            if len(rows) > MAX_ROWS:
                raise ParseError("File exceeds the 20,000 row limit.")

        if not rows:
            if skipped_examples > 0:
                raise ParseError(
                    "The file has only the example rows. Fill in your own rows and upload it again."
                )
            raise ParseError("No customer rows found in Excel file.")

        return {
            "format": "template",
            "rows": rows,
            "totals": {
                "count": len(rows),
                "withPhone": with_phone,
                "withoutPhone": len(rows) - with_phone,
                "youGetTotal": None,
                "youGiveTotal": None,
            },
            "warnings": [],
        }
    finally:
        wb.close()


def _parse_stock_xlsx(data: bytes) -> dict[str, Any]:
    wb = _open_xlsx(data)
    try:
        header, body = _read_first_sheet_rows_xlsx(wb)
        detected = _detect_excel_kind(wb.sheetnames, header)
        if detected not in ("stock_export", "stock_template"):
            _raise_wrong_excel_step(detected, "stock")

        is_export = detected == "stock_export"
        rows = []
        warnings: list[str] = []
        seen_names: dict[str, int] = {}
        qty_zero = 0
        qty_sum = 0
        sale_val_sum = _ZERO
        purch_val_sum = _ZERO
        skipped_examples = 0

        for row in body:
            if not is_export and is_example_row("stock", row):
                skipped_examples += 1
                continue
            row_idx = len(rows) + 1
            name = _norm_space(row[0] if len(row) > 0 else "")
            raw_qty = row[1] if len(row) > 1 else 0
            raw_sale = row[2] if len(row) > 2 else 0
            raw_purch = row[4] if (is_export and len(row) > 4) else (row[3] if not is_export and len(row) > 3 else 0)

            problems: list[tuple[str, str]] = []
            if not name:
                problems.append(("product_name", f"Row {row_idx}: missing product name."))
            else:
                norm_name = name.lower()
                if norm_name in seen_names:
                    warnings.append(
                        f"Row {row_idx} ({name}): duplicate product name in file (first seen on row {seen_names[norm_name]})."
                    )
                else:
                    seen_names[norm_name] = row_idx

            qty_dec, qty_err = _try_parse_decimal(raw_qty, default=Decimal("0"), row_num=row_idx)
            if qty_err:
                problems.append(("amount", qty_err))
                qty_int = 0
            elif qty_dec < 0:
                problems.append(("amount", f"Row {row_idx}: quantity cannot be negative."))
                qty_int = 0
            elif qty_dec > MAX_INT_QTY:
                problems.append(("amount", f"Row {row_idx}: quantity exceeds database limit."))
                qty_int = 0
            else:
                qty_int = int(qty_dec.to_integral_value(rounding=ROUND_DOWN))
                if qty_dec != Decimal(qty_int):
                    warnings.append(
                        f"Row {row_idx} ({name or 'Unknown'}): quantity {qty_dec} rounded down to {qty_int}."
                    )

            sale_price, sale_err = _try_parse_money(raw_sale, allow_negative=False, default=_ZERO, row_num=row_idx)
            if sale_err:
                problems.append(("amount", sale_err))

            if is_export:
                purch_val, purch_err = _try_parse_money(raw_purch, allow_negative=False, default=_ZERO, row_num=row_idx)
                if purch_err:
                    problems.append(("amount", purch_err))
                if qty_dec > 0 and not qty_err:
                    purchase_price = _q2(purch_val / qty_dec)
                else:
                    purchase_price = _ZERO
            else:
                purchase_price, purch_err = _try_parse_money(raw_purch, allow_negative=False, default=_ZERO, row_num=row_idx)
                if purch_err:
                    problems.append(("amount", purch_err))
                purch_val = _q2(purchase_price * Decimal(qty_int))
                if purch_val > MAX_MONEY:
                    purch_val = MAX_MONEY

            if qty_int == 0:
                qty_zero += 1
            qty_sum += qty_int
            sale_val_sum += _q2(sale_price * Decimal(qty_int))
            purch_val_sum += purch_val

            prob_str, prob_list = _format_problems(problems)
            rows.append({
                "rowIndex": row_idx,
                "rowKey": f"s-{row_idx}",
                "name": name,
                "quantity": qty_int,
                "salePrice": _money_str(sale_price),
                "purchasePrice": _money_str(purchase_price),
                "problem": prob_str,
                "problems": prob_list,
            })
            if len(rows) > MAX_ROWS:
                raise ParseError("File exceeds the 20,000 row limit.")

        if not rows:
            if skipped_examples > 0:
                raise ParseError(
                    "The file has only the example rows. Fill in your own rows and upload it again."
                )
            raise ParseError("No stock items found in Excel file.")

        return {
            "format": "export" if is_export else "template",
            "rows": rows,
            "totals": {
                "count": len(rows),
                "qtyZero": qty_zero,
                "qtySum": qty_sum,
                "saleValueSum": _money_str(sale_val_sum),
                "purchaseValueSum": _money_str(purch_val_sum),
            },
            "warnings": warnings,
        }
    finally:
        wb.close()


def _parse_transactions_template_xlsx(data: bytes) -> dict[str, Any]:
    wb = _open_xlsx(data)
    try:
        header, body = _read_first_sheet_rows_xlsx(wb)
        detected = _detect_excel_kind(wb.sheetnames, header)
        if detected != "transactions_template":
            _raise_wrong_excel_step(detected, "transactions")

        rows = []
        gave_count = 0
        got_count = 0
        gave_total = _ZERO
        got_total = _ZERO
        ist_today = today_ist()
        skipped_examples = 0

        for row in body:
            if is_example_row("transactions", row):
                skipped_examples += 1
                continue
            seq = len(rows) + 1
            raw_date = row[0] if len(row) > 0 else None
            name = _norm_space(row[1] if len(row) > 1 else "")
            raw_phone = row[2] if len(row) > 2 else None
            raw_gave = row[3] if len(row) > 3 else None
            raw_got = row[4] if len(row) > 4 else None
            note = _norm_space(row[5] if len(row) > 5 else "") or None

            parsed_date = _parse_day_first_date(raw_date)
            phone, phone_err = _try_normalize_phone(raw_phone)
            gave_amt, gave_err = _try_parse_money(raw_gave, allow_negative=False, default=_ZERO, row_num=seq)
            got_amt, got_err = _try_parse_money(raw_got, allow_negative=False, default=_ZERO, row_num=seq)

            problems: list[tuple[str, str]] = []
            if parsed_date is None:
                problems.append(("date", f"Row {seq}: invalid or missing date."))
            elif parsed_date > ist_today:
                problems.append(("date", f"Row {seq}: date cannot be in the future."))
            if not name:
                problems.append(("name", f"Row {seq}: missing customer name."))
            if phone_err:
                problems.append(("phone", f"Row {seq}: {phone_err}"))
            if gave_err:
                problems.append(("amount", gave_err))
            if got_err:
                problems.append(("amount", got_err))

            if gave_amt > _ZERO and got_amt > _ZERO:
                problems.append(("amount", f"Row {seq}: fill either You gave or You got, not both."))
                side = "GAVE"
                amount = gave_amt
            elif gave_amt > _ZERO:
                side = "GAVE"
                amount = gave_amt
                gave_count += 1
                gave_total += amount
            elif got_amt > _ZERO:
                side = "GOT"
                amount = got_amt
                got_count += 1
                got_total += amount
            else:
                if not gave_err and not got_err:
                    problems.append(("amount", f"Row {seq}: amount must be greater than 0."))
                side = "GAVE"
                amount = _ZERO

            prob_str, prob_list = _format_problems(problems)
            rows.append({
                "rowIndex": seq,
                "rowKey": f"t-{seq}",
                "seq": seq,
                "date": parsed_date.isoformat() if parsed_date else None,
                "name": name,
                "phone": phone,
                "side": side,
                "amount": _money_str(amount),
                "note": note,
                "problem": prob_str,
                "problems": prob_list,
            })
            if len(rows) > MAX_ROWS:
                raise ParseError("File exceeds the 20,000 row limit.")

        if not rows:
            if skipped_examples > 0:
                raise ParseError(
                    "The file has only the example rows. Fill in your own rows and upload it again."
                )
            raise ParseError("No transaction rows found in Excel file.")

        dates = [r["date"] for r in rows if r["date"]]
        return {
            "format": "template",
            "rows": rows,
            "totals": {
                "entries": len(rows),
                "gaveCount": gave_count,
                "gotCount": got_count,
                "gaveTotal": _money_str(gave_total),
                "gotTotal": _money_str(got_total),
                "firstDate": min(dates) if dates else None,
                "lastDate": max(dates) if dates else None,
            },
            "warnings": [],
        }
    finally:
        wb.close()


def _to_paise(val: Decimal) -> int:
    return int((_q2(val) * 100).to_integral_value(rounding=ROUND_HALF_UP))


def _greedy_fallback_align(
    bills: list[dict[str, Any]],
    items: list[dict[str, Any]],
    max_span: int,
    status_override: Optional[str] = None,
) -> list[dict[str, Any]]:
    """Assign 1..max_span items per bill in linear time."""
    nb = len(bills)
    ni = len(items)
    idx = 0
    for bi, bill in enumerate(bills):
        rem = nb - bi - 1
        if ni >= nb:
            k_min = max(1, (ni - idx) - max_span * rem)
            k_max = min(max_span, (ni - idx) - rem)
            bill_tot = Decimal(bill["total"])
            best_take = k_min
            if k_min < k_max:
                running = sum((Decimal(it["amount"]) for it in items[idx : idx + k_min]), _ZERO)
                best_diff = abs(running - bill_tot)
                for take in range(k_min + 1, k_max + 1):
                    running += Decimal(items[idx + take - 1]["amount"])
                    if running == bill_tot:
                        best_take = take
                        break
                    diff = abs(running - bill_tot)
                    if diff < best_diff and running >= bill_tot:
                        best_diff = diff
                        best_take = take
                    if running > bill_tot and Decimal(items[idx + take - 1]["amount"]) > _ZERO:
                        break
            take = best_take
        else:
            take = 1 if idx < ni else 0
            if bi == nb - 1 and idx < ni:
                take = ni - idx
        seg = items[idx : idx + take]
        idx += take
        seg_sum = sum((Decimal(it["amount"]) for it in seg), _ZERO)
        bill_tot = Decimal(bill["total"])
        bill["items"] = [
            {
                "name": it["name"],
                "quantity": it["quantity"],
                "price": it["price"],
                "amount": it["amount"],
                "matchedBy": "LINE_ORDER",
                **({"_problem": it["_problem"]} if it.get("_problem") else {}),
            }
            for it in seg
        ]
        bill["itemSum"] = _money_str(seg_sum)
        bill["matchedBy"] = "LINE_ORDER"
        if status_override is not None:
            bill["matchStatus"] = status_override
        else:
            bill["matchStatus"] = "no_fit" if (not seg or seg_sum < bill_tot) else ("discount" if seg_sum > bill_tot else "ok")
    return bills


def align_items_to_bills(
    bills: list[dict[str, Any]],
    items: list[dict[str, Any]],
    max_span: int = MAX_BILL_SPAN,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Assign consecutive item lines to bills in sheet order via dynamic programming.

    Minimises (errors, total_discount), limiting each bill to at most `max_span` items.
    Marks each bill: 'ok', 'discount', 'no_fit', or 'ambiguous'.
    """
    nb = len(bills)
    ni = len(items)
    warnings: list[str] = []

    if nb == 0:
        return [], warnings

    # Degenerate fallbacks when 1..max_span items per bill is mathematically impossible.
    if ni < nb or ni > nb * max_span:
        warnings.append(
            f"Cannot assign 1 to {max_span} items per bill ({nb} bills, {ni} items); using best effort."
        )
        return _greedy_fallback_align(bills, items, max_span), warnings

    slack = ni - nb
    if nb * slack * max_span > MAX_DP_WORK:
        warnings.append(
            f"Too many bills and items ({nb} bills, {ni} items) for exact matching; marked ambiguous for review."
        )
        return _greedy_fallback_align(bills, items, max_span, status_override="ambiguous"), warnings

    bill_paise = [_to_paise(Decimal(b["total"])) for b in bills]
    item_paise = [_to_paise(Decimal(it["amount"])) for it in items]

    pre = [0] * (ni + 1)
    for idx, amt in enumerate(item_paise):
        pre[idx + 1] = pre[idx] + amt

    has_negative = any(amt < 0 for amt in item_paise)
    # Error weight dominates any possible sum of discounts.
    scale = max(1, sum(abs(x) for x in item_paise) + sum(abs(x) for x in bill_paise) + 1)

    # Fast beam search (width 16) provides a tight, guaranteed-valid upper bound.
    beam: dict[int, int] = {0: 0}
    for i in range(nb):
        rem = nb - 1 - i
        next_beam: dict[int, int] = {}
        t = bill_paise[i]
        for j, cur in beam.items():
            k_min = max(j + 1, ni - max_span * rem)
            k_max = min(j + max_span, ni - rem)
            if k_min > k_max:
                continue
            pre_j = pre[j]
            for k in range(k_min, k_max + 1):
                s = pre[k] - pre_j
                c = 0 if s == t else ((s - t) if s > t else scale)
                cand = cur + c
                prev = next_beam.get(k)
                if prev is None or cand < prev:
                    next_beam[k] = cand
                if not has_negative and s >= t and k > k_min and item_paise[k - 1] > 0:
                    break
        if len(next_beam) > 16:
            top_states = sorted(next_beam.items(), key=lambda kv: (kv[1], kv[0]))[:16]
            beam = dict(top_states)
        else:
            beam = next_beam

    ub_cost: Optional[int] = beam.get(ni)

    # Exact forward DP pruned by ub_cost.
    F: list[dict[int, int]] = [{} for _ in range(nb + 1)]
    F[0][0] = 0

    for i in range(nb):
        rem = nb - 1 - i
        t = bill_paise[i]
        fi = F[i]
        fi1 = F[i + 1]
        for j, cur in fi.items():
            if ub_cost is not None and cur > ub_cost:
                continue
            k_min = max(j + 1, ni - max_span * rem)
            k_max = min(j + max_span, ni - rem)
            pre_j = pre[j]
            for k in range(k_min, k_max + 1):
                s = pre[k] - pre_j
                c = 0 if s == t else ((s - t) if s > t else scale)
                cand = cur + c
                if ub_cost is not None and cand > ub_cost:
                    if not has_negative and s > t:
                        break
                    continue
                prev = fi1.get(k)
                if prev is None or cand < prev:
                    fi1[k] = cand

    best_cost = F[nb].get(ni)
    if best_cost is None:
        raise ParseError("Could not align sales items to bills.")

    # Backward pass: identify all segments lying on any optimal path.
    opt_states: set[int] = {ni}
    ways: list[list[tuple[int, int]]] = [[] for _ in range(nb)]
    adj: list[dict[int, list[int]]] = [{} for _ in range(nb)]

    for i in range(nb - 1, -1, -1):
        rem = nb - 1 - i
        fi = F[i]
        fi1 = F[i + 1]
        t = bill_paise[i]
        prev_opt: set[int] = set()
        sorted_opt = sorted(opt_states) if len(opt_states) <= max_span else None
        for j, cur in fi.items():
            k_min = max(j + 1, ni - max_span * rem)
            k_max = min(j + max_span, ni - rem)
            pre_j = pre[j]
            if sorted_opt is not None:
                for k in sorted_opt:
                    if k < k_min:
                        continue
                    if k > k_max:
                        break
                    s = pre[k] - pre_j
                    c = 0 if s == t else ((s - t) if s > t else scale)
                    if cur + c == fi1.get(k):
                        ways[i].append((j, k))
                        adj[i].setdefault(j, []).append(k)
                        prev_opt.add(j)
            else:
                for k in range(k_min, k_max + 1):
                    if k not in opt_states:
                        continue
                    s = pre[k] - pre_j
                    c = 0 if s == t else ((s - t) if s > t else scale)
                    if cur + c == fi1.get(k):
                        ways[i].append((j, k))
                        adj[i].setdefault(j, []).append(k)
                        prev_opt.add(j)
        opt_states = prev_opt

    # Trace one canonical optimal path forward.
    cur_j = 0
    for i, bill in enumerate(bills):
        next_ks = sorted(adj[i][cur_j])
        k = next_ks[0]
        seg = items[cur_j:k]
        seg_sum = sum((Decimal(it["amount"]) for it in seg), _ZERO)
        bill_tot = Decimal(bill["total"])

        distinct_ways = len(set(ways[i]))
        if seg_sum < bill_tot:
            match_status = "no_fit"
        elif distinct_ways > 1:
            match_status = "ambiguous"
        elif seg_sum > bill_tot:
            match_status = "discount"
        else:
            match_status = "ok"

        bill["items"] = [
            {
                "name": it["name"],
                "quantity": it["quantity"],
                "price": it["price"],
                "amount": it["amount"],
                "matchedBy": "LINE_ORDER",
                **({"_problem": it["_problem"]} if it.get("_problem") else {}),
            }
            for it in seg
        ]
        bill["itemSum"] = _money_str(seg_sum)
        bill["matchedBy"] = "LINE_ORDER"
        bill["matchStatus"] = match_status
        cur_j = k

    return bills, warnings


def _finalize_sales_result(fmt: str, bills: list[dict[str, Any]], warnings: list[str]) -> dict[str, Any]:
    bill_total = _ZERO
    received_total = _ZERO
    unpaid_total = _ZERO
    item_lines = 0
    item_sum = _ZERO
    counts = {"ok": 0, "discount": 0, "no_fit": 0, "ambiguous": 0}

    for b in bills:
        tot = Decimal(b["total"])
        rec = Decimal(b["received"])
        bal = Decimal(b["balance"])
        bill_total += tot
        received_total += rec
        unpaid_total += bal
        st = b.get("matchStatus") or "ok"
        counts[st] = counts.get(st, 0) + 1
        for it in b.get("items") or []:
            item_lines += 1
            item_sum += Decimal(it["amount"])

    return {
        "format": fmt,
        "rows": bills,
        "totals": {
            "bills": len(bills),
            "billTotal": _money_str(bill_total),
            "receivedTotal": _money_str(received_total),
            "unpaidTotal": _money_str(unpaid_total),
            "itemLines": item_lines,
            "itemSum": _money_str(item_sum),
            "okCount": counts["ok"],
            "discountCount": counts["discount"],
            "noFitCount": counts["no_fit"],
            "ambiguousCount": counts["ambiguous"],
        },
        "warnings": warnings,
    }


def _build_export_bill(
    idx: int,
    raw_date: Any,
    raw_party: Any,
    raw_phone: Any,
    raw_inv: Any,
    raw_status: Any,
    raw_total: Any,
    raw_received: Any,
    raw_bal: Any,
    datemode: Optional[int] = None,
    extra_problems: Optional[list[tuple[str, str]]] = None,
    ist_today: Optional[date] = None,
) -> dict[str, Any]:
    parsed_date = _parse_day_first_date(raw_date, excel_datemode=datemode)
    party = _norm_space(raw_party) or None
    phone, phone_err = _try_normalize_phone(raw_phone)
    inv_raw = str(raw_inv or "").strip()
    if re.fullmatch(r"\d+\.0+", inv_raw):
        inv_raw = inv_raw.split(".", 1)[0]
    bill_no = inv_raw or None

    raw_st = _norm_space(raw_status).upper()
    total, tot_err = _try_parse_money(raw_total, allow_negative=False, default=_ZERO, row_num=idx)
    received, rec_err = _try_parse_money(raw_received, allow_negative=False, default=_ZERO, row_num=idx)
    bal, bal_err = _try_parse_money(raw_bal, allow_negative=False, default=max(_ZERO, total - received), row_num=idx)

    if raw_st == "UNPAID":
        status = "UNPAID"
        payment_mode = None
    elif raw_st in ("ONLINE", "CASH", "UPI", "CARD"):
        payment_mode = raw_st
        status = "PARTIAL" if bal > _ZERO else "PAID"
    else:
        payment_mode = raw_st or None
        status = "PAID" if bal == _ZERO else ("PARTIAL" if received > _ZERO else "UNPAID")

    problems: list[tuple[str, str]] = list(extra_problems or [])
    if parsed_date is None:
        problems.append(("date", f"Row {idx}: invalid or missing bill date."))
    elif parsed_date > (ist_today or today_ist()):
        problems.append(("date", f"Row {idx}: date cannot be in the future."))
    if phone_err:
        problems.append(("phone", f"Row {idx}: {phone_err}"))
    for err in (tot_err, rec_err, bal_err):
        if err:
            problems.append(("amount", err))
    prob_str, prob_list = _format_problems(problems)

    return {
        "rowIndex": idx,
        "rowKey": f"b-{idx}",
        "billKey": f"b-{idx}",
        "seq": idx,
        "billNumber": bill_no,
        "saleDate": parsed_date.isoformat() if parsed_date else None,
        "customerName": party,
        "phone": phone,
        "total": _money_str(total),
        "received": _money_str(received),
        "balance": _money_str(bal),
        "paymentMode": payment_mode,
        "status": status,
        "items": [],
        "itemSum": "0.00",
        "matchedBy": "LINE_ORDER",
        "matchStatus": "ok",
        "problem": prob_str,
        "problems": prob_list,
    }


def _find_export_header_idx(rows: list[tuple[Any, ...]], required_col0: str) -> int:
    for idx, row in enumerate(rows):
        if row and _norm_space(row[0]).lower() == required_col0:
            return idx
    return 0


def _parse_sales_export_rows(sr_rows: list[tuple[Any, ...]], si_rows: list[tuple[Any, ...]], datemode: Optional[int] = None) -> dict[str, Any]:
    sr_hdr_idx = _find_export_header_idx(sr_rows, "s.no")
    bills: list[dict[str, Any]] = []
    sheet_totals: Optional[tuple[Decimal, Decimal, Decimal]] = None
    ist_today = today_ist()

    for r_pos, row in enumerate(sr_rows[sr_hdr_idx + 1 :], start=sr_hdr_idx + 2):
        if not row or all(v is None or str(v).strip() == "" for v in row):
            continue
        sno = _norm_space(row[0] if len(row) > 0 else "")
        if sno.lower() in ("total", "grand total"):
            sheet_tot = _parse_money(row[8] if len(row) > 8 else None, allow_negative=False, default=_ZERO)
            sheet_rec = _parse_money(row[9] if len(row) > 9 else None, allow_negative=False, default=_ZERO)
            sheet_bal = _parse_money(row[10] if len(row) > 10 else None, allow_negative=False, default=_ZERO)
            sheet_totals = (sheet_tot, sheet_rec, sheet_bal)
            continue

        extra_probs: list[tuple[str, str]] = []
        if not re.fullmatch(r"\d+(?:\.0+)?", sno):
            extra_probs.append(("invalid_sno", f"Row {len(bills) + 1}: invalid or missing S.No ({sno or 'blank'})."))

        bills.append(
            _build_export_bill(
                len(bills) + 1,
                row[1] if len(row) > 1 else None,
                row[2] if len(row) > 2 else None,
                row[3] if len(row) > 3 else None,
                row[4] if len(row) > 4 else None,
                row[7] if len(row) > 7 else None,
                row[8] if len(row) > 8 else None,
                row[9] if len(row) > 9 else None,
                row[10] if len(row) > 10 else None,
                datemode=datemode,
                extra_problems=extra_probs,
                ist_today=ist_today,
            )
        )
        if len(bills) > MAX_ROWS:
            raise ParseError("File exceeds the 20,000 row limit.")

    si_hdr_idx = _find_export_header_idx(si_rows, "s.no")
    items: list[dict[str, Any]] = []
    for r_pos, row in enumerate(si_rows[si_hdr_idx + 1 :], start=si_hdr_idx + 2):
        if not row or all(v is None or str(v).strip() == "" for v in row):
            continue
        sno = _norm_space(row[0] if len(row) > 0 else "")
        if sno.lower() in ("total", "grand total"):
            continue

        item_probs: list[str] = []
        if not re.fullmatch(r"\d+(?:\.0+)?", sno):
            item_probs.append(f"Sale Items row {r_pos}: invalid or missing S.No ({sno or 'blank'}).")

        qty, qty_err = _try_parse_decimal(row[3] if len(row) > 3 else 1, default=Decimal("1"), row_num=r_pos)
        price, price_err = _try_parse_money(row[5] if len(row) > 5 else 0, allow_negative=False, default=_ZERO, row_num=r_pos)
        amount, amt_err = _try_parse_money(row[8] if len(row) > 8 else 0, allow_negative=False, default=_ZERO, row_num=r_pos)
        for err in (qty_err, price_err, amt_err):
            if err:
                item_probs.append(err)

        items.append({
            "name": _norm_space(row[1] if len(row) > 1 else "") or "Item",
            "quantity": str(_q2(qty)),
            "price": _money_str(price),
            "amount": _money_str(amount),
            **({"_problem": "; ".join(item_probs)} if item_probs else {}),
        })
        if len(items) > MAX_ROWS:
            raise ParseError("File exceeds the 20,000 row limit.")

    if not bills:
        raise ParseError("No sales bills found in Excel file.")

    sum_total = sum((Decimal(b["total"]) for b in bills), _ZERO)
    sum_rec = sum((Decimal(b["received"]) for b in bills), _ZERO)
    sum_bal = sum((Decimal(b["balance"]) for b in bills), _ZERO)

    bills, warnings = align_items_to_bills(bills, items, max_span=MAX_BILL_SPAN)

    for b in bills:
        extra_item_probs: list[tuple[str, str]] = []
        for it in b.get("items") or []:
            it_prob = it.pop("_problem", None)
            if it_prob:
                extra_item_probs.append(("item", it_prob))
        if extra_item_probs:
            cur_probs = [(p["code"], p["message"]) for p in (b.get("problems") or [])]
            cur_probs.extend(extra_item_probs)
            b["problem"], b["problems"] = _format_problems(cur_probs)

    if sheet_totals is not None:
        exp_tot, exp_rec, exp_bal = sheet_totals
        if exp_tot != sum_total or exp_rec != sum_rec or exp_bal != sum_bal:
            raise ParseError(
                f"Total row ({exp_tot}, {exp_rec}, {exp_bal}) does not match parsed bills ({sum_total}, {sum_rec}, {sum_bal})."
            )
    else:
        warnings.append("Total row was not found in Sales Report; totals were not checked.")

    return _finalize_sales_result("export", bills, warnings)


def _parse_sales_xls(data: bytes) -> dict[str, Any]:
    book = _open_xls(data)
    sheet_names = book.sheet_names()
    first_ws = book.sheet_by_index(0)
    first_hdr = _norm_headers(
        first_ws.row_values(0, 0, min(first_ws.ncols, MAX_XLSX_COLS)) if first_ws.nrows > 0 else []
    )
    detected = _detect_excel_kind(sheet_names, first_hdr)
    if detected != "sales_export":
        _raise_wrong_excel_step(detected, "sales")

    sr = book.sheet_by_name("Sales Report")
    si = book.sheet_by_name("Sale Items")
    if sr.nrows > MAX_XLSX_ROWS_READ or si.nrows > MAX_XLSX_ROWS_READ:
        raise ParseError("File exceeds the 20,000 row limit.")
    sr_rows = [tuple(sr.row_values(r, 0, min(sr.ncols, MAX_XLSX_COLS))) for r in range(sr.nrows)]
    si_rows = [tuple(si.row_values(r, 0, min(si.ncols, MAX_XLSX_COLS))) for r in range(si.nrows)]
    return _parse_sales_export_rows(sr_rows, si_rows, datemode=book.datemode)


def _parse_sales_xlsx(data: bytes) -> dict[str, Any]:
    wb = _open_xlsx(data)
    try:
        sheet_names = wb.sheetnames
        first_ws = wb.worksheets[0]
        first_rows = _read_sheet_raw_rows_xlsx(first_ws)
        first_hdr = _norm_headers(first_rows[0])
        detected = _detect_excel_kind(sheet_names, first_hdr)

        if detected == "sales_export":
            sr_rows = _read_sheet_raw_rows_xlsx(wb["Sales Report"])
            si_rows = _read_sheet_raw_rows_xlsx(wb["Sale Items"])
            return _parse_sales_export_rows(sr_rows, si_rows)

        if detected != "sales_template":
            _raise_wrong_excel_step(detected, "sales")

        body = first_rows[1:]
        bills_map: dict[Any, dict[str, Any]] = {}
        bills_order: list[Any] = []
        total_item_rows = 0
        ist_today = today_ist()
        skipped_examples = 0

        for row in body:
            if is_example_row("sales", row):
                skipped_examples += 1
                continue
            total_item_rows += 1
            if total_item_rows > MAX_ROWS:
                raise ParseError("File exceeds the 20,000 row limit.")

            bill_no_raw = _norm_space(row[0] if len(row) > 0 else "")
            if re.fullmatch(r"\d+\.0+", bill_no_raw):
                bill_no_raw = bill_no_raw.split(".", 1)[0]
            raw_date = row[1] if len(row) > 1 else None
            cust_name = _norm_space(row[2] if len(row) > 2 else "") or None
            raw_phone = row[3] if len(row) > 3 else None
            item_name = _norm_space(row[4] if len(row) > 4 else "")

            parsed_date = _parse_day_first_date(raw_date)
            phone, phone_err = _try_normalize_phone(raw_phone)

            qty, qty_err = _try_parse_decimal(row[5] if len(row) > 5 else 1, default=Decimal("1"), row_num=total_item_rows)
            price, price_err = _try_parse_money(row[6] if len(row) > 6 else 0, allow_negative=False, default=_ZERO, row_num=total_item_rows)

            has_bill_tot = len(row) > 7 and row[7] is not None and str(row[7]).strip() not in ("", "-")
            if has_bill_tot:
                bill_tot, bill_tot_err = _try_parse_money(row[7], allow_negative=False, default=None, row_num=total_item_rows)
            else:
                bill_tot, bill_tot_err = None, None

            has_received = len(row) > 8 and row[8] is not None and str(row[8]).strip() not in ("", "-")
            if has_received:
                received, rec_err = _try_parse_money(row[8], allow_negative=False, default=_ZERO, row_num=total_item_rows)
            else:
                received, rec_err = _ZERO, None

            pay_mode = _norm_space(row[9] if len(row) > 9 else "").upper() or None

            row_problems: list[tuple[str, str]] = []
            if parsed_date is None:
                row_problems.append(("date", f"Row {total_item_rows}: invalid or missing bill date."))
            elif parsed_date > ist_today:
                row_problems.append(("date", f"Row {total_item_rows}: date cannot be in the future."))
            if phone_err:
                row_problems.append(("phone", f"Row {total_item_rows}: {phone_err}"))
            if not item_name:
                row_problems.append(("item", f"Row {total_item_rows}: missing item name."))
            for err in (qty_err, price_err, bill_tot_err, rec_err):
                if err:
                    row_problems.append(("amount", err))

            if bill_no_raw:
                date_key = parsed_date.isoformat() if parsed_date else f"missing:{total_item_rows}"
                cust_key = (_norm_space(cust_name).lower(), phone or "")
                group_key: Any = ("bno", bill_no_raw, date_key, cust_key)
            else:
                group_key = ("row", total_item_rows)

            if group_key not in bills_map:
                idx = len(bills_order) + 1
                bills_map[group_key] = {
                    "rowIndex": idx,
                    "rowKey": f"b-{idx}",
                    "billKey": f"b-{idx}",
                    "seq": idx,
                    "billNumber": bill_no_raw or None,
                    "saleDate": parsed_date.isoformat() if parsed_date else None,
                    "customerName": cust_name,
                    "phone": phone,
                    "_explicitTotal": bill_tot,
                    "_explicitReceived": received if has_received else None,
                    "_problems": list(row_problems),
                    "total": _money_str(bill_tot) if bill_tot is not None else "0.00",
                    "received": _money_str(received),
                    "balance": "0.00",
                    "paymentMode": pay_mode,
                    "status": "UNPAID",
                    "items": [],
                    "itemSum": "0.00",
                    "matchedBy": "FILE",
                    "matchStatus": "ok",
                    "problem": None,
                    "problems": [],
                }
                bills_order.append(group_key)
            else:
                existing_bill = bills_map[group_key]
                existing_bill["_problems"].extend(row_problems)
                if bill_tot is not None:
                    if existing_bill["_explicitTotal"] is None:
                        existing_bill["_explicitTotal"] = bill_tot
                    elif bill_tot != existing_bill["_explicitTotal"]:
                        existing_bill["_problems"].append(
                            ("bill_mismatch", f"Bill {bill_no_raw}: rows have different Bill total values.")
                        )
                if has_received:
                    if existing_bill["_explicitReceived"] is None:
                        existing_bill["_explicitReceived"] = received
                        existing_bill["received"] = _money_str(received)
                    elif received != existing_bill["_explicitReceived"]:
                        existing_bill["_problems"].append(
                            ("bill_mismatch", f"Bill {bill_no_raw}: rows have different Received values.")
                        )

            line_amt = _q2(qty * price)
            bills_map[group_key]["items"].append({
                "name": item_name or "Item",
                "quantity": str(_q2(qty)),
                "price": _money_str(price),
                "amount": _money_str(line_amt),
                "matchedBy": "FILE",
            })

        if not bills_order:
            if skipped_examples > 0:
                raise ParseError(
                    "The file has only the example rows. Fill in your own rows and upload it again."
                )
            raise ParseError("No sales rows found in Excel file.")

        bills = [bills_map[k] for k in bills_order]
        for b in bills:
            explicit_tot = b.pop("_explicitTotal", None)
            b.pop("_explicitReceived", None)
            raw_probs = b.pop("_problems", [])
            # Deduplicate identical problem pairs while preserving order.
            dedup_probs = list(dict.fromkeys(raw_probs))
            b["problem"], b["problems"] = _format_problems(dedup_probs)

            item_sum = sum((Decimal(it["amount"]) for it in b["items"]), _ZERO)
            tot = explicit_tot if explicit_tot is not None else item_sum
            rec = Decimal(b["received"])
            bal = max(_ZERO, tot - rec)
            b["total"] = _money_str(tot)
            b["balance"] = _money_str(bal)
            b["status"] = "PAID" if bal == _ZERO else ("PARTIAL" if rec > _ZERO else "UNPAID")
            b["itemSum"] = _money_str(item_sum)
            if item_sum < tot:
                b["matchStatus"] = "no_fit"
            elif item_sum > tot:
                b["matchStatus"] = "discount"
            else:
                b["matchStatus"] = "ok"

        return _finalize_sales_result("template", bills, [])
    finally:
        wb.close()


def parse_step_file(step: str, data: bytes) -> dict[str, Any]:
    """Parse an uploaded file for the given migration step."""
    if step not in VALID_STEPS:
        raise ParseError(f"Unknown migration step: {step}")

    kind = _detect_file_type(data)

    if step == "customers":
        if kind == "pdf":
            return _parse_customers_pdf(data)
        if kind == "xlsx":
            return _parse_customers_template_xlsx(data)
        if kind == "xls":
            # Check if it's actually a sales export uploaded in wrong step.
            book = _open_xls(data)
            first_ws = book.sheet_by_index(0)
            first_hdr = _norm_headers(first_ws.row_values(0, 0, min(first_ws.ncols, MAX_XLSX_COLS)) if first_ws.nrows > 0 else [])
            _raise_wrong_excel_step(_detect_excel_kind(book.sheet_names(), first_hdr), "customers")

    if step == "stock":
        if kind == "pdf":
            with _open_pdf(data) as pdf:
                pdf_kind = _detect_pdf_kind(_extract_pdf_words(pdf.pages[0], {"chars": 0}))
            if pdf_kind in ("customers", "transactions"):
                raise ParseError(f"This is a {pdf_kind} PDF. Upload an Excel (.xlsx) file for stock.")
            raise ParseError("Stock step expects an Excel (.xlsx) file, not a PDF.")
        if kind == "xlsx":
            return _parse_stock_xlsx(data)
        if kind == "xls":
            book = _open_xls(data)
            first_ws = book.sheet_by_index(0)
            first_hdr = _norm_headers(first_ws.row_values(0, 0, min(first_ws.ncols, MAX_XLSX_COLS)) if first_ws.nrows > 0 else [])
            _raise_wrong_excel_step(_detect_excel_kind(book.sheet_names(), first_hdr), "stock")

    if step == "sales":
        if kind == "pdf":
            with _open_pdf(data) as pdf:
                pdf_kind = _detect_pdf_kind(_extract_pdf_words(pdf.pages[0], {"chars": 0}))
            if pdf_kind in ("customers", "transactions"):
                raise ParseError(f"This is a {pdf_kind} PDF. Upload an Excel file for sales.")
            raise ParseError("Sales step expects an Excel (.xls or .xlsx) file, not a PDF.")
        if kind == "xls":
            return _parse_sales_xls(data)
        if kind == "xlsx":
            return _parse_sales_xlsx(data)

    if step == "transactions":
        if kind == "pdf":
            return _parse_transactions_pdf(data)
        if kind == "xlsx":
            return _parse_transactions_template_xlsx(data)
        if kind == "xls":
            book = _open_xls(data)
            first_ws = book.sheet_by_index(0)
            first_hdr = _norm_headers(first_ws.row_values(0, 0, min(first_ws.ncols, MAX_XLSX_COLS)) if first_ws.nrows > 0 else [])
            _raise_wrong_excel_step(_detect_excel_kind(book.sheet_names(), first_hdr), "transactions")

    raise ParseError(f"Unsupported file type for {step}.")
