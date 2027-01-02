"""PNG image of a bill, made on the server.

It is used for bills that the phone saved offline and then synced.
The design is a copy of the mobile bill: expo/src/services/invoicePdf.js.
Change both files together. All sizes below are the CSS pixels of that file.

load_bill_image_data reads the database. fetch_bill_images reads the object storage.
render_bill_png uses no database and no network. Call it with asyncio.to_thread.
"""

import asyncio
import base64
import io
import logging
import re
import threading
import time
import unicodedata
from dataclasses import dataclass, field, replace
from datetime import date
from functools import lru_cache
from pathlib import Path
from typing import Optional
from uuid import UUID

from PIL import Image, ImageDraw, ImageFont, ImageOps, features
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.orm import selectinload

from core import storage
from core.aadhaar_crypto import decrypt_aadhaar
from core.bill_gst import detect_invoice_type, included_gst
from core.gym_settings_defaults import effective_setting
from models import Branch, Gym, GymSettings, Invoice, Member, TermsAndConditions

logger = logging.getLogger(__name__)

PAGE_WIDTH = 1600
MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_PICTURE_BYTES = 5 * 1024 * 1024
PICTURE_TIMEOUT_SECONDS = 5
# A JPEG can be read at a small size, so it can have more pixels than other files.
MAX_JPEG_PIXELS = 16_000_000
MAX_OTHER_PIXELS = 9_000_000

# These limits keep the page height and the memory small.
MAX_ROWS = 60
MAX_TERM_LINES = 200
MAX_TERM_CHARS = 10_000
MAX_FIELD_CHARS = 500

_ADDRESS_HINT = "Gym address (set in Settings > Branch details)"
_PHONE_HINT = "Ph: gym phone (set in Settings > Branch details)"

# One render at a time in each process. The server has little memory.
_RENDER_LOCK = threading.BoundedSemaphore(1)


@dataclass(frozen=True)
class BillItem:
    description: str
    qty: str
    rate: str
    amount: str


@dataclass(frozen=True)
class BillImageData:
    """All the text of one bill, ready to draw. It holds no complete Aadhaar number."""

    gym_name: str
    slogan: str = ""
    address: str = _ADDRESS_HINT
    contact: str = _PHONE_HINT
    gstin: str = ""
    invoice_date: str = ""
    receipt_no: str = ""
    status: str = ""
    billed_to: tuple[str, ...] = ()
    membership: tuple[str, ...] = ()
    items: tuple[BillItem, ...] = ()
    # (text, style): style is "", "total" or "balance".
    summary: tuple[tuple[str, str], ...] = ()
    terms: tuple[str, ...] = ()
    created_by: str = ""
    signatory: str = ""
    show_logo: bool = True
    logo_key: str = field(default="", repr=False)
    photo_key: str = field(default="", repr=False)
    logo: Optional[bytes] = field(default=None, repr=False)
    photo: Optional[bytes] = field(default=None, repr=False)
    signature: Optional[bytes] = field(default=None, repr=False)


# ─── Text values (same rules as the app) ─────────────────────────────────────


def _clip(value, limit: int = MAX_FIELD_CHARS) -> str:
    text = "" if value is None else str(value)
    text = "".join(c for c in text if c in "\t\n\u200c\u200d" or unicodedata.category(c)[0] != "C")
    text = text.strip()
    return text if len(text) <= limit else text[: limit - 3] + "..."


def _title_case(value: str) -> str:
    return re.sub(r"\b\w", lambda m: m.group(0).upper(), value, flags=re.ASCII)


def _number(value) -> str:
    """The same text as toLocaleString('en-IN'): 1,23,456.5"""
    text = f"{abs(float(value or 0)):.3f}".rstrip("0").rstrip(".")
    whole, _, part = text.partition(".")
    head, tail = whole[:-3], whole[-3:]
    if head:
        head = re.sub(r"\B(?=(\d\d)+$)", ",", head)
        whole = f"{head},{tail}"
    return f"{whole}.{part}" if part else whole


def _money(value) -> str:
    sign = "-" if float(value or 0) < 0 else ""
    return f"{sign}Rs {_number(value)}"


def _date(value: Optional[date]) -> str:
    return value.strftime("%d/%m/%Y") if value else ""


def _gender(value) -> str:
    text = _clip(value)
    names = {"m": "Male", "male": "Male", "f": "Female", "female": "Female", "o": "Other", "other": "Other"}
    return names.get(text.lower(), text)


def _masked_aadhaar(ciphertext: Optional[str]) -> str:
    """Only the last 4 digits. Empty when there is no number or it cannot be read."""
    if not ciphertext:
        return ""
    try:
        plain = decrypt_aadhaar(ciphertext)
    except Exception:
        logger.warning("Bill image: the Aadhaar number cannot be read")
        return ""
    digits = re.sub(r"\D", "", plain or "")
    return f"********{digits[-4:]}" if len(digits) >= 4 else ""


def _category(bill_type: str, has_plan: bool) -> str:
    raw = bill_type.lower()
    if "protein" in raw or "supplement" in raw:
        return "protein"
    if "re-admission" in raw or "readmission" in raw:
        return "re-admission"
    if "renewal" in raw:
        return "renewal"
    if "admission" in raw or has_plan:
        return "admission"
    return "general"


def _plain_text(html: str) -> str:
    text = re.sub(r"<br\s*/?>|</p>|</div>|</h[1-6]>|</li>|</tr>|</blockquote>", "\n", html or "", flags=re.I)
    text = re.sub(r"<li[^>]*>", "  - ", text, flags=re.I)
    text = re.sub(r"<[^>]+>", "", text)
    for entity, char in (
        ("&amp;", "&"), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", '"'), ("&#39;", "'"), ("&nbsp;", " "),
        ("&rsquo;", "'"), ("&lsquo;", "'"), ("&rdquo;", '"'), ("&ldquo;", '"'), ("&mdash;", "--"),
        ("&ndash;", "-"),
    ):
        text = text.replace(entity, char)
    return re.sub(r"&#\d+;", "", text)


def _term_lines(terms, category: str) -> tuple[str, ...]:
    lines: list[str] = []
    left = MAX_TERM_CHARS
    for term in terms:
        targets = [str(t).strip().lower() for t in term.appliesTo]
        if category != "general" and targets and category not in targets:
            continue
        for raw in _plain_text(term.text).splitlines():
            line = _clip(raw, min(left, 1000)) if left > 3 else ""
            if line and len(lines) < MAX_TERM_LINES:
                lines.append(line)
                left -= len(line)
    return tuple(lines)


def _billed_to(invoice: Invoice, member: Optional[Member]) -> tuple[str, ...]:
    name = _clip((member.Name if member else None) or invoice.customerName)
    client = _clip(member.MembershipReceiptnumber if member else None)
    phone = _clip((member.Mobile if member else None) or invoice.customerPhone)
    whatsapp = _clip((member.Whatsapp if member else None) or invoice.customerPhone)

    lines = []
    if name and client:
        lines.append(f"Name: {name} (Client #: {client})")
    elif name:
        lines.append(f"Name: {name}")
    elif client:
        lines.append(f"Client #: {client}")

    phone_digits, wa_digits = re.sub(r"\D", "", phone), re.sub(r"\D", "", whatsapp)
    if len(phone_digits) >= 10 and len(wa_digits) >= 10 and phone_digits[-10:] == wa_digits[-10:]:
        lines.append(f"Mobile / WhatsApp: {phone}")
    else:
        if phone:
            lines.append(f"Mobile: {phone}")
        if whatsapp:
            lines.append(f"WhatsApp: {whatsapp}")

    if member is None:
        return tuple(lines)
    gender, age = _gender(member.Gender), _clip(member.Age)
    pair = [f"Gender: {gender}" if gender else "", f"Age: {age}" if age else ""]
    if any(pair):
        lines.append("\xa0\xa0\xa0•\xa0\xa0\xa0".join(p for p in pair if p))
    address = _clip(member.Address)
    if address:
        lines.append(f"Address: {' '.join(address.split())}")
    aadhaar = _masked_aadhaar(member.Aadhaar)
    if aadhaar:
        lines.append(f"Aadhaar: {aadhaar}")
    return tuple(lines)


def _membership(invoice: Invoice, member: Optional[Member], bill_type: str, category: str) -> tuple[str, ...]:
    if category == "protein" or member is None:
        return ()
    plan, period = _clip(member.PlanType), _clip(member.PlanPeriod)
    if not any((plan, period, member.DateOfJoining, member.DateOfReJoin)):
        return ()
    label = {"renewal": "Renewal", "re-admission": "Re-Admission"}.get(category, "Admission")
    first = f"Type: {bill_type or label}"
    if plan:
        first += f"\xa0\xa0\xa0•\xa0\xa0\xa0Plan: {plan}"

    pt_plan = ""
    for line in invoice.lineItems:
        if str(line.description or "").startswith("Personal Training - "):
            pt_plan = _clip(re.sub(r"^Personal Training -\s*", "", line.description))
            break

    values = [("Duration", period)]
    if category == "renewal":
        values.append(("Renewal Date", _date(invoice.invoiceDate)))
    else:
        values.append(("Join Date", _date(member.DateOfJoining)))
    if category == "re-admission":
        values.append(("Re-join Date", _date(member.DateOfReJoin)))
    # The renewal receipt number is not in the database, so it is not printed.
    values += [("Next Due", _date(member.NextDuedate)), ("PT Plan", pt_plan)]
    return (first,) + tuple(f"{label_}: {value}" for label_, value in values if value)


def _money_block(invoice: Invoice, member: Optional[Member], bill_type: str, settings):
    """The table rows and the summary bar, with the same sums as the app."""
    rows: list[BillItem] = []
    positive = line_discount = 0.0
    for line in list(invoice.lineItems)[:MAX_ROWS]:
        amount = float(line.amount or 0)
        description = _clip(line.description, 200) or "Item"
        if amount < 0 or description.lower() == "discount":
            line_discount += abs(amount)
        else:
            positive += amount
        rows.append(BillItem(description, str(line.quantity or 1), _money(line.rate), _money(amount)))

    if not rows:
        plan = _clip(member.PlanType) if member else ""
        period = _clip(member.PlanPeriod) if member else ""
        description = (f"{plan} - {period}" if period else plan) if plan else bill_type or "Membership Fees"
        positive = float(invoice.total or 0)
        rows.append(BillItem(description, "1", _money(positive), _money(positive)))

    total = float(invoice.total or 0)
    paid = float(invoice.paidAmount or 0)
    discount = float(invoice.discount or 0) if float(invoice.discount or 0) > 0 else line_discount
    sub_total = positive
    if invoice.subTotal is not None:
        stored = float(invoice.subTotal)
        if not (line_discount > 0 and stored < positive):
            sub_total = stored
    tax = float(invoice.tax or 0)

    summary = [(f"Sub Total: {_money(sub_total)}", "")]
    if discount > 0:
        summary.append((f"Discount: -{_money(discount)}", ""))
    if tax > 0:
        summary.append((f"GST: {_money(tax)}", ""))
    summary.append((f"TOTAL: {_money(total)}", "total"))
    percent = invoice.gstPercent
    if effective_setting(settings, "showGSTBreakup") and percent is not None and percent > 0:
        shown = f"{float(percent):.2f}".rstrip("0").rstrip(".")
        summary.append((f"Includes GST ({shown}%): {_money(included_gst(invoice.total, percent))}", ""))
    summary.append((f"Paid: {_money(paid)}", ""))
    if total - paid > 0.0001:
        summary.append((f"Balance Due: {_money(round(total - paid, 2))}", "balance"))
    summary.append((f"Mode: {invoice.paymentMode or 'CASH'}", ""))
    return tuple(rows), tuple(summary)


def _signature_bytes(data_url: Optional[str]) -> Optional[bytes]:
    text = (data_url or "").strip()
    if not text.startswith(("data:image/png;base64,", "data:image/jpeg;base64,")):
        return None
    if len(text) > MAX_PICTURE_BYTES * 4 // 3:
        return None
    try:
        return base64.b64decode(text.split(",", 1)[1])
    except ValueError:
        return None


def _storage_key(value: Optional[str]) -> str:
    """A key in our own bucket. An old row can hold a URL: never open a URL."""
    text = (value or "").strip()
    return "" if not text or "://" in text or text.startswith("data:") else text


async def load_bill_image_data(db: AsyncSession, gym_id, invoice_id) -> Optional[BillImageData]:
    """Read one bill of this gym. None when it does not exist or is deleted."""
    try:
        gym_id, invoice_id = UUID(str(gym_id)), UUID(str(invoice_id))
    except ValueError:
        return None

    async def first(statement):
        return (await db.execute(statement)).scalars().first()

    invoice = await first(
        select(Invoice)
        .options(selectinload(Invoice.lineItems))
        .where(Invoice.id == invoice_id, Invoice.gymId == gym_id, Invoice.isDeleted == False)  # noqa: E712
    )
    if invoice is None:
        return None

    gym = await first(select(Gym).where(Gym.id == gym_id))
    # The default branch, as in the apps. This function never makes a branch.
    branch = await first(
        select(Branch)
        .where(Branch.gymId == gym_id, Branch.isDeleted.isnot(True))
        .order_by(Branch.isDefault.desc().nulls_last())
        .limit(1)
    )
    settings = await first(select(GymSettings).where(GymSettings.gymId == gym_id))
    terms = (
        await db.execute(
            select(TermsAndConditions)
            .options(selectinload(TermsAndConditions.termsAppliesTo))
            .where(TermsAndConditions.gymId == gym_id, TermsAndConditions.isActive == True)  # noqa: E712
            .order_by(TermsAndConditions.sortOrder.asc(), TermsAndConditions.createdAt.asc())
        )
    ).scalars().all()

    detected = detect_invoice_type(
        invoice.editReason,
        invoice.lineItems[0].description if invoice.lineItems else None,
        has_protein_stock=any(li.proteinStockId for li in invoice.lineItems),
    )
    member = None
    # The app shows no member data on a product bill.
    if invoice.memberId and detected != "Protein":
        member = await first(
            select(Member).where(
                Member.id == invoice.memberId, Member.gymId == gym_id, Member.isDeleted == False  # noqa: E712
            )
        )
    bill_type = detected if detected != "Other" else _clip(member.Billtype if member else "")
    category = _category(bill_type, bool(member and (member.PlanType or member.PlanPeriod)))
    items, summary = _money_block(invoice, member, bill_type, settings)

    address = contact = slogan = signatory = logo_key = ""
    name = ""
    signature = None
    if branch is not None:
        name = _clip(branch.displayName or branch.name, 200)
        address = _clip(", ".join(filter(None, (branch.address, branch.city, branch.state, branch.pincode))))
        address = " ".join(address.split())
        parts = [
            f"Ph: {branch.phone}" if branch.phone else "",
            f"WA: {branch.whatsapp}" if branch.whatsapp else "",
            branch.website or "",
        ]
        contact = _clip("  |  ".join(p for p in parts if p))
        slogan = _clip(branch.slogan, 200)
        signatory = _clip(branch.authorizedSignatory, 80)
        signature = _signature_bytes(branch.signatureImage)
        logo_key = _storage_key(branch.logoUrl)

    photo_key = ""
    if member is not None and member.hasImage is not False:
        photo_key = _storage_key(member.imageStorageKey) or _storage_key(member.imageUrl)

    prefix = effective_setting(settings, "invoicePrefix")
    return BillImageData(
        gym_name=_title_case(name or _clip(gym.gymname if gym else "", 200) or "EZTRACK Gym"),
        slogan=slogan,
        address=address or _ADDRESS_HINT,
        contact=contact or _PHONE_HINT,
        gstin=_clip(effective_setting(settings, "gstin"), 30),
        invoice_date=_date(invoice.invoiceDate or date.today()),
        receipt_no=f"{prefix}{str(invoice.id)[:8].upper()}",
        status=_clip(invoice.status, 20),
        billed_to=_billed_to(invoice, member),
        membership=_membership(invoice, member, bill_type, category),
        items=items,
        summary=summary,
        terms=_term_lines(terms, category),
        created_by=_clip(invoice.lastEditedBy, 100),
        signatory=signatory,
        show_logo=bool(effective_setting(settings, "showLogoOnInvoice")),
        logo_key=logo_key,
        photo_key=photo_key,
        signature=signature,
    )


# ─── Pictures from the storage ───────────────────────────────────────────────


def _read_object(key: str) -> Optional[bytes]:
    """Read one object of our bucket, with a size limit and a time limit."""
    deadline = time.monotonic() + PICTURE_TIMEOUT_SECONDS
    obj = storage._get_client().get_object(Bucket=storage.STORAGE_BUCKET, Key=key)
    body = obj["Body"]
    try:
        if (obj.get("ContentLength") or 0) > MAX_PICTURE_BYTES:
            return None
        data = bytearray()
        while chunk := body.read(65536):
            data += chunk
            if len(data) > MAX_PICTURE_BYTES or time.monotonic() > deadline:
                return None
        return bytes(data)
    finally:
        body.close()


async def _download(key: str) -> Optional[bytes]:
    if not key:
        return None
    try:
        return await asyncio.wait_for(asyncio.to_thread(_read_object, key), PICTURE_TIMEOUT_SECONDS)
    except Exception as exc:
        # A missing picture must not stop the bill. Do not log the key or a URL.
        logger.warning("Bill image: a picture was not loaded (%s)", type(exc).__name__)
        return None


async def fetch_bill_images(data: BillImageData) -> BillImageData:
    """Add the logo and the member photo. The signature is already in the data."""
    logo, photo = await asyncio.gather(
        _download(data.logo_key if data.show_logo else ""), _download(data.photo_key)
    )
    return replace(data, logo=logo, photo=photo)


# ─── Fonts and text ──────────────────────────────────────────────────────────

_FONT_DIR = Path(__file__).resolve().parent.parent / "assets" / "fonts"
_SCALE = PAGE_WIDTH / 816  # The mobile page is 816 CSS pixels wide.
# Raqm puts Indian vowel signs in the correct place. It needs the libfribidi system library.
_HAS_RAQM = features.check("raqm")


def _u(value: float) -> int:
    return round(value * _SCALE)


@lru_cache(maxsize=64)
def _font(name: str, size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(str(_FONT_DIR / f"{name}.ttf"), size)


def _script(char: str) -> str:
    if "\u0900" <= char <= "\u097f":
        return "Devanagari"
    if "\u0b00" <= char <= "\u0b7f":
        return "Oriya"
    return ""


def _runs(text: str):
    """Split the text into parts that use one font."""
    if text.isascii():
        yield "", text
        return
    current, part = "", ""
    for char in text:
        # A joiner stays with the letters around it.
        script = current if char in "\u200c\u200d" else _script(char)
        if part and script != current:
            yield current, part
            part = ""
        current = script
        part += char
    if part:
        yield current, part


# One consonant cluster: (consonant, optional nukta, virama)* consonant, optional nukta.
_DEVA_CLUSTER = "(?:[\u0915-\u0939\u0958-\u095f]\u093c?\u094d)*[\u0915-\u0939\u0958-\u095f]\u093c?"
_ODIA_CLUSTER = "(?:[\u0b15-\u0b39\u0b5c-\u0b5f]\u0b3c?\u0b4d)*[\u0b15-\u0b39\u0b5c-\u0b5f]\u0b3c?"
_ODIA_SPLIT = {"\u0b48": "\u0b56", "\u0b4b": "\u0b3e", "\u0b4c": "\u0b57"}


def _visual_order(text: str) -> str:
    """Without Raqm: put the vowel signs that come first before their consonant."""
    text = re.sub(f"({_DEVA_CLUSTER})\u093f", "\u093f\\1", text)
    return re.sub(
        f"({_ODIA_CLUSTER})([\u0b47\u0b48\u0b4b\u0b4c])",
        lambda m: "\u0b47" + m.group(1) + _ODIA_SPLIT.get(m.group(2), ""),
        text,
    )


# Odia signs above or below a letter. Devanagari signs are correct without help.
_ODIA_MARK = re.compile("([\u0b01\u0b3c\u0b3f\u0b41-\u0b44\u0b4d\u0b56\u0b62\u0b63])")


def _pieces(script: str, text: str) -> list[str]:
    """Without Raqm, each Odia mark is drawn alone."""
    if _HAS_RAQM or script != "Oriya":
        return [text]
    return [piece for piece in _ODIA_MARK.split(text) if piece]


@dataclass(frozen=True)
class _Style:
    size: float
    weight: str = "Regular"  # Regular, Bold or Italic
    color: str = "#111827"
    leading: float = 1.38

    @property
    def height(self) -> int:
        return _u(self.size * self.leading)

    def font(self, script: str = "") -> ImageFont.FreeTypeFont:
        weight = self.weight
        if script and weight == "Italic":
            weight = "Regular"
        return _font(f"NotoSans{script}-{weight}", _u(self.size))

    def width(self, text: str) -> float:
        return sum(self.font(script).getlength(self.shaped(part)) for script, part in _runs(text))

    def shaped(self, text: str) -> str:
        return text if _HAS_RAQM else _visual_order(text)

    def wrap(self, text: str, width: float) -> list[str]:
        """Break at spaces. Break a long word between letters. A no-break space stays."""
        lines, line, used = [], "", 0.0
        space = _word_width(self, " ")
        for word in re.split("[ \t\r\n]+", text.strip()):
            # Each word is measured one time. A long line is slow to measure again and again.
            length = _word_width(self, word)
            if line and used + space + length <= width:
                line, used = f"{line} {word}", used + space + length
                continue
            if line:
                lines.append(line)
            while length > width and len(word) > 1:
                cut = self._cut(word, width)
                lines.append(word[:cut])
                word = word[cut:]
                length = self.width(word)
            line, used = word, length
        return lines + [line] if line else lines

    def _cut(self, word: str, width: float) -> int:
        low, high = 1, len(word)
        while low < high:
            middle = (low + high + 1) // 2
            if self.width(word[:middle]) <= width:
                low = middle
            else:
                high = middle - 1
        cut = low
        # Do not put a vowel sign or a joined letter at the start of a line.
        while cut > 1 and (
            unicodedata.category(word[cut])[0] == "M" or word[cut - 1] in "\u094d\u0b4d\u200c\u200d"
        ):
            cut -= 1
        return cut


@lru_cache(maxsize=4096)
def _word_width(style: _Style, word: str) -> float:
    return style.width(word)


# ─── Layout ──────────────────────────────────────────────────────────────────


class _Page:
    """Keeps the drawing steps. The image is made when the height is known."""

    def __init__(self):
        self.steps = []

    def text(self, x: float, y: float, text: str, style: _Style, align: str = "left"):
        """y is the top of the line box."""
        if align != "left":
            x -= style.width(text) / (1 if align == "right" else 2)

        def step(image, draw):
            ascent, descent = style.font().getmetrics()
            baseline = y + (style.height - ascent - descent) / 2 + ascent
            left = x
            for script, part in _runs(text):
                font = style.font(script)
                shaped = style.shaped(part)
                for piece in _pieces(script, shaped):
                    back = 0
                    if not _HAS_RAQM and _ODIA_MARK.fullmatch(piece):
                        # The mark has no position data here. Put it on the letter before it.
                        back = font.getbbox(piece, anchor="ls")[2]
                    draw.text((left - back, baseline), piece, font=font, fill=style.color, anchor="ls")
                    left += font.getlength(piece)

        self.steps.append(step)

    def paragraph(
        self, x: float, y: float, width: float, text: str, style: _Style, align: str = "left"
    ) -> int:
        """Draw wrapped text. Return the y below it."""
        for line in style.wrap(text, width):
            self.text(x, y, line, style, align)
            y += style.height
        return y

    def rect(self, box, fill=None, outline=None, radius: int = 0, width: int = 1):
        box = [round(v) for v in box]
        self.steps.append(
            lambda image, draw: draw.rounded_rectangle(
                box, radius=radius, fill=fill, outline=outline, width=width
            )
        )

    def picture(self, x: float, y: float, picture: Image.Image, radius: int = 0):
        def step(image, draw):
            mask = picture.getchannel("A")
            if radius:
                corner = Image.new("L", picture.size, 0)
                ImageDraw.Draw(corner).rounded_rectangle(
                    [0, 0, picture.width - 1, picture.height - 1], radius=radius, fill=255
                )
                mask = Image.composite(mask, corner, corner)
            image.paste(picture, (round(x), round(y)), mask)

        self.steps.append(step)


def _open_picture(raw: Optional[bytes], box: tuple[int, int], mode: str) -> Optional[Image.Image]:
    """Read a picture at a small size. None when it is missing or broken.

    mode: "contain" fits in the box, "cover" fills it, "shrink" only makes it smaller.
    """
    if not raw or len(raw) > MAX_PICTURE_BYTES:
        return None
    try:
        with Image.open(io.BytesIO(raw), formats=("JPEG", "PNG", "WEBP")) as source:
            limit = MAX_JPEG_PIXELS if source.format == "JPEG" else MAX_OTHER_PIXELS
            if source.width * source.height > limit:
                logger.warning("Bill image: a picture has too many pixels")
                return None
            longest = max(box) * 2
            source.draft("RGB", (longest, longest))
            source.thumbnail((longest * 2, longest * 2) if mode == "cover" else (longest, longest))
            picture = ImageOps.exif_transpose(source).convert("RGBA")
        if mode == "cover":
            return ImageOps.fit(picture, box, Image.Resampling.LANCZOS)
        if mode == "contain":
            return ImageOps.contain(picture, box, Image.Resampling.LANCZOS)
        picture.thumbnail(box, Image.Resampling.LANCZOS)
        return picture
    except Exception as exc:
        logger.warning("Bill image: a picture cannot be read (%s)", type(exc).__name__)
        return None


_GYM_NAME = _Style(28, "Bold", "#000000")
_SLOGAN = _Style(14.5, "Italic", "#6b7280")
_BRAND = _Style(14.5, color="#4b5563")
_TITLE = _Style(25, "Bold")
_META = _Style(15.5, color="#374151")
_STATUS = _Style(15.5, "Bold", "#000000")
_SECTION = _Style(15.5, "Bold")
_DETAIL = _Style(15, color="#374151")
_HEAD = _Style(15.5, "Bold", "#ffffff")
_CELL = _Style(15.5)
_SUMMARY = {"": _Style(15), "total": _Style(15, "Bold", "#000000"), "balance": _Style(15, "Bold", "#dc2626")}
_TERM = _Style(12.5, leading=1.35)
_FOOT = _Style(14, color="#6b7280")
_SIGNATORY = _Style(13.5, "Bold")

_LEFT = _u(32)
_RIGHT = PAGE_WIDTH - _u(32)
_WIDTH = _RIGHT - _LEFT
_LINE = "#d1d5db"
_GRID = "#e5e7eb"


def _header(page: _Page, data: BillImageData) -> int:
    top = _u(32)
    x = _LEFT
    bottom = top
    if data.show_logo:
        side = _u(72)
        logo = _open_picture(data.logo, (side, side), "contain")
        if logo:
            page.picture(x + (side - logo.width) / 2, top + (side - logo.height) / 2, logo, _u(6))
        else:
            page.rect([x, top, x + side, top + side], outline="#bbbbbb", radius=_u(6))
            demo = _Style(12, color="#999999", leading=1.3)
            for i, word in enumerate(("YOUR", "LOGO")):
                page.text(x + side / 2, top + side / 2 - demo.height * (1 - i), word, demo, "center")
        x += side + _u(12)
        bottom = top + side

    width = _LEFT + _WIDTH * 0.62 - x
    y = page.paragraph(x, top, width, data.gym_name, _GYM_NAME)
    if data.slogan:
        y = page.paragraph(x, y + _u(2), width, data.slogan, _SLOGAN) + _u(2)
    gstin = f"GSTIN: {data.gstin}" if data.gstin else ""
    for line in (data.address, data.contact, gstin):
        if line:
            y = page.paragraph(x, y + _u(2), width, line, _BRAND)
    bottom = max(bottom, y)

    right_width = _WIDTH * 0.36
    page.text(_RIGHT, top, "INVOICE", _TITLE, "right")
    y = top + _TITLE.height + _u(6)
    receipt = f"Receipt: {data.receipt_no}" if data.receipt_no else ""
    for line in (f"Date: {data.invoice_date}", receipt):
        if line:
            y = page.paragraph(_RIGHT, y, right_width, line, _META, "right") + _u(2)
    if data.status:
        y = page.paragraph(_RIGHT, y + _u(2), right_width, f"Status: {data.status}", _STATUS, "right")

    bottom = max(bottom, y) + _u(12)
    page.rect([_LEFT, bottom, _RIGHT, bottom + _u(1.5)], fill=_LINE)
    return bottom + _u(1.5) + _u(14)


def _details(page: _Page, data: BillImageData, top: int) -> int:
    gap = _u(18)
    width = (_WIDTH - gap) / 2 if data.membership else _WIDTH

    page.text(_LEFT, top, "BILLED TO:", _SECTION)
    y = top + _SECTION.height + _u(6)
    x, text_width, bottom = _LEFT, width, y
    side = _u(90)
    photo = _open_picture(data.photo, (side, side), "cover")
    if photo:
        page.picture(x, y, photo, _u(6))
        page.rect([x, y, x + side - 1, y + side - 1], outline=_LINE, radius=_u(6), width=2)
        x += side + _u(12)
        text_width -= side + _u(12)
        bottom = y + side
    for line in data.billed_to:
        y = page.paragraph(x, y + _u(2), text_width, line, _DETAIL)
    bottom = max(bottom, y)

    if data.membership:
        x = _LEFT + width + gap
        page.text(x, top, "MEMBERSHIP DETAILS:", _SECTION)
        y = top + _SECTION.height + _u(6)
        for line in data.membership:
            y = page.paragraph(x, y + _u(2), width, line, _DETAIL)
        bottom = max(bottom, y)
    return bottom + _u(2) + _u(14)


def _table(page: _Page, data: BillImageData, top: int) -> int:
    pad_x, pad_y = _u(10), _u(7)
    head = ("Description", "Qty", "Rate (Rs)", "Amount (Rs)")
    rows = [(i.description, i.qty, i.rate, i.amount) for i in data.items]
    # A number column gets wider when a value needs it. The description takes the rest.
    widths = []
    for column, minimum in ((1, 75), (2, 115), (3, 115)):
        needed = max([_HEAD.width(head[column])] + [_CELL.width(r[column]) for r in rows])
        widths.append(min(max(_u(minimum), needed + 2 * pad_x), _WIDTH * 0.22))
    widths.insert(0, _WIDTH - sum(widths))
    edges = [_LEFT]
    for width in widths:
        edges.append(edges[-1] + width)

    def row(y: int, cells, style: _Style, fill, outline) -> int:
        wrapped = [style.wrap(cell, widths[i] - 2 * pad_x) for i, cell in enumerate(cells)]
        height = max(1, max(map(len, wrapped))) * style.height + 2 * pad_y
        for i, lines in enumerate(wrapped):
            page.rect([edges[i], y, edges[i + 1], y + height], fill=fill, outline=outline, width=2)
            line_y = y + (height - len(lines) * style.height) / 2
            for line in lines:
                if i == 0:
                    page.text(edges[i] + pad_x, line_y, line, style)
                elif i == 1:
                    page.text((edges[i] + edges[i + 1]) / 2, line_y, line, style, "center")
                else:
                    page.text(edges[i + 1] - pad_x, line_y, line, style, "right")
                line_y += style.height
        return y + height

    y = row(top, head, _HEAD, "#282828", "#282828")
    for cells in rows:
        y = row(y, cells, _CELL, None, _GRID)
    return y + _u(14)


def _summary(page: _Page, data: BillImageData, top: int) -> int:
    segments = list(data.summary)
    split = (len(segments) + 1) // 2 if len(segments) > 5 else len(segments)
    inner_left, inner = _LEFT + _u(10), _WIDTH - _u(20)
    gap, line_width = _u(8), max(1, _u(1))
    lines = []
    for group in (segments[:split], segments[split:]):
        line, used = [], 0.0
        for text, style in group:
            width = _SUMMARY[style].width(text)
            extra = width + (2 * gap + line_width if line else 0)
            if line and used + extra > inner:
                lines.append(line)
                line, used, extra = [], 0.0, width
            line.append((text, style, width))
            used += extra
        if line:
            lines.append(line)

    row_height = _SUMMARY[""].height
    height = len(lines) * row_height + max(0, len(lines) - 1) * _u(6) + _u(14)
    page.rect([_LEFT, top, _RIGHT, top + height], fill="#f8fafc", outline=_GRID, radius=_u(4), width=2)
    y = top + _u(7)
    for line in lines:
        # The same as "space-between": equal space around each separator.
        spare = inner - sum(w for _, _, w in line) - line_width * (len(line) - 1)
        space = spare / (2 * (len(line) - 1)) if len(line) > 1 else 0
        x = inner_left
        for index, (text, style, width) in enumerate(line):
            if index:
                x += space
                middle = y + row_height / 2
                page.rect([x, middle - _u(7), x + line_width - 1, middle + _u(7)], fill=_LINE)
                x += line_width + space
            page.text(x, y, text, _SUMMARY[style])
            x += width
        y += row_height + _u(6)
    return top + height + _u(14)


def _fill_columns(blocks: list[list[str]], limit: int) -> list[list[tuple[int, list[str]]]]:
    """Put the terms in columns of this height. A term is not cut."""
    columns, column, y = [], [], 0
    for block in blocks:
        height = len(block) * _TERM.height
        if column and y + height > limit:
            columns.append(column)
            column, y = [], 0
        column.append((y, block))
        y += height + _u(6)
    return columns + [column]


def _terms(page: _Page, data: BillImageData, top: int) -> int:
    if not data.terms:
        return top
    title = _Style(15.5, "Bold")
    page.text(_LEFT, top, "Terms & Conditions:", title)
    top += title.height + _u(6)
    count = min(3, len(data.terms))
    gap = _u(22)
    width = (_WIDTH - gap * (count - 1)) / count
    blocks = [_TERM.wrap(term, width) for term in data.terms]

    # The smallest column height that needs no more than `count` columns.
    low = max(len(b) * _TERM.height for b in blocks)
    high = sum(len(b) * _TERM.height + _u(6) for b in blocks)
    while low < high:
        middle = (low + high) // 2
        if len(_fill_columns(blocks, middle)) <= count:
            high = middle
        else:
            low = middle + 1

    bottom = top
    for index, column in enumerate(_fill_columns(blocks, low)):
        x = _LEFT + index * (width + gap)
        for offset, block in column:
            y = top + offset
            for line in block:
                page.text(x, y, line, _TERM)
                y += _TERM.height
            bottom = max(bottom, y)
    return bottom + _u(6)


def _footer(page: _Page, data: BillImageData, top: int) -> int:
    top += _u(24)
    names = _SIGNATORY.wrap(data.signatory, _u(260)) if data.signatory else []
    right_width = max([_u(160), _FOOT.width("Authorized Signatory")] + [_SIGNATORY.width(n) for n in names])
    left_width = _WIDTH - right_width - _u(16)

    left = _FOOT.wrap("Generated by EZTRACK", left_width)
    if data.created_by:
        left += _FOOT.wrap(f"Bill created by: {data.created_by}", left_width)
    left_height = len(left) * _FOOT.height + (len(left) - 1) * _u(3)
    # The box, the line, the names and "Authorized Signatory".
    right_height = _u(48 + 4 + 1 + 4) + len(names) * _SIGNATORY.height + (_u(2) if names else 0) + _FOOT.height
    bottom = top + max(left_height, right_height)

    y = bottom - left_height
    for line in left:
        page.text(_LEFT, y, line, _FOOT)
        y += _FOOT.height + _u(3)

    y = bottom - right_height
    signature = _open_picture(data.signature, (_u(160), _u(48)), "shrink")
    if signature:
        page.picture(_RIGHT - signature.width, y + _u(48) - signature.height, signature)
    y += _u(48 + 4)
    page.rect([_RIGHT - _u(160), y, _RIGHT, y + max(1, _u(1)) - 1], fill="#6b7280")
    y += _u(1 + 4)
    for name in names:
        page.text(_RIGHT, y, name, _SIGNATORY, "right")
        y += _SIGNATORY.height
    if names:
        y += _u(2)
    page.text(_RIGHT, y, "Authorized Signatory", _FOOT, "right")
    return bottom


def render_bill_png(data: BillImageData) -> bytes:
    """Make the PNG of the bill: 1600 px wide, RGB, on a white page."""
    with _RENDER_LOCK:
        page = _Page()
        y = _header(page, data)
        y = _details(page, data, y)
        y = _table(page, data, y)
        y = _summary(page, data, y)
        y = _terms(page, data, y)
        height = round(_footer(page, data, y)) + _u(32)

        image = Image.new("RGB", (PAGE_WIDTH, height), "white")
        try:
            draw = ImageDraw.Draw(image)
            for step in page.steps:
                step(image, draw)
            out = io.BytesIO()
            image.save(out, "PNG")
            if out.tell() > MAX_FILE_BYTES:
                # Pictures of noise only. Fewer colours make the file small.
                out = io.BytesIO()
                with image.quantize(256) as small, small.convert("RGB") as rgb:
                    rgb.save(out, "PNG", optimize=True)
            return out.getvalue()
        finally:
            image.close()
