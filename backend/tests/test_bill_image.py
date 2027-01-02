"""Tests for the server bill image (services/bill_image.py)."""

import base64
import io
from datetime import date
from uuid import UUID, uuid4

import pytest
from PIL import Image
from sqlalchemy.future import select

from core.aadhaar_crypto import encrypt_aadhaar
from models import Branch, GymSettings, Invoice, InvoiceLineItem, Member, TermsAndConditions, TermsAppliesTo
from services import bill_image
from services.bill_image import BillImageData, fetch_bill_images, load_bill_image_data, render_bill_png

AADHAAR = "123456789012"


def _png_bytes(size=(200, 200), color="red") -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, color).save(out, "PNG")
    return out.getvalue()


def _check_png(raw: bytes) -> Image.Image:
    assert len(raw) < 5 * 1024 * 1024
    image = Image.open(io.BytesIO(raw))
    assert (image.format, image.mode, image.width) == ("PNG", "RGB", 1600)
    assert image.getpixel((0, 0)) == (255, 255, 255)
    return image


async def _bill(db, gym, reason="New Admission", gst=None, paid=1000, deleted=False, **member_values):
    member = Member(
        id=uuid4(), gymId=gym.id, Name="Asha Rao", MembershipReceiptnumber=7, Mobile="+919800000001",
        Whatsapp="+919800000001", Gender="F", Age=30, Address="12 Lake Road", PlanType="Gold",
        PlanPeriod="3 Months", DateOfJoining=date(2026, 12, 1), NextDuedate=date(2027, 3, 1),
        Aadhaar=encrypt_aadhaar(AADHAAR), **member_values,
    )
    db.add(member)
    invoice = Invoice(
        id=uuid4(), gymId=gym.id, memberId=member.id, customerName="Asha Rao", invoiceDate=date(2027, 1, 2),
        subTotal=1500, discount=320, tax=0, total=1180, paidAmount=paid, gstPercent=gst,
        status="PARTIAL", paymentMode="UPI", editReason=reason, lastEditedBy="frontdesk", isDeleted=deleted,
        lineItems=[
            InvoiceLineItem(description="Gold - 3 Months", quantity=1, rate=1500, amount=1500),
            InvoiceLineItem(description="Discount", quantity=1, rate=-320, amount=-320),
        ],
    )
    db.add(invoice)
    await db.commit()
    return invoice


async def _term(db, gym, text, *targets, active=True):
    term = TermsAndConditions(id=uuid4(), gymId=gym.id, text=text, isActive=active)
    term.termsAppliesTo = [TermsAppliesTo(applyTarget=t) for t in targets]
    db.add(term)
    await db.commit()


@pytest.mark.parametrize(
    "reason,heading",
    [
        ("New Admission", "Type: Admission"),
        ("Re-Admission | Paid: ₹1000 | Balance: ₹180", "Type: Re-Admission"),
        ("Renewal", "Type: Renewal"),
        ("Protein", None),
    ],
)
async def test_each_bill_type_makes_a_png(db_session, gym_a, reason, heading):
    invoice = await _bill(db_session, gym_a, reason)
    await _term(db_session, gym_a, "<p>For all bills</p>")
    await _term(db_session, gym_a, "Admission only", "admission")
    await _term(db_session, gym_a, "Renewal only", "renewal")
    await _term(db_session, gym_a, "Old term", active=False)

    data = await load_bill_image_data(db_session, gym_a.id, invoice.id)

    if heading:
        assert data.membership[0].startswith(heading)
        assert "Aadhaar: ********9012" in data.billed_to
        assert "Name: Asha Rao (Client #: 7)" in data.billed_to
    else:
        assert data.membership == ()
        assert data.billed_to == ("Name: Asha Rao",)
    expected = {"New Admission": "Admission only", "Renewal": "Renewal only"}.get(reason)
    assert data.terms == tuple(filter(None, ("For all bills", expected)))
    assert data.invoice_date == "02/01/2027"
    assert data.receipt_no == f"EZT-{str(invoice.id)[:8].upper()}"
    assert [text for text, _ in data.summary] == [
        "Sub Total: Rs 1,500", "Discount: -Rs 320", "TOTAL: Rs 1,180", "Paid: Rs 1,000",
        "Balance Due: Rs 180", "Mode: UPI",
    ]
    assert AADHAAR not in repr(data)
    _check_png(render_bill_png(data))


async def test_gst_line_follows_the_bill_and_the_setting(db_session, gym_a):
    plain = await _bill(db_session, gym_a)
    with_gst = await _bill_copy(db_session, plain, gst=18)

    assert not any("GST" in t for t, _ in (await load_bill_image_data(db_session, gym_a.id, plain.id)).summary)
    data = await load_bill_image_data(db_session, gym_a.id, with_gst.id)
    assert ("Includes GST (18%): Rs 180", "") in data.summary
    _check_png(render_bill_png(data))

    settings = (await db_session.execute(select(GymSettings).where(GymSettings.gymId == with_gst.gymId))).scalars().one()
    settings.showGSTBreakup = False
    await db_session.commit()
    data = await load_bill_image_data(db_session, gym_a.id, with_gst.id)
    assert not any("GST" in t for t, _ in data.summary)


async def _bill_copy(db, source, gst):
    invoice = Invoice(
        id=uuid4(), gymId=source.gymId, subTotal=1180, total=1180, paidAmount=1180, gstPercent=gst,
        status="PAID", editReason="Renewal", invoiceDate=date(2027, 1, 2),
    )
    db.add(invoice)
    await db.commit()
    return invoice


async def test_only_the_own_live_bill_is_read(db_session, gym_a, gym_b):
    invoice = await _bill(db_session, gym_a)
    gone = await _bill_copy(db_session, invoice, gst=None)
    gone.isDeleted = True
    await db_session.commit()

    assert await load_bill_image_data(db_session, gym_b.id, invoice.id) is None
    assert await load_bill_image_data(db_session, gym_a.id, gone.id) is None
    assert await load_bill_image_data(db_session, gym_a.id, uuid4()) is None
    assert await load_bill_image_data(db_session, gym_a.id, "not-an-id") is None


async def test_pictures_come_only_from_the_storage(db_session, gym_a, monkeypatch):
    invoice = await _bill(db_session, gym_a, hasImage=True, imageStorageKey="members/p1")
    branch = await db_session.get(Branch, UUID(gym_a.branch_id))
    branch.logoUrl = "https://other.example.com/logo.png"
    branch.signatureImage = "data:image/png;base64," + base64.b64encode(_png_bytes((300, 90))).decode()
    await db_session.commit()

    asked = []

    class Client:
        def get_object(self, Bucket, Key):
            asked.append(Key)
            raw = _png_bytes()
            return {"Body": io.BytesIO(raw), "ContentLength": len(raw)}

    monkeypatch.setattr(bill_image.storage, "_get_client", lambda: Client())
    data = await load_bill_image_data(db_session, gym_a.id, invoice.id)
    full = await fetch_bill_images(data)

    assert asked == ["members/p1"]
    assert full.logo is None and full.photo and full.signature
    _check_png(render_bill_png(full))


async def test_a_missing_or_large_picture_never_stops_the_bill(monkeypatch):
    class Client:
        def get_object(self, Bucket, Key):
            if Key == "logos/big":
                return {"Body": io.BytesIO(b"x"), "ContentLength": 6 * 1024 * 1024}
            raise RuntimeError("storage is down")

    monkeypatch.setattr(bill_image.storage, "_get_client", lambda: Client())
    data = await fetch_bill_images(BillImageData(gym_name="Gym", logo_key="logos/big", photo_key="members/x"))
    assert data.logo is None and data.photo is None
    _check_png(render_bill_png(data))


def test_broken_and_huge_pictures_are_ignored():
    huge = _png_bytes((3100, 3000))
    for raw in (b"not a picture", huge, _png_bytes()[:40]):
        _check_png(render_bill_png(BillImageData(gym_name="Gym", logo=raw, photo=raw, signature=raw)))


def test_long_texts_make_a_taller_page():
    items = tuple(
        bill_image.BillItem("Very long product name " * 8, "99", "Rs 99,99,999", "Rs 99,99,999")
        for _ in range(15)
    )
    long = BillImageData(
        gym_name="Extremely Long Gym Name " * 6,
        address="Plot 44, Long Street, " * 20,
        billed_to=("Name: राजेश कुमार ଓଡ଼ିଶା ₹ 😀", "Address: " + "a" * 400),
        membership=("Type: Renewal",),
        items=items,
        summary=(("Sub Total: Rs 1", ""), ("TOTAL: Rs 1", "total")),
        terms=("A long term that must wrap in its column. " * 10,) * 12,
        created_by="x" * 100,
        signatory="Y" * 80,
        show_logo=False,
    )
    short = render_bill_png(BillImageData(gym_name="Gym"))
    assert _check_png(render_bill_png(long)).height > _check_png(short).height * 2


def test_number_and_date_format():
    assert bill_image._money(12345678.5) == "Rs 1,23,45,678.5"
    assert bill_image._money(-500) == "-Rs 500"
    assert bill_image._money(100) == "Rs 100"
    assert bill_image._date(date(2027, 1, 2)) == "02/01/2027"


def test_vowel_sign_order_without_raqm():
    assert bill_image._visual_order("कि") == "िक"
    assert bill_image._visual_order("कोमल") == "कोमल"
    assert bill_image._visual_order("କୋ") == "େକା"
