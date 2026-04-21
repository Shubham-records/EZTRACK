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

from core.subscription import check_plan_limit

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
        aadhaar_hash = hash_aadhaar(raw_aadhar)
        
        ext_stmt = select(Member).where(
            Member.gymId == gym_id,
            Member.AadhaarHash == aadhaar_hash,
            Member.isDeleted == False,
        )
        ext_res = await db.execute(ext_stmt)
        if ext_res.scalars().first():
            raise ValueError("A member with this Aadhaar number already exists in this gym.")
            
        aadhaar_encrypted = encrypt_aadhaar(raw_aadhar)

    # 3. Create Member Record
    new_member = Member(
        gymId=gym_id,
        Name=data.Name,
        MembershipReceiptnumber=data.MembershipReceiptnumber,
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
    # CRIT-02: Retry on unique constraint conflict for MembershipReceiptnumber.
    # Two concurrent requests may get the same MAX+1 — the UNIQUE constraint
    # catches it; we re-query MAX and assign the next available number.
    for attempt in range(3):
        try:
            await db.flush()  # Provide ID for invoice
            break
        except IntegrityError as exc:
            if "MembershipReceiptnumber" not in str(exc.orig) and "uq_member_gym_receipt" not in str(exc.orig):
                raise
            if attempt == 2:
                raise ValueError("Could not assign a unique client number after 3 attempts. Please retry.") from exc
            await db.rollback()
            max_res = await db.execute(
                select(func.max(Member.MembershipReceiptnumber)).where(Member.gymId == gym_id)
            )
            new_member.MembershipReceiptnumber = (max_res.scalar() or 0) + 1
            db.add(new_member)

    # 4. Create invoice if payment info provided
    if data.LastPaymentAmount and getattr(data, 'LastPaymentAmount', 0) > 0:
        total_amount = float(data.LastPaymentAmount)
        paid = float(data.paidAmount) if getattr(data, 'paidAmount', None) is not None else total_amount
        
        await create_membership_invoice(
            db=db,
            gym_id=gym_id,
            gym_username=gym_username,
            member_id=str(new_member.id),
            member_name=new_member.Name,
            plan_type=data.PlanType,
            plan_period=data.PlanPeriod,
            last_payment_amount=total_amount,
            paid_amount=paid,
            payment_mode=data.paymentMode,
            admission_price=float(getattr(data, 'admissionPrice', 0) or 0),
            extra_amount=float(getattr(data, 'extraAmount', 0) or 0),
            pt_amount=float(getattr(data, 'ptAmount', 0) or 0) if getattr(data, 'ptPlanType', None) else 0.0,
            pt_plan_type=getattr(data, 'ptPlanType', None),
            pt_plan_period=getattr(data, 'ptPlanPeriod', None),
            invoice_type="New Admission"
        )
        
    return new_member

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
    
    member.Aadhaar = getattr(data, 'Aadhaar', member.Aadhaar)
    member.Remark = data.Remark
    member.Mobile = data.Mobile
    member.extraDays = data.extraDays
    member.agreeTerms = data.agreeTerms
    
    member.lastEditedBy = gym_username
    member.editReason = 'Re-Admission'
    
    if data.LastPaymentAmount and getattr(data, 'LastPaymentAmount', 0) > 0:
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
            admission_price=float(getattr(data, 'admissionPrice', 0) or 0),
            extra_amount=float(getattr(data, 'extraAmount', 0) or 0),
            pt_amount=float(getattr(data, 'ptAmount', 0) or 0) if getattr(data, 'ptPlanType', None) else 0.0,
            pt_plan_type=getattr(data, 'ptPlanType', None),
            pt_plan_period=getattr(data, 'ptPlanPeriod', None),
            invoice_type="Re-Admission"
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
    
    if data.LastPaymentAmount and getattr(data, 'LastPaymentAmount', 0) > 0:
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
            admission_price=0.0,
            extra_amount=float(getattr(data, 'extraAmount', 0) or 0),
            pt_amount=float(getattr(data, 'ptAmount', 0) or 0) if getattr(data, 'ptPlanType', None) else 0.0,
            pt_plan_type=getattr(data, 'ptPlanType', None),
            pt_plan_period=getattr(data, 'ptPlanPeriod', None),
            invoice_type="Renewal"
        )
        
    return member

