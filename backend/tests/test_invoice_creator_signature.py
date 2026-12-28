"""Tests for invoice bill creator tracking and signature settings."""

from uuid import UUID, uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import select

from conftest import GymContext, make_csrf_headers
from core.security import create_access_token, get_password_hash
from models import Invoice, User, UserBranchAccess

VALID_PNG_DATA_URL = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)
VALID_JPEG_DATA_URL = "data:image/jpeg;base64,/9j/4AAQSkZJRg=="


def _invoice_body(customer_name: str = "Walk-in", status: str = "PAID", paid_amount: float = 500):
    return {
        "customerName": customer_name,
        "status": status,
        "paymentMode": "CASH",
        "paidAmount": paid_amount,
        "items": [{"description": "Whey", "quantity": 1, "rate": 500, "amount": 500}],
    }


async def _seed_staff(db_session, gym: GymContext, username: str, full_name: str | None) -> dict[str, str]:
    uid = uuid4()
    db_session.add(
        User(
            id=uid,
            gymId=UUID(gym.id),
            username=username,
            password=get_password_hash("StaffPass1x"),
            role="STAFF",
            fullName=full_name,
            isActive=True,
        )
    )
    await db_session.flush()
    db_session.add(
        UserBranchAccess(
            userId=uid,
            branchId=UUID(gym.branch_id),
            gymId=UUID(gym.id),
        )
    )
    await db_session.commit()
    token = create_access_token(
        {
            "sub": gym.id,
            "gymId": gym.id,
            "userId": str(uid),
            "role": "STAFF",
        }
    )
    return make_csrf_headers(token)


async def test_owner_invoice_creator_uses_owner_username(
    client: AsyncClient, gym_a: GymContext
):
    res = await client.post(
        "/api/invoices",
        headers=make_csrf_headers(gym_a.owner_token),
        json=_invoice_body("Owner Customer"),
    )
    assert res.status_code == 201, res.text
    body = res.json()
    assert body["createdBy"] == gym_a.owner_username
    assert body["lastEditedBy"] == gym_a.owner_username


async def test_staff_invoice_creator_uses_fullname_or_username_fallback(
    client: AsyncClient, db_session, gym_a: GymContext
):
    # Staff with fullName uses stripped fullName.
    res = await client.post(
        "/api/invoices",
        headers=make_csrf_headers(gym_a.staff_token),
        json=_invoice_body("Staff Customer"),
    )
    assert res.status_code == 201, res.text
    assert res.json()["createdBy"] == "Staff A"

    # Staff without fullName falls back to username.
    no_name_headers = await _seed_staff(db_session, gym_a, "staff_noname", None)
    res_no_name = await client.post(
        "/api/invoices",
        headers=no_name_headers,
        json=_invoice_body("NoName Customer"),
    )
    assert res_no_name.status_code == 201, res_no_name.text
    assert res_no_name.json()["createdBy"] == "staff_noname"

    # Staff with whitespace-only fullName falls back to username.
    blank_name_headers = await _seed_staff(db_session, gym_a, "staff_blank", "   ")
    res_blank = await client.post(
        "/api/invoices",
        headers=blank_name_headers,
        json=_invoice_body("BlankName Customer"),
    )
    assert res_blank.status_code == 201, res_blank.text
    assert res_blank.json()["createdBy"] == "staff_blank"


async def test_member_billing_routes_return_latest_invoice_created_by(
    client: AsyncClient, gym_a: GymContext
):
    staff_headers = make_csrf_headers(gym_a.staff_token)
    owner_headers = make_csrf_headers(gym_a.owner_token)

    admission = await client.post(
        "/api/members",
        headers=staff_headers,
        json={
            "Name": "Member One",
            "PlanType": "Strength",
            "PlanPeriod": "Monthly",
            "DateOfJoining": "2026-12-01",
            "NextDuedate": "2026-12-31",
            "LastPaymentAmount": 1000,
            "paidAmount": 1000,
            "paymentMode": "CASH",
        },
    )
    assert admission.status_code == 201, admission.text
    adm_body = admission.json()
    assert adm_body["latestInvoiceId"]
    assert adm_body["latestInvoiceCreatedBy"] == "Staff A"

    receipt_no = adm_body["MembershipReceiptnumber"]
    readmission = await client.post(
        "/api/members/re-admission",
        headers=staff_headers,
        json={
            "Name": "Member One",
            "MembershipReceiptnumber": receipt_no,
            "PlanType": "Strength",
            "PlanPeriod": "Monthly",
            "DateOfReJoin": "2026-12-05",
            "NextDuedate": "2027-01-04",
            "LastPaymentAmount": 1200,
            "paidAmount": 1200,
            "paymentMode": "UPI",
        },
    )
    assert readmission.status_code == 200, readmission.text
    assert readmission.json()["latestInvoiceCreatedBy"] == "Staff A"

    renewal = await client.post(
        "/api/members/renewal",
        headers=owner_headers,
        json={
            "Name": "Member One",
            "MembershipReceiptnumber": receipt_no,
            "PlanType": "Strength",
            "PlanPeriod": "Monthly",
            "NextDuedate": "2027-02-04",
            "LastPaymentAmount": 1000,
            "paidAmount": 1000,
            "paymentMode": "CASH",
        },
    )
    assert renewal.status_code == 200, renewal.text
    assert renewal.json()["latestInvoiceCreatedBy"] == gym_a.owner_username


async def test_pending_and_bulk_invoices_record_creator(
    client: AsyncClient, db_session, gym_a: GymContext
):
    staff_headers = make_csrf_headers(gym_a.staff_token)
    owner_headers = make_csrf_headers(gym_a.owner_token)

    pending_res = await client.post(
        "/api/invoices/pending",
        headers=staff_headers,
        json={"entityType": "member", "entityName": "Pending Client", "amount": 400},
    )
    assert pending_res.status_code == 200, pending_res.text

    bulk_res = await client.post(
        "/api/invoices/bulk-create",
        headers=staff_headers,
        json={
            "invoices": [
                {
                    "customerName": "Bulk Client",
                    "total": 300,
                    "status": "PAID",
                    "paymentMode": "CASH",
                    "items": [{"description": "Item", "quantity": 1, "rate": 300, "amount": 300}],
                }
            ]
        },
    )
    assert bulk_res.status_code == 202, bulk_res.text

    list_res = await client.get("/api/invoices", headers=owner_headers)
    assert list_res.status_code == 200, list_res.text
    by_name = {inv["customerName"]: inv for inv in list_res.json()["data"]}
    assert by_name["Pending Client"]["createdBy"] == "Staff A"
    assert by_name["Bulk Client"]["createdBy"] == "Staff A"

    rows = (
        await db_session.execute(
            select(Invoice).where(Invoice.gymId == UUID(gym_a.id))
        )
    ).scalars().all()
    assert all(r.lastEditedBy == "Staff A" for r in rows)


async def test_owner_payment_and_edit_do_not_change_created_by(
    client: AsyncClient, gym_a: GymContext
):
    staff_headers = make_csrf_headers(gym_a.staff_token)
    owner_headers = make_csrf_headers(gym_a.owner_token)

    create_res = await client.post(
        "/api/invoices",
        headers=staff_headers,
        json=_invoice_body("Partial Customer", status="PARTIAL", paid_amount=100),
    )
    assert create_res.status_code == 201, create_res.text
    inv_id = create_res.json()["id"]
    assert create_res.json()["createdBy"] == "Staff A"

    pay_res = await client.post(
        f"/api/invoices/{inv_id}/pay",
        headers=owner_headers,
        json={"amount": 200, "paymentMode": "UPI", "notes": "Second payment"},
    )
    assert pay_res.status_code == 200, pay_res.text
    assert pay_res.json()["createdBy"] == "Staff A"
    assert pay_res.json()["lastEditedBy"] == "Staff A"

    hist_res = await client.get(f"/api/invoices/{inv_id}/payment-history", headers=owner_headers)
    assert hist_res.status_code == 200, hist_res.text
    recorders = [ev["recordedBy"] for ev in hist_res.json()]
    assert recorders == ["Staff A", gym_a.owner_username]

    edit_res = await client.patch(
        "/api/invoices/update",
        headers=owner_headers,
        json={"id": inv_id, "customerName": "Edited Customer", "editReason": "Fix name"},
    )
    assert edit_res.status_code == 200, edit_res.text
    assert edit_res.json()["createdBy"] == "Staff A"
    assert edit_res.json()["lastEditedBy"] == "Staff A"


async def test_branch_signatory_and_signature_save_and_clear(
    client: AsyncClient, gym_a: GymContext
):
    headers = make_csrf_headers(gym_a.owner_token)

    initial = await client.get("/api/branch-details", headers=headers)
    assert initial.status_code == 200, initial.text
    assert initial.json()["authorizedSignatory"] is None
    assert initial.json()["signatureImage"] is None

    # Save PNG signature and signatory name.
    put_png = await client.put(
        "/api/branch-details",
        headers=headers,
        json={"authorizedSignatory": "  Rahul Sharma  ", "signatureImage": VALID_PNG_DATA_URL},
    )
    assert put_png.status_code == 200, put_png.text
    assert put_png.json()["authorizedSignatory"] == "Rahul Sharma"
    assert put_png.json()["signatureImage"] == VALID_PNG_DATA_URL

    # Save JPEG signature.
    put_jpeg = await client.put(
        "/api/branch-details",
        headers=headers,
        json={"signatureImage": VALID_JPEG_DATA_URL},
    )
    assert put_jpeg.status_code == 200, put_jpeg.text
    assert put_jpeg.json()["signatureImage"] == VALID_JPEG_DATA_URL

    # Clear with empty strings.
    clear_empty = await client.put(
        "/api/branch-details",
        headers=headers,
        json={"authorizedSignatory": "", "signatureImage": ""},
    )
    assert clear_empty.status_code == 200, clear_empty.text
    assert clear_empty.json()["authorizedSignatory"] is None
    assert clear_empty.json()["signatureImage"] is None

    # Save again then clear with null.
    await client.put(
        "/api/branch-details",
        headers=headers,
        json={"authorizedSignatory": "Manager Name", "signatureImage": VALID_PNG_DATA_URL},
    )
    clear_null = await client.put(
        "/api/branch-details",
        headers=headers,
        json={"authorizedSignatory": None, "signatureImage": None},
    )
    assert clear_null.status_code == 200, clear_null.text

    after_clear = await client.get("/api/branch-details", headers=headers)
    assert after_clear.status_code == 200
    assert after_clear.json()["authorizedSignatory"] is None
    assert after_clear.json()["signatureImage"] is None


@pytest.mark.parametrize(
    "payload",
    [
        {"signatureImage": "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"},
        {"signatureImage": "https://example.com/signature.png"},
        {"signatureImage": "data:image/png;base64,!!!not-valid-base64!!!"},
        {"signatureImage": "data:image/png;base64,"},
        {"signatureImage": "data:image/png;base64," + ("A" * 200_000)},
        {"authorizedSignatory": "A" * 81},
    ],
)
async def test_branch_invalid_signature_or_signatory_returns_422(
    client: AsyncClient, gym_a: GymContext, payload: dict
):
    res = await client.put(
        "/api/branch-details",
        headers=make_csrf_headers(gym_a.owner_token),
        json=payload,
    )
    assert res.status_code == 422, res.text


async def test_other_gym_cannot_see_branch_signature_or_invoice(
    client: AsyncClient, gym_a: GymContext, gym_b: GymContext
):
    headers_a = make_csrf_headers(gym_a.owner_token)
    headers_b = make_csrf_headers(gym_b.owner_token)

    save_res = await client.put(
        "/api/branch-details",
        headers=headers_a,
        json={"authorizedSignatory": "Gym A Owner", "signatureImage": VALID_PNG_DATA_URL},
    )
    assert save_res.status_code == 200, save_res.text

    inv_res = await client.post(
        "/api/invoices",
        headers=headers_a,
        json=_invoice_body("Gym A Member"),
    )
    assert inv_res.status_code == 201, inv_res.text
    inv_id = inv_res.json()["id"]

    branch_b = await client.get("/api/branch-details", headers=headers_b)
    assert branch_b.status_code == 200, branch_b.text
    assert branch_b.json()["authorizedSignatory"] is None
    assert branch_b.json()["signatureImage"] is None

    foreign_inv = await client.get(f"/api/invoices/{inv_id}", headers=headers_b)
    assert foreign_inv.status_code == 404


async def test_each_branch_has_its_own_signature_on_invoice_details(
    client: AsyncClient, gym_a: GymContext
):
    headers = make_csrf_headers(gym_a.owner_token)
    default = (await client.get("/api/branch-details", headers=headers)).json()
    saved = await client.put(
        f"/api/branch-details/branch/{default['id']}",
        headers=headers,
        json={"authorizedSignatory": "Main Signer", "signatureImage": VALID_PNG_DATA_URL},
    )
    assert saved.status_code == 200, saved.text

    # An update without the signature fields keeps the signature.
    phone = await client.put("/api/branch-details", headers=headers, json={"phone": "9876543210"})
    assert phone.json()["authorizedSignatory"] == "Main Signer"

    made = await client.post(
        "/api/branch-details/branch",
        headers=headers,
        json={"gymName": "Second", "authorizedSignatory": "Second Signer", "signatureImage": VALID_JPEG_DATA_URL},
    )
    assert made.status_code == 201, made.text

    for branch_id, name, image in (
        (default["id"], "Main Signer", VALID_PNG_DATA_URL),
        (made.json()["id"], "Second Signer", VALID_JPEG_DATA_URL),
    ):
        res = await client.get(
            f"/api/branch-details/for-invoice?branch_id={branch_id}&include_logo=false", headers=headers
        )
        assert res.status_code == 200, res.text
        assert res.json()["authorizedSignatory"] == name
        assert res.json()["signatureImage"] == image
