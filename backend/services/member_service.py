# MED-S-12 (ACCEPTED): Transaction control is intentionally owned by the router, not the service.
# Keeping flush() in the service and commit() in the router lets the router atomically include
# the AuditQueue entry (added via log_audit) in the same transaction as the member write.
# Service methods call db.flush() to get IDs (needed for invoice FK and audit), then return.
# Callers must call db.commit() — this is documented and all current callers do so.
from typing import Optional, Dict, Any
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from datetime import datetime

from models import Member, GymSubscription
from core.format_utils import parse_date
from core.aadhaar_crypto import encrypt_aadhaar, hash_aadhaar
from services.invoice_service import create_membership_invoice

from core.subscription import check_plan_limit, invalidate_plan_limit_cache, broadcast_plan_limit_invalidation

async def check_gym_member_limit(db: AsyncSession, gym_id: str) -> bool:
    """Check if gym has reached member subscription limit. Raises HTTPException if exceeded."""
    await check_plan_limit(db, gym_id, "members")
    return True

async def process_member_creation(
    db: AsyncSession,
    gym_id: str,
    gym_username: str,
    data: Any  # MemberCreate schema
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

    # 3. Assign MembershipReceiptnumber — HIGH-B-08: atomic counter row replaces the
    # pg_advisory_xact_lock + MAX+1 pattern. The INSERT … ON CONFLICT UPDATE atomically
    # increments GymMemberCounter.nextSeq and returns the assigned number; no advisory
    # lock needed. For re-admission/renewal callers the caller may supply a specific
    # receipt number; this path is only taken for new admissions (MembershipReceiptnumber=None).
    if not getattr(data, 'MembershipReceiptnumber', None):
        from sqlalchemy import text as _t
        ctr_res = await db.execute(
            _t("""
                INSERT INTO "GymMemberCounter" ("gymId", "nextSeq")
                VALUES (:gid, 2)
                ON CONFLICT ("gymId") DO UPDATE
                    SET "nextSeq" = "GymMemberCounter"."nextSeq" + 1
                RETURNING "nextSeq" - 1
            """),
            {"gid": gym_id},
        )
        receipt_number = ctr_res.scalar()
    else:
        receipt_number = data.MembershipReceiptnumber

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
        MembershipExpiryDate=parse_date(data.MembershipExpiryDate),
        NextDuedate=parse_date(data.NextDuedate),
        # WA-02 Phase 1: Terminating writes to denormalized fields (LastPaymentAmount, Date, Receipt)
        # These will henceforth be derived from the Invoice system for consistency.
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
        raise ValueError(f"Could not create member: {exc.orig}") from exc

    # HIGH-AUDIT: removed broadcast_plan_limit_invalidation from here. 
    # It is now coalesced with dashboard invalidation in the router (member_mutation).

    # 4. Create invoice if payment info provided
    await _apply_member_payment(
        db, gym_id, gym_username, new_member, data,
        invoice_type="New Admission",
        admission_price=float(getattr(data, 'admissionPrice', 0) or 0),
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
) -> None:
    """Create a membership invoice if payment data is present on data."""
    if not (data.LastPaymentAmount and getattr(data, 'LastPaymentAmount', 0) > 0):
        return
    total_amount = float(data.LastPaymentAmount)
    paid = float(data.paidAmount) if getattr(data, 'paidAmount', None) is not None else total_amount
    await create_membership_invoice(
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
    )


async def process_re_admission(
    db: AsyncSession,
    gym_id: str,
    gym_username: str,
    data: Any # MemberCreate schema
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
    member.MembershipExpiryDate = parse_date(data.MembershipExpiryDate)
    member.NextDuedate = parse_date(data.NextDuedate)
    # WA-02 Phase 1: Stopped writes to Member.LastPayment*
    # member.LastPaymentDate = parse_date(data.LastPaymentDate)
    # member.LastPaymentAmount = data.LastPaymentAmount
    # member.RenewalReceiptNumber = data.RenewalReceiptNumber
    
    raw_aadhaar = str(getattr(data, 'Aadhaar', None) or '').strip() or None
    if raw_aadhaar:
        member.Aadhaar = encrypt_aadhaar(raw_aadhaar)
        member.AadhaarHash = hash_aadhaar(raw_aadhaar, gym_id=str(member.gymId))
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
    )
    return member

async def process_renew_member(
    db: AsyncSession,
    gym_id: str,
    gym_username: str,
    data: Any # MemberCreate schema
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
    member.MembershipExpiryDate = parse_date(data.MembershipExpiryDate)
    member.NextDuedate = parse_date(data.NextDuedate)
    # WA-02 Phase 1: Stopped writes to Member.LastPayment*
    # member.LastPaymentDate = parse_date(data.LastPaymentDate)
    # member.LastPaymentAmount = data.LastPaymentAmount
    # member.RenewalReceiptNumber = data.RenewalReceiptNumber
    
    member.Remark = data.Remark
    member.extraDays = data.extraDays
    
    member.lastEditedBy = gym_username
    member.editReason = 'Renewal'

    await _apply_member_payment(
        db, gym_id, gym_username, member, data,
        invoice_type="Renewal",
        admission_price=0.0,
    )
    return member

