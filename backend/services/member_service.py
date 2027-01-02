# MED-S-12 (ACCEPTED): Transaction control is intentionally owned by the router, not the service.
# Keeping flush() in the service and commit() in the router lets the router atomically include
# the AuditQueue entry (added via log_audit) in the same transaction as the member write.
# Service methods call db.flush() to get IDs (needed for invoice FK and audit), then return.
# Callers must call db.commit() — this is documented and all current callers do so.

from fastapi import BackgroundTasks, HTTPException
from schemas.member import MemberUpdate
from core.audit_utils import log_audit
from datetime import timedelta

from typing import Optional, Dict, Any
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import func, text
from sqlalchemy.exc import IntegrityError
from datetime import date, datetime

from models import Member, GymSubscription, Gym
from core.format_utils import parse_date, format_date, safe_orm_to_dict
from core.gym_settings_defaults import GYM_SETTINGS_DEFAULTS
from core.aadhaar_crypto import encrypt_aadhaar, hash_aadhaar, decrypt_aadhaar, mask_aadhaar, AadhaarDecryptionError
from services.invoice_service import create_membership_invoice

from core.subscription import check_plan_limit, invalidate_plan_limit_cache, broadcast_plan_limit_invalidation

# The column is a 32-bit integer. Leave space, so that the next numbers also fit.
_MAX_CLIENT_NUMBER = 999999999


def _validate_client_number(number: int) -> None:
    """Raise ValueError when a client number is outside the permitted range."""
    if number < 0:
        raise ValueError("Client number must be 0 or more.")
    if number > _MAX_CLIENT_NUMBER:
        raise ValueError("Client number is too large.")


async def _lock_gym_member_counter(db: AsyncSession, gym_id: Any) -> None:
    """Lock the gym counter row without changing nextSeq."""
    # Use no session lock because production uses a transaction pooler.
    await db.execute(
        text("""
            INSERT INTO "GymMemberCounter" ("gymId", "nextSeq")
            VALUES (:gid, 1)
            ON CONFLICT ("gymId") DO UPDATE
                SET "nextSeq" = "GymMemberCounter"."nextSeq"
        """),
        {"gid": gym_id},
    )


async def check_gym_member_limit(db: AsyncSession, gym_id: str) -> bool:
    """Check if gym has reached member subscription limit. Raises HTTPException if exceeded."""
    await check_plan_limit(db, gym_id, "members")
    return True

async def process_member_creation(
    db: AsyncSession,
    gym_id: str,
    gym_username: str,
    data: Any,  # MemberCreate schema
    created_by: Optional[str] = None,
) -> Member:
    """
    Core business logic for creating a new member (admission).
    Handles dedup checking, subscription limits, aadhaar encryption, and invoice creation.
    """
    # 1. Subscription Check
    await check_gym_member_limit(db, gym_id)

    # 2. Aadhaar Dedup and Encryption
    aadhaar_encrypted = None
    aadhaar_hash = None
    if getattr(data, 'Aadhaar', None):
        raw_aadhar = str(data.Aadhaar).strip()
        aadhaar_hash = hash_aadhaar(raw_aadhar, gym_id=str(gym_id))

        ext_stmt = select(Member).where(
            Member.gymId == gym_id,
            Member.AadhaarHash == aadhaar_hash,
            Member.isDeleted == False,
        )
        ext_res = await db.execute(ext_stmt)
        if ext_res.scalars().first():
            raise ValueError("A member with this Aadhaar number already exists in this gym.")
            
        aadhaar_encrypted = encrypt_aadhaar(raw_aadhar)

    supplied_number = getattr(data, 'MembershipReceiptnumber', None)
    client_number_typed = bool(getattr(data, 'clientNumberTyped', False))
    if supplied_number is not None and client_number_typed:
        _validate_client_number(supplied_number)

    # 3. Assign MembershipReceiptnumber.
    # Lock the gym counter row first without a change to nextSeq.
    await _lock_gym_member_counter(db, gym_id)

    receipt_number = None

    # Without the flag, a number outside the range gets the next number.
    if supplied_number is not None and 0 < supplied_number <= _MAX_CLIENT_NUMBER:
        # Check in a new statement so it sees rows committed before the lock.
        # Include soft-deleted members because ix_member_gym_receipt covers all rows.
        taken_res = await db.execute(
            select(Member.id)
            .where(
                Member.gymId == gym_id,
                Member.MembershipReceiptnumber == supplied_number,
            )
            .limit(1)
        )
        if taken_res.first() is not None:
            if client_number_typed:
                raise ValueError(f"Client number {supplied_number} is already in use.")
        else:
            receipt_number = supplied_number

    if receipt_number is None:
        ctr_res = await db.execute(
            text("""
                INSERT INTO "GymMemberCounter" ("gymId", "nextSeq")
                VALUES (
                    :gid,
                    COALESCE((SELECT MAX("MembershipReceiptnumber") FROM "Member" WHERE "gymId" = :gid), 0) + 2
                )
                ON CONFLICT ("gymId") DO UPDATE
                    SET "nextSeq" = GREATEST(
                        "GymMemberCounter"."nextSeq" + 1,
                        COALESCE((SELECT MAX("MembershipReceiptnumber") FROM "Member" WHERE "gymId" = :gid), 0) + 2
                    )
                RETURNING "nextSeq" - 1
            """),
            {"gid": gym_id},
        )
        receipt_number = ctr_res.scalar()

    # 4. Create Member Record
    new_member = Member(
        gymId=gym_id,
        Name=data.Name,
        MembershipReceiptnumber=receipt_number,
        Gender=data.Gender,
        Age=data.Age,
        height=data.height,
        weight=data.weight,
        DateOfJoining=parse_date(data.DateOfJoining),
        DateOfReJoin=parse_date(data.DateOfReJoin),
        Billtype=data.Billtype,
        Address=data.Address,
        Whatsapp=data.Whatsapp,
        PlanPeriod=data.PlanPeriod,
        PlanType=data.PlanType,
        NextDuedate=parse_date(data.NextDuedate),
        Aadhaar=aadhaar_encrypted,
        AadhaarHash=aadhaar_hash,
        Remark=data.Remark,
        Mobile=data.Mobile,
        extraDays=data.extraDays,
        agreeTerms=data.agreeTerms,
        lastEditedBy=gym_username,
        editReason='New Admission',
    )
    
    db.add(new_member)
    # HIGH-B-08: GymMemberCounter guarantees collision-free sequence, so the retry loop
    # for MembershipReceiptnumber races is no longer needed. Keep a single flush+flush
    # pattern; any unexpected IntegrityError on other columns will propagate normally.
    try:
        await db.flush()  # Provide ID for invoice FK
        invalidate_plan_limit_cache(gym_id, "members")
    except IntegrityError as exc:
        orig_msg = str(exc.orig)
        if "uq_member_aadhaar_hash" in orig_msg:
            raise ValueError("A member with this Aadhaar number already exists in this gym.") from exc
        if "ix_member_gym_receipt" in orig_msg:
            raise ValueError(f"Client number {receipt_number} is already in use.") from exc
        raise ValueError("Could not create member due to a data conflict.") from exc

    # HIGH-AUDIT: removed broadcast_plan_limit_invalidation from here. 
    # It is now coalesced with dashboard invalidation in the router (member_mutation).

    # 4. Create invoice if payment info provided
    await _apply_member_payment(
        db, gym_id, gym_username, new_member, data,
        invoice_type="New Admission",
        admission_price=float(getattr(data, 'admissionPrice', 0) or 0),
        created_by=created_by,
    )
    return new_member


async def _apply_member_payment(
    db: AsyncSession,
    gym_id: str,
    gym_username: str,
    member: Member,
    data: Any,
    invoice_type: str,
    admission_price: float = 0.0,
    created_by: Optional[str] = None,
) -> None:
    """Create a membership invoice if payment data is present on data."""
    # The id of the bill that this request makes. The response sends it as createdInvoiceId.
    member.created_invoice_id = None
    raw_list_price = getattr(data, 'planListPrice', None)
    # A total of 0 with a list price is a 100% discount. It also makes a bill.
    full_discount = data.LastPaymentAmount == 0 and (raw_list_price or 0) > 0
    if not full_discount and not (data.LastPaymentAmount and data.LastPaymentAmount > 0):
        return
    total_amount = float(data.LastPaymentAmount)
    invoice_date = parse_date(getattr(data, 'LastPaymentDate', None)) or datetime.now().date()
    paid = float(data.paidAmount) if getattr(data, 'paidAmount', None) is not None else total_amount
    invoice = await create_membership_invoice(
        db=db,
        gym_id=gym_id,
        gym_username=gym_username,
        member_id=str(member.id),
        member_name=member.Name,
        plan_type=data.PlanType,
        plan_period=data.PlanPeriod,
        last_payment_amount=total_amount,
        paid_amount=paid,
        payment_mode=data.paymentMode,
        admission_price=admission_price,
        extra_amount=float(getattr(data, 'extraAmount', 0) or 0),
        pt_amount=float(getattr(data, 'ptAmount', 0) or 0) if getattr(data, 'ptPlanType', None) else 0.0,
        pt_plan_type=getattr(data, 'ptPlanType', None),
        pt_plan_period=getattr(data, 'ptPlanPeriod', None),
        invoice_type=invoice_type,
        invoice_date=invoice_date,
        plan_list_price=raw_list_price,
        created_by=created_by,
    )
    member.created_invoice_id = str(invoice.id)


async def process_re_admission(
    db: AsyncSession,
    gym_id: str,
    gym_username: str,
    data: Any,  # MemberCreate schema
    created_by: Optional[str] = None,
) -> Member:
    """Core logic for re-admitting a member."""
    if not getattr(data, 'MembershipReceiptnumber', None):
        raise ValueError("Client ID (MembershipReceiptnumber) required for re-admission")
        
    stmt = select(Member).where(
        Member.MembershipReceiptnumber == data.MembershipReceiptnumber,
        Member.gymId == gym_id
    )
    res = await db.execute(stmt)
    member = res.scalars().first()
    
    if not member:
        raise ValueError("Member not found")
        
    # Update member details
    member.Name = data.Name
    member.Gender = data.Gender
    member.Age = data.Age
    member.height = data.height
    member.weight = data.weight
    member.DateOfReJoin = parse_date(data.DateOfReJoin)
    member.Billtype = data.Billtype
    member.Address = data.Address
    member.Whatsapp = data.Whatsapp
    member.PlanPeriod = data.PlanPeriod
    member.PlanType = data.PlanType
    member.NextDuedate = parse_date(data.NextDuedate)
    
    raw_aadhaar = str(getattr(data, 'Aadhaar', None) or '').strip() or None
    if raw_aadhaar:
        new_hash = hash_aadhaar(raw_aadhaar, gym_id=str(member.gymId))
        if new_hash != member.AadhaarHash:
            ext_stmt = select(Member).where(
                Member.gymId == member.gymId,
                Member.AadhaarHash == new_hash,
                Member.isDeleted == False,
            )
            ext_res = await db.execute(ext_stmt)
            if ext_res.scalars().first():
                raise ValueError("A member with this Aadhaar number already exists in this gym.")
        member.Aadhaar = encrypt_aadhaar(raw_aadhaar)
        member.AadhaarHash = new_hash
    member.Remark = data.Remark
    member.Mobile = data.Mobile
    member.extraDays = data.extraDays
    member.agreeTerms = data.agreeTerms
    
    member.lastEditedBy = gym_username
    member.editReason = 'Re-Admission'

    await _apply_member_payment(
        db, gym_id, gym_username, member, data,
        invoice_type="Re-Admission",
        admission_price=float(getattr(data, 'admissionPrice', 0) or 0),
        created_by=created_by,
    )
    return member

async def process_renew_member(
    db: AsyncSession,
    gym_id: str,
    gym_username: str,
    data: Any,  # MemberCreate schema
    created_by: Optional[str] = None,
) -> Member:
    """Core logic for renewing a member."""
    if not getattr(data, 'MembershipReceiptnumber', None):
        raise ValueError("Client ID (MembershipReceiptnumber) required for renewal")
        
    stmt = select(Member).where(
        Member.MembershipReceiptnumber == data.MembershipReceiptnumber,
        Member.gymId == gym_id
    )
    res = await db.execute(stmt)
    member = res.scalars().first()
    
    if not member:
        raise ValueError("Member not found")
        
    # Update renewal details
    member.PlanPeriod = data.PlanPeriod
    member.PlanType = data.PlanType
    member.NextDuedate = parse_date(data.NextDuedate)
    if getattr(data, 'RenewalReceiptNumber', None) is not None:
        member.RenewalReceiptNumber = data.RenewalReceiptNumber
    
    member.Remark = data.Remark
    member.extraDays = data.extraDays
    
    member.lastEditedBy = gym_username
    member.editReason = 'Renewal'

    await _apply_member_payment(
        db, gym_id, gym_username, member, data,
        invoice_type="Renewal",
        admission_price=0.0,
        created_by=created_by,
    )
    return member



def calculate_member_status(member: Member, admission_expiry_days: int = GYM_SETTINGS_DEFAULTS["admissionExpiryDays"]) -> dict:
    today = datetime.now().date()
    status_data = {
        "computed_status":      member.status_computed or "Inactive",  # SW-08: prefer stored column
        "is_expired":           False,
        "days_until_expiry":    None,
        "admission_expiry_date": None,
        "is_admission_expired": False,
    }

    # NextDuedate is a native Date column — no parsing needed
    if member.NextDuedate:
        due_date = member.NextDuedate
        delta = (due_date - today).days
        status_data["days_until_expiry"] = delta

        # If stored column is missing, fall back to calculation
        if not member.status_computed:
            if due_date < today:
                status_data["computed_status"] = "Expired"
            else:
                status_data["computed_status"] = "Active"

        status_data["is_expired"] = (status_data["computed_status"] == "Expired")

        # A very large saved value must not fail the request after a bill is saved.
        admission_expiry_date = due_date + timedelta(
            days=min(admission_expiry_days, (date.max - due_date).days)
        )
        status_data["admission_expiry_date"] = format_date(admission_expiry_date)
        status_data["is_admission_expired"] = today > admission_expiry_date

    # If the member is soft-deleted/archived, override status to "Archived"
    if member.isDeleted:
        status_data["computed_status"] = "Archived"

    return status_data

def map_member_response(member: Member, admission_expiry_days: int = GYM_SETTINGS_DEFAULTS["admissionExpiryDays"], decrypt: bool = True, resolve_image: bool = True, mask_aadhaar_value: bool = True):
    """
    Map a Member ORM object to a response dict.

    PB-01: When decrypt=False (list views), Aadhaar is NOT decrypted — saves
    one Fernet decrypt call per member row. At 10K DAU with page_size=50,
    this eliminates 50 crypto operations per list request. Single-member
    detail views pass decrypt=True (default) to get the masked XXXX-XXXX-NNNN value.

    AUDIT-FIX (DATA-02): Uses explicit allowlist instead of __dict__.copy()
    to prevent leaking SQLAlchemy internals and sensitive fields.
    """
    # DATA-02: Explicit allowlist — never expose gymId, branchId, or ORM internals
    _MEMBER_ALLOWED_FIELDS = {
        'id', 'Name', 'MembershipReceiptnumber', 'Gender', 'Mobile', 'Whatsapp',
        'DateOfJoining', 'DateOfReJoin', 'NextDuedate', 'LastPaymentDate', 'LastPaymentAmount',
        'PlanType', 'PlanPeriod',
        'Address', 'Age', 'height', 'weight', 'EMAILID',
        'Aadhaar', 'imageUrl', 'hasImage',
        'RenewalReceiptNumber', 'agreeTerms', 'Remark',
        'extraDays', 'editReason', 'lastEditedBy',
        'isDeleted', 'createdAt', 'updatedAt',
        'ptPlanType', 'ptPlanPeriod', 'ptAmount',
        'clientNumber', 'Billtype',
    }
    m_dict = safe_orm_to_dict(member, _MEMBER_ALLOWED_FIELDS)
    m_dict['id'] = str(member.id)
    m_dict['_id'] = str(member.id)

    # Phone are String(15) in v2 — cast to str for safety
    for field in ('Mobile', 'Whatsapp'):
        val = m_dict.get(field)
        m_dict[field] = str(val) if val is not None else None

    # SEC-05 / SCH-07 / PB-01: Decrypt Fernet ciphertext only for detail views.
    # List views skip decryption entirely — Aadhaar is not shown in lists anyway.
    if decrypt:
        raw_aadhaar = m_dict.get('Aadhaar')
        if raw_aadhaar:
            try:
                plaintext = decrypt_aadhaar(raw_aadhaar)   # decrypt encrypted DB value
                m_dict['Aadhaar'] = mask_aadhaar(plaintext) if mask_aadhaar_value else plaintext
            except AadhaarDecryptionError:
                # SEC-5.3: Fail-loud: surface error to API caller so operator knows
                # decryption is broken for this member (key rotation mismatch or corruption).
                # Do NOT return None/null — that looks identical to "no Aadhaar stored".
                logger.error(
                    "SEC-5.3: Aadhaar decryption failed for member — "
                    "returning error sentinel. Check ENCRYPTION_KEY configuration."
                )
                m_dict['Aadhaar'] = "[DECRYPTION_ERROR]"
        else:
            m_dict['Aadhaar'] = None
    else:
        # PB-01: Skip decryption in list views — always null in list context
        m_dict['Aadhaar'] = None

    # Never return the HMAC hash to clients
    m_dict.pop('AadhaarHash', None)

    m_dict['hasImage'] = bool(getattr(member, 'hasImage', False))

    # Format all date fields as DD/MM/YYYY
    for field in ('DateOfJoining', 'DateOfReJoin', 'NextDuedate', 'LastPaymentDate'):
        m_dict[field] = format_date(getattr(member, field, None))

    status_info = calculate_member_status(member, admission_expiry_days)
    m_dict.update(status_info)
    # Keep MembershipStatus as an alias of computed_status for backward-compat with frontend
    m_dict['MembershipStatus'] = status_info['computed_status']

    if resolve_image:
        # 2.1 Read Path optimization: imageUrl is now a pre-computed signed URL
        m_dict['imageUrl'] = getattr(member, 'imageUrl', None)
    # else: caller resolves imageUrl asynchronously (SCALE-8)

    # WA-02 Phase 1: Derive latest payment info from joined data if available
    # Overrides the potentially stale denormalized columns in the Member object.
    if hasattr(member, 'latest_invoice_total'):
        m_dict['LastPaymentAmount'] = getattr(member, 'latest_invoice_total', None)
        m_dict['LastPaymentDate'] = format_date(getattr(member, 'latest_invoice_date', None))
    # The invoice PDF uses this id for its receipt number (same number as the Invoices page).
    if getattr(member, 'latest_invoice_id', None):
        m_dict['latestInvoiceId'] = member.latest_invoice_id
    if hasattr(member, 'latest_invoice_created_by'):
        m_dict['latestInvoiceCreatedBy'] = getattr(member, 'latest_invoice_created_by', None)
    if hasattr(member, 'latest_invoice_gst_percent'):
        m_dict['latestInvoiceGstPercent'] = getattr(member, 'latest_invoice_gst_percent', None)
    if hasattr(member, 'latest_invoice_gst_amount'):
        m_dict['latestInvoiceGstAmount'] = getattr(member, 'latest_invoice_gst_amount', None)
    # If not joined (e.g. detail view), we'll keep the current column values for now
    # or fetch them if null. For Phase 1, we prioritize the joined values.

    # PB-04 FIX: Return raw dict for performance in list views. 
    # For single detail routes, FastAPI's response_model will handle the final Pydantic validation.
    return m_dict

async def _apply_member_update(member: Member, update_data: MemberUpdate, current_gym: Gym, db: AsyncSession, background_tasks: BackgroundTasks = None):
    changed = {}
    date_keys = {'DateOfJoining', 'DateOfReJoin', 'LastPaymentDate', 'NextDuedate'}
    
    # Exclude unset fields by default, fallback to dict if older Pydantic
    try:
        updatable_data = update_data.model_dump(exclude_unset=True)
    except AttributeError:
        updatable_data = update_data.dict(exclude_unset=True)

    # Extra safety: remove keys we should never update directly
    for k in ['id', '_id', 'gymId', 'createdAt', 'updatedAt', 'lastEditedBy', 'tableData', 'isDeleted', 'deletedAt', 'AadhaarHash', 'hasImage', 'imageUrl']:
        updatable_data.pop(k, None)

    for key, value in updatable_data.items():
        key = str(key)  # Pyre2: key is `object` from dict — cast to str
        if key in ['id', '_id', 'gymId', 'isDeleted', 'deletedAt']:
            continue
        if hasattr(member, key):
            try:
                # WA-02 Phase 1: Block direct updates to denormalized payment fields
                if key in ['LastPaymentAmount', 'LastPaymentDate', 'RenewalReceiptNumber']:
                    continue

                # Value coercion
                if key == 'Aadhaar':
                    raw_aadhaar = str(value).strip() if value is not None and str(value).strip() != '' else None
                    if raw_aadhaar:
                        new_hash = hash_aadhaar(raw_aadhaar, gym_id=str(current_gym.id))
                        if new_hash != member.AadhaarHash:
                            ext_stmt = select(Member).where(
                                Member.gymId == current_gym.id,
                                Member.AadhaarHash == new_hash,
                                Member.isDeleted == False,
                            )
                            ext_res = await db.execute(ext_stmt)
                            if ext_res.scalars().first():
                                raise ValueError("A member with this Aadhaar number already exists in this gym.")
                        value = encrypt_aadhaar(raw_aadhaar)
                        if member.AadhaarHash != new_hash:
                            changed['AadhaarHash'] = {"from": member.AadhaarHash, "to": new_hash}
                            member.AadhaarHash = new_hash
                    else:
                        value = None
                        if member.AadhaarHash is not None:
                            changed['AadhaarHash'] = {"from": member.AadhaarHash, "to": None}
                            member.AadhaarHash = None
                elif key in ['Age', 'weight', 'MembershipReceiptnumber', 'RenewalReceiptNumber', 'extraDays']:
                    value = int(str(value)) if value is not None and str(value).strip() != '' else None
                    if key == 'MembershipReceiptnumber' and value is not None:
                        if value != member.MembershipReceiptnumber:
                            try:
                                _validate_client_number(value)
                            except ValueError as exc:
                                raise HTTPException(status_code=422, detail=str(exc)) from exc
                            await _lock_gym_member_counter(db, current_gym.id)
                            # Check in a new statement so it sees committed rows.
                            # Include deleted members because ix_member_gym_receipt covers all rows.
                            taken_res = await db.execute(
                                select(Member.id)
                                .where(
                                    Member.gymId == current_gym.id,
                                    Member.MembershipReceiptnumber == value,
                                    Member.id != member.id,
                                )
                                .limit(1)
                            )
                            if taken_res.first() is not None:
                                await db.rollback()
                                raise HTTPException(
                                    status_code=409,
                                    detail=f"Client number {value} is already in use.",
                                )
                elif key in ['LastPaymentAmount']:
                    value = float(str(value)) if value is not None and str(value).strip() != '' else None
                elif key in ['Mobile', 'Whatsapp']:
                    value = str(value) if value is not None and str(value).strip() != '' else None
                elif key in ['height']:
                    value = float(str(value)) if value is not None and str(value).strip() != '' else None
                elif key in date_keys:
                    value = parse_date(str(value) if value is not None else None)
                    
                old_val = getattr(member, key, None)
                if old_val != value:
                    # Do not log raw Aadhaar in audit 'changed' dict if it's the encrypted value
                    if key != 'Aadhaar':
                        changed[key] = {
                            "from": str(old_val) if hasattr(old_val, 'isoformat') else old_val,
                            "to": str(value) if hasattr(value, 'isoformat') else value
                        }
                    setattr(member, key, value)
            except (ValueError, TypeError) as exc:
                raise HTTPException(
                    status_code=422,
                    detail=f"Invalid value for field '{key}': {exc}",
                ) from exc
                
    member.lastEditedBy = current_gym.username
    member.editReason = updatable_data.get('editReason', update_data.editReason) or 'Update via Web'
    
    if changed:
        log_audit(db, current_gym.id, "Member", member.id, "UPDATE", changed, current_gym.username, background_tasks=background_tasks)
