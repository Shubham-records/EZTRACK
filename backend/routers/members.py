import asyncio
import logging
from fastapi import APIRouter, Depends, HTTPException, status, Request, UploadFile, File, BackgroundTasks
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import update, delete, desc, or_, func, String, lateral, true
from sqlalchemy.exc import IntegrityError
from typing import List, Optional
from datetime import datetime, date, timedelta

from core.database import get_async_db
from core.dependencies import get_current_gym, require_owner_or_manager, require_owner, get_branch_filter, get_caller_role, get_bill_creator, invalidate_member_branch_cache
from core.format_utils import parse_date, format_date, safe_orm_to_dict, normalize_phone
from core.cache import get_async_gym_settings, LRUTTLCache, broadcast_member_mutation
from core.bill_gst import included_gst
from core.gym_settings_defaults import effective_setting
from core.aadhaar_crypto import encrypt_aadhaar, decrypt_aadhaar, hash_aadhaar, mask_aadhaar, AadhaarDecryptionError
from models import Gym, Member, Invoice, GymSettings, PaymentEvent, GymSubscription
from schemas.member import MemberCreate, MemberResponse, MemberUpdate, DuplicateSearchRequest, BulkDuplicateCheckRequest
from schemas.bulk import BulkDeleteRequest, MemberBulkUpdateItem, BulkUpdateRequest
from core.audit_utils import log_audit
from services.member_service import process_member_creation, process_re_admission, process_renew_member, calculate_member_status, map_member_response, _apply_member_update
from core.rate_limit import rate_limit
from core.idempotency import IdempotentRoute
from services.whatsapp.bills import add_offline_bill_message
from pydantic import field_validator

logger = logging.getLogger(__name__)
router = APIRouter(route_class=IdempotentRoute)

# PB-04: Per-gym member count cache (5 min TTL) to avoid full-table count on every page
_member_count_cache = LRUTTLCache(maxsize=500, ttl=300)
# HIGH-B-01: Per-gym list-payload cache (60 s TTL) — avoids O(page_size) lateral-join
# index dives on repeated list reads. Key includes all filter/page dimensions.
# Invalidated per-gym on every member write path via _invalidate_member_caches_for_gym.
_member_list_cache = LRUTTLCache(maxsize=2000, ttl=60)


def _invalidate_member_caches_for_gym(gym_id: str) -> None:
    """Drop cached member list pages and count for a specific gym.

    BUG-A/BUG-D FIX: Previously .clear() wiped the entire multi-tenant cache.
    Now uses pop_by_prefix to only evict the mutated gym's entries.
    Also imported by core/cache.py::gym_changed_callback for cross-worker
    invalidation via pg_notify 'member_mutation' events.
    """
    prefix = f"{gym_id}:"
    _member_list_cache.pop_by_prefix(prefix)
    _member_count_cache.pop_by_prefix(prefix)
    # Also drop the bare gym_id key used by count cache
    _member_count_cache.pop(gym_id, None)


async def _attach_latest_invoice(
    db: AsyncSession, gym_id, member: Member, just_billed: bool = False
) -> Member:
    """Attach latest non-deleted Invoice total/date so map_member_response populates payment fields.

    just_billed: use the invoice created last. A bill can have an earlier date than an older bill.
    """
    order = [desc(Invoice.invoiceDate), desc(Invoice.createdAt)]
    if just_billed:
        order.reverse()
    inv_stmt = (
        select(
            Invoice.id.label("latest_invoice_id"),
            Invoice.total.label("latest_invoice_total"),
            Invoice.invoiceDate.label("latest_invoice_date"),
            Invoice.lastEditedBy.label("latest_invoice_created_by"),
            Invoice.gstPercent.label("latest_invoice_gst_percent"),
        )
        .where(
            Invoice.gymId == gym_id,
            Invoice.memberId == member.id,
            Invoice.isDeleted == False,
        )
        .order_by(*order)
        .limit(1)
    )
    inv_res = await db.execute(inv_stmt)
    row = inv_res.first()
    if row is not None:
        member.latest_invoice_total = float(row.latest_invoice_total) if row.latest_invoice_total is not None else None
        member.latest_invoice_date = row.latest_invoice_date
        member.latest_invoice_id = str(row.latest_invoice_id) if row.latest_invoice_id else None
        member.latest_invoice_created_by = row.latest_invoice_created_by
        member.latest_invoice_gst_percent = float(row.latest_invoice_gst_percent) if row.latest_invoice_gst_percent is not None else None
        member.latest_invoice_gst_amount = float(included_gst(row.latest_invoice_total, row.latest_invoice_gst_percent))
    else:
        member.latest_invoice_total = None
        member.latest_invoice_date = None
        member.latest_invoice_id = None
        member.latest_invoice_created_by = None
        member.latest_invoice_gst_percent = None
        member.latest_invoice_gst_amount = None
    return member









@router.get("/generate-client-number")
async def generate_client_number(current_gym: Gym = Depends(get_current_gym), db: AsyncSession = Depends(get_async_db), background_tasks: BackgroundTasks = None):
    """Generate the next available client number for preview (read-only).

    BN-CRIT-1 FIX: Reads GymMemberCounter.nextSeq instead of MAX+1.
    The counter is the single source of truth for sequence assignment —
    only process_member_creation() increments it atomically.
    This endpoint only peeks at the next value for UI preview; it does NOT
    claim the number. Two concurrent admissions will both see the same preview
    value but the actual assignment is collision-free via the UPSERT in
    process_member_creation.
    """
    try:
        from sqlalchemy import text as _t
        ctr_res = await db.execute(
            _t('SELECT "nextSeq" FROM "GymMemberCounter" WHERE "gymId" = :gid'),
            {"gid": current_gym.id},
        )
        row = ctr_res.first()
        
        max_res = await db.execute(
            select(func.max(Member.MembershipReceiptnumber)).where(
                Member.gymId == current_gym.id,
            )
        )
        max_number = max_res.scalar() or 0
        
        if row:
            # If the counter is lagging behind the actual max number in the database,
            # we preview the actual max + 1.
            next_number = max(row[0], max_number + 1)
        else:
            next_number = max_number + 1

        return {"clientNumber": next_number}
    except Exception as e:
        logger.error(str(e))
        raise HTTPException(status_code=500, detail="Operation failed. Please try again.")




@router.get("")
@router.get("/")
@rate_limit("200/minute")
async def get_members(
    request: Request,
    page: int = 1,
    page_size: int = 30,
    search: str = "",
    status_filter: str = "",
    show_deleted: bool = False,
    cursor: Optional[str] = None, # PB-04: Keyset pagination cursor (createdAt ISO string)
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    branch_filter: list | None = Depends(get_branch_filter),
    background_tasks: BackgroundTasks = None
):
    # ARCH-06: Enforce max page_size=500, no page_size=0 bypass
    page_size = max(1, min(page_size, 500))
    # FIX: use cache.py (10-min TTL) instead of raw DB query for GymSettings
    settings = await get_async_gym_settings(current_gym.id, db)
    admission_expiry_days = effective_setting(settings, "admissionExpiryDays")

    # SEC-02: STAFF with no branch assignments have no data access
    if branch_filter is not None and len(branch_filter) == 0:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="No branch access assigned. Contact your manager.")

    # Base query for data (PB-04: optimized keyset order)
    stmt = select(Member).where(
        Member.gymId == current_gym.id,
        Member.isDeleted == show_deleted
    )

    # SEC-02: Filter by allowed branches for STAFF (None = all branches for OWNER/MANAGER)
    if branch_filter is not None:
        stmt = stmt.where(or_(Member.branchId.in_(branch_filter), Member.branchId.is_(None)))

    # BN-R01-FIX: Use a LATERAL join with LIMIT 1 so PostgreSQL can use
    # idx_invoice_member_latest (memberId, createdAt DESC) per result-page row.
    # The previous DISTINCT ON subquery read ALL gym invoices before deduplication
    # (80× the Member row count at 8 invoices/member avg) and could not use the
    # partial index because the subquery lacked per-member correlation.
    latest_inv_lateral = (
        select(
            Invoice.total.label("total"),
            Invoice.invoiceDate.label("invoiceDate"),
        )
        .where(
            Invoice.gymId == current_gym.id,
            Invoice.memberId == Member.id,  # correlation — enables index scan per member
            Invoice.isDeleted == False,
        )
        .order_by(desc(Invoice.createdAt))
        .limit(1)
        .lateral("latest_inv")
    )

    stmt = stmt.outerjoin(latest_inv_lateral, true()).add_columns(
        latest_inv_lateral.c.total.label("latest_invoice_total"),
        latest_inv_lateral.c.invoiceDate.label("latest_invoice_date"),
    )

    # Base query for count
    count_stmt = select(func.count(Member.id)).where(
        Member.gymId == current_gym.id,
        Member.isDeleted == show_deleted
    )
    # SEC-02: Apply same branch filter to count
    if branch_filter is not None:
        count_stmt = count_stmt.where(or_(Member.branchId.in_(branch_filter), Member.branchId.is_(None)))

    # Apply filters
    if search:
        # AUDIT-FIX (INJ-03): Escape backslash first, then ILIKE wildcards.
        # Without escaping backslash first, \\% becomes \\\\% which PostgreSQL
        # interprets as literal \\ + unescaped % (wildcard injection).
        safe_search = search.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
        search_term = f"%{safe_search}%"
        filter_clause = or_(
            Member.Name.ilike(search_term),
            Member.Mobile.ilike(search_term),
            Member.Whatsapp.ilike(search_term),
            Member.MembershipReceiptnumber.cast(String).ilike(search_term),
        )
        stmt = stmt.where(filter_clause)
        count_stmt = count_stmt.where(filter_clause)

    if status_filter:
        # SW-08: Use stored column for index-backed filtering
        stmt = stmt.where(Member.status_computed == status_filter)
        count_stmt = count_stmt.where(Member.status_computed == status_filter)

    # BN-MED-1 FIX: Only cache total count when there's no search query.
    # Caching every keystroke pollutes the 500-item LRU cache instantly.
    # CRIT-03: cache key must include branch_filter so STAFF sees their own count.
    branch_key = ",".join(sorted(str(b) for b in branch_filter)) if branch_filter else "all"
    # show_deleted must be in the key, or archived and live lists share entries.
    cache_key = f"{current_gym.id}:{branch_key}:{status_filter}:{int(show_deleted)}"
    
    if search:
        res_count = await db.execute(count_stmt)
        total = res_count.scalar() or 0
    else:
        cached_count_entry = _member_count_cache.get(cache_key)
        if cached_count_entry:
            total = cached_count_entry["data"]
        else:
            res_count = await db.execute(count_stmt)
            total = res_count.scalar() or 0
            _member_count_cache.set(cache_key, {"data": total, "ts": datetime.now()})

    # HIGH-B-01: Check list-payload cache before running the lateral-join query
    # Searches are never cached: the key has no search term, so a cached
    # unfiltered page would be returned for every search.
    list_cache_key = f"{cache_key}:{page}:{page_size}:{cursor or ''}"
    if not search:
        cached_list = _member_list_cache.get(list_cache_key)
        if cached_list is not None:
            return cached_list

    # PB-04: Keyset pagination
    if cursor:
        cursor_date = parse_date(cursor)
        if cursor_date:
            stmt = stmt.where(Member.createdAt < cursor_date)
            # When using cursor, ignore OFFSET
            offset = 0
        else:
            offset = (page - 1) * page_size
    else:
        offset = (page - 1) * page_size

    # Fetch page_size + 1 to determine hasMore
    stmt = stmt.order_by(Member.createdAt.desc()).offset(offset).limit(page_size + 1)
    res = await db.execute(stmt)
    rows = res.all()
    
    has_more = len(rows) > page_size
    page_rows = rows[:page_size]
    
    members = []
    for row in page_rows:
        m = row[0] # The Member object
        
        # Override the old static columns with the live dynamic data from the lateral join
        # so the frontend list view displays accurate Latest Payment info
        m.LastPaymentAmount = row.latest_invoice_total if row.latest_invoice_total is not None else getattr(m, 'LastPaymentAmount', None)
        m.LastPaymentDate = row.latest_invoice_date if row.latest_invoice_date is not None else getattr(m, 'LastPaymentDate', None)
        
        members.append(m)
    
    total_pages = (total + page_size - 1) // page_size if page_size > 0 else 1
    next_cursor = members[-1].createdAt.isoformat() if members and members[-1].createdAt else None

    # SCALE-8: Build dicts first (sync, no image URL), then resolve image URLs concurrently (async)
    import asyncio
    from core.storage import async_get_signed_url_or_none
    member_dicts = [map_member_response(m, admission_expiry_days, decrypt=False, resolve_image=False) for m in members]
    image_keys = [getattr(m, 'imageStorageKey', None) or getattr(m, 'imageUrl', None) for m in members]
    # BN-MED-2 FIX: Bound concurrent signed-URL generation with a Semaphore (max 20)
    # Also skip resolution if image key is empty to avoid useless calls.
    sem = asyncio.Semaphore(20)
    async def _resolve_image(k):
        if not k:
            return None
        if k.startswith("http://") or k.startswith("https://"):
            return k
        async with sem:
            return await async_get_signed_url_or_none(k)
            
    resolved_urls = await asyncio.gather(*[_resolve_image(k) for k in image_keys])
    for m_dict, url in zip(member_dicts, resolved_urls):
        m_dict['imageUrl'] = url

    response_payload = {
        "data":       member_dicts,
        "total":      total,
        "page":       page,
        "pageSize":   page_size,
        "totalPages": total_pages,
        "hasMore":    has_more,
        "nextCursor": next_cursor
    }
    if not search:
        _member_list_cache.set(list_cache_key, response_payload)
    return response_payload


@router.get("/export", dependencies=[Depends(require_owner)])
@rate_limit("3/hour")  # SEC-15: 3 exports per hour, keyed on gym_id — not per-session
async def export_members(
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    page: int = 1,
    page_size: int = 200,
    background_tasks: BackgroundTasks = None,
):
    """
    SEC-MED-01: Paginated PII export for gym owners only.
    - Max 200 records per call (was 1,000) — reduces blast radius of a compromised session.
    - Deleted members are excluded — no PII of soft-deleted records is exported.
    - Every call is audit-logged with page, page_size, and actual record count.
    - Rate limit: 3 calls/hour per gym (not per session) via slowapi gym_id key.
    """
    page_size = min(max(page_size, 1), 200)  # clamp: 1..200
    page = max(page, 1)
    offset = (page - 1) * page_size

    settings = await get_async_gym_settings(current_gym.id, db)
    admission_expiry_days = effective_setting(settings, "admissionExpiryDays")

    base_where = (Member.gymId == current_gym.id, Member.isDeleted == False)

    count_res = await db.execute(select(func.count(Member.id)).where(*base_where))
    total = count_res.scalar() or 0

    stmt = (
        select(Member)
        .where(*base_where)
        .order_by(Member.createdAt.desc())
        .offset(offset)
        .limit(page_size)
    )
    res = await db.execute(stmt)
    members = res.scalars().all()

    # SEC-15: Audit every export page — who, when, which page, how many records
    log_audit(db, current_gym.id, "Member", "bulk", "EXPORT",
              {"page": page, "page_size": page_size, "record_count": len(members)},
              current_gym.username, background_tasks=background_tasks)
    await db.commit()

    total_pages = (total + page_size - 1) // page_size if page_size > 0 else 1
    return {
        "data":       [map_member_response(m, admission_expiry_days, decrypt=False) for m in members],
        "total":      total,
        "page":       page,
        "pageSize":   page_size,
        "totalPages": total_pages,
    }


@router.post("/search-duplicates")
async def search_duplicates(data: DuplicateSearchRequest, current_gym: Gym = Depends(get_current_gym), db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None
):
    """Search for potential duplicates based on Name, Mobile, Whatsapp, or Aadhaar.

    SEC-NEW-09: Returns minimal fields only — {id, Name, masked_phone}.
    Full member objects must NOT be returned here; this endpoint is accessible to all
    authenticated roles including STAFF and could leak sensitive data if it returned
    phone numbers, addresses, or masked Aadhaar to lower-privilege callers.

    ARCH-NEW-05: Aadhaar matching now uses AadhaarHash (HMAC) — the Aadhaar column
    stores Fernet ciphertext which can never match a raw 12-digit number.
    """
    name = data.Name
    mobile = data.Mobile
    whatsapp = data.Whatsapp
    aadhaar = data.Aadhaar

    if not any([name, mobile, whatsapp, aadhaar]):
        return []

    conditions = []
    if name:
        conditions.append(Member.Name == name)
    if mobile:
        conditions.append(Member.Mobile == str(mobile))
    if whatsapp:
        conditions.append(Member.Whatsapp == str(whatsapp))
    if aadhaar:
        conditions.append(Member.AadhaarHash == hash_aadhaar(str(aadhaar).strip(), gym_id=str(current_gym.id)))
            
    if not conditions:
        return []

    # Find matches
    stmt = select(Member).where(
        Member.gymId == current_gym.id,
        or_(*conditions)
    )
    res = await db.execute(stmt)
    matches = res.scalars().all()

    # SEC-NEW-09: Return minimal safe fields only — no phone numbers, no addresses, no Aadhaar
    return [
        {
            "id": m.id,
            "Name": m.Name,
            "MembershipReceiptnumber": m.MembershipReceiptnumber,
        }
        for m in matches
    ]

@router.post("/check-duplicates")
async def check_duplicates(data: BulkDuplicateCheckRequest, current_gym: Gym = Depends(get_current_gym), db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None
):
    """Check for duplicate members before import. Uses batched queries instead of N+1."""
    members_list = [m.model_dump() for m in data.members]
    conflicts = []
    clean = []

    # Collect all names and phone numbers from the import batch
    all_names = {m.get("Name", "").strip() for m in members_list if m.get("Name")}
    all_phones = set()
    for m in members_list:
        if m.get("Mobile"):
            all_phones.add(str(m["Mobile"]))
        if m.get("Whatsapp"):
            all_phones.add(str(m["Whatsapp"]))

    # Two queries instead of N
    existing_by_name = {}
    if all_names:
        n_stmt = select(Member).where(
            Member.gymId == current_gym.id,
            Member.Name.in_(all_names),
        )
        n_res = await db.execute(n_stmt)
        rows = n_res.scalars().all()
        for r in rows:
            existing_by_name[r.Name] = r

    existing_by_phone = {}
    if all_phones:
        p_stmt = select(Member).where(
            Member.gymId == current_gym.id,
            or_(Member.Mobile.in_(all_phones), Member.Whatsapp.in_(all_phones)),
        )
        p_res = await db.execute(p_stmt)
        rows = p_res.scalars().all()
        for r in rows:
            if r.Mobile:
                existing_by_phone[r.Mobile] = r
            if r.Whatsapp:
                existing_by_phone[r.Whatsapp] = r

    # Match each import row against the pre-fetched sets
    for member_data in members_list:
        name = member_data.get("Name", "").strip()
        mobile = str(member_data.get("Mobile", "")) if member_data.get("Mobile") else None
        whatsapp = str(member_data.get("Whatsapp", "")) if member_data.get("Whatsapp") else None

        existing = existing_by_name.get(name)
        matched_on = "Name"
        if not existing and mobile:
            existing = existing_by_phone.get(mobile)
            matched_on = "Mobile/Whatsapp"
        if not existing and whatsapp:
            existing = existing_by_phone.get(whatsapp)
            matched_on = "Mobile/Whatsapp"

        if existing:
            # SEC-NEW-09: Return minimal safe fields only
            conflicts.append({
                "importData": member_data,
                "existingMember": {
                    "id": existing.id,
                    "Name": existing.Name,
                    "maskedPhone": "******" + existing.Mobile[-4:] if existing.Mobile and len(existing.Mobile) >= 4 else None,
                    "DateOfJoining": format_date(existing.DateOfJoining),
                },
                "matchedOn": matched_on,
            })
        else:
            clean.append(member_data)

    return {
        "conflicts": conflicts,
        "clean": clean,
        "conflictCount": len(conflicts),
        "cleanCount": len(clean),
    }


@router.post("/bulk-create", status_code=202)
@rate_limit("5/minute")
async def bulk_create_members(
    request: Request,
    data: dict,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
    _rbac=Depends(require_owner_or_manager),
):
    """SW-06: Bulk create members — returns 202 with jobId, processes in background."""
    import asyncio
    from core.background import create_job

    members_list = data.get("members", [])

    # SEC-14: Enforce maxMembers subscription limit (runs inline before 202)
    sub_stmt = select(GymSubscription).where(
        GymSubscription.gymId == current_gym.id
    )
    sub_res = await db.execute(sub_stmt)
    subscription = sub_res.scalars().first()
    
    if subscription and subscription.maxMembers and subscription.maxMembers > 0:
        c_stmt = select(func.count(Member.id)).where(
            Member.gymId == current_gym.id,
            Member.isDeleted == False,
        )
        c_res = await db.execute(c_stmt)
        current_count = c_res.scalar() or 0
        
        remaining = subscription.maxMembers - current_count
        if remaining <= 0:
            raise HTTPException(
                status_code=status.HTTP_402_PAYMENT_REQUIRED,
                detail=f"Member limit reached ({subscription.maxMembers}). Upgrade your plan to add more members.",
            )
        if len(members_list) > remaining:
            raise HTTPException(
                status_code=status.HTTP_402_PAYMENT_REQUIRED,
                detail=f"Import would exceed member limit. You can add {remaining} more members (limit: {subscription.maxMembers}).",
            )

    gym_id = current_gym.id
    gym_username = current_gym.username

    async def _member_batch_fn(bg_db, batch):
        for member_data in batch:
            raw_aadhaar = str(member_data.get("Aadhaar")).strip() if member_data.get("Aadhaar") else None
            aadhaar_encrypted = encrypt_aadhaar(raw_aadhaar) if raw_aadhaar else None
            aadhaar_hash = hash_aadhaar(raw_aadhaar, gym_id=str(gym_id)) if raw_aadhaar else None
            new_member = Member(
                gymId=gym_id,
                Name=member_data.get("Name"),
                MembershipReceiptnumber=member_data.get("MembershipReceiptnumber"),
                Gender=member_data.get("Gender"),
                Age=int(member_data.get("Age")) if member_data.get("Age") else None,
                height=float(member_data.get("height")) if member_data.get("height") else None,
                weight=int(member_data.get("weight")) if member_data.get("weight") else None,
                DateOfJoining=parse_date(member_data.get("DateOfJoining")),
                DateOfReJoin=parse_date(member_data.get("DateOfReJoin")),
                Billtype=member_data.get("Billtype"),
                Address=member_data.get("Address"),
                Whatsapp=normalize_phone(str(member_data.get("Whatsapp"))) if member_data.get("Whatsapp") else None,
                PlanPeriod=member_data.get("PlanPeriod"),
                PlanType=member_data.get("PlanType"),
                NextDuedate=parse_date(member_data.get("NextDuedate")),
                Aadhaar=aadhaar_encrypted,
                AadhaarHash=aadhaar_hash,
                Remark=member_data.get("Remark"),
                Mobile=normalize_phone(str(member_data.get("Mobile"))) if member_data.get("Mobile") else None,
                extraDays=int(member_data.get("extraDays") or 0),
                agreeTerms=member_data.get("agreeTerms") in [True, "true", "True", "1", 1],
                lastEditedBy=gym_username,
                editReason='Bulk Import',
            )
            bg_db.add(new_member)
        await bg_db.flush()

    from core.bulk import bulk_runner

    # Small imports (≤100 rows) — process inline for snappy UX
    if len(members_list) <= 100:
        created, failed = await bulk_runner(
            members_list, _member_batch_fn,
            gym_id=gym_id, job_label="bulk_create_members",
            inline=True, db=db
        )
        
        # WA-audit: audit the inline path — previously no audit was logged for ≤100 rows
        log_audit(db, current_gym.id, "Member", "bulk", "BULK_CREATE",
                  {"created": created, "failed": failed, "total": len(members_list)},
                  current_gym.username, background_tasks=background_tasks)
        await db.commit()
        await broadcast_member_mutation(str(current_gym.id), db)
        return {"message": f"Created {created} members, {failed} failed", "count": created, "failed": failed}

    # Large imports (>100 rows) — offload to background task
    job_id = await create_job(db, current_gym.id, "bulk_create_members", total=len(members_list))

    async def _bg_bulk_create_members():
        await bulk_runner(
            members_list, _member_batch_fn,
            gym_id=gym_id, job_id=job_id, job_label="bulk_create_members",
        )
        # WA-04: invalidate caches after import
        # BUG-14 FIX: single coalesced invalidation
        await broadcast_member_mutation(str(gym_id))

    if background_tasks:
        background_tasks.add_task(_bg_bulk_create_members)
    else:
        asyncio.create_task(_bg_bulk_create_members())

    return {"jobId": job_id, "message": f"Import of {len(members_list)} members started in background. Poll GET /api/jobs/{job_id} for status."}


@router.post("/bulk-delete")
async def bulk_delete_members(
    data: BulkDeleteRequest,  # AUDIT-FIX (RBAC-04): typed schema, not raw dict
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
    _rbac=Depends(require_owner_or_manager)
):
    """Bulk delete members (soft-delete). Capped at 500 IDs per request."""
    ids = data.ids
    if not ids:
        raise HTTPException(status_code=400, detail="No IDs provided")
    
    try:
        from datetime import datetime, timezone
        
        # Soft delete instead of hard delete
        stmt = update(Member).where(
            Member.id.in_(ids),
            Member.gymId == current_gym.id
        ).values(isDeleted=True, deletedAt=datetime.now(timezone.utc))
        
        result = await db.execute(stmt)

        # WA-1: single summarized audit entry instead of N individual ones
        log_audit(db, current_gym.id, "Member", "bulk", "DELETE",
                  {"count": result.rowcount, "requestedIds": len(ids)},
                  current_gym.username, background_tasks=background_tasks)
        await db.commit()
        await broadcast_member_mutation(str(current_gym.id), db)
        return {"message": f"Deleted {result.rowcount} members", "count": result.rowcount}
    except Exception as e:
        await db.rollback()
        logger.error(str(e))
        raise HTTPException(status_code=500, detail="Operation failed. Please try again.")


@router.post("/bulk-update")
async def bulk_update_members(
    data: BulkUpdateRequest,  # SEC-VULN-02: typed schema prevents mass assignment
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
    _rbac=Depends(require_owner_or_manager),
):
    """Bulk update members from import merge. Requires MANAGER+.
    SEC-VULN-02: Uses BulkUpdateRequest typed schema — only allowlisted fields
    can be set. gymId, AadhaarHash, isDeleted, status_computed, branchId are blocked.
    """
    ids_to_update = [m.id for m in data.members if m.id]
    if not ids_to_update:
        return {"message": "Updated 0 members", "count": 0}

    stmt = select(Member).where(Member.id.in_(ids_to_update), Member.gymId == current_gym.id)
    res = await db.execute(stmt)
    members_map = {str(m.id): m for m in res.scalars().all()}

    updated_count = 0
    for member_update in data.members:
        member_id = str(member_update.id)
        if not member_id or member_id not in members_map:
            continue

        member = members_map[member_id]
        update_data = member_update.model_dump(exclude_unset=True, exclude={"id"})
        for key, value in update_data.items():
            if value is not None and hasattr(member, key):
                old_val = getattr(member, key, None)
                if old_val != value:
                    if key in ['Mobile', 'Whatsapp']:
                        value = normalize_phone(str(value))
                    setattr(member, key, value)

        member.lastEditedBy = current_gym.username
        member.editReason = 'Bulk Update/Merge'
        updated_count += 1

    log_audit(db, current_gym.id, "Member", "bulk", "UPDATE",
              {"count": updated_count}, current_gym.username, background_tasks=background_tasks)
    await db.commit()
    await broadcast_member_mutation(str(current_gym.id), db)
    return {"message": f"Updated {updated_count} members", "count": updated_count}

@router.post("/re-admission", status_code=status.HTTP_200_OK)
async def re_admission(
    data: MemberCreate, 
    request: Request,
    current_gym: Gym = Depends(get_current_gym), 
    db: AsyncSession = Depends(get_async_db),
    caller_info: tuple = Depends(get_caller_role),
    bill_creator: str = Depends(get_bill_creator),
    background_tasks: BackgroundTasks = None,
):
    """Re-activate a member and create invoice. STAFF allowed to process readmissions."""
    try:
        member = await process_re_admission(
            db=db,
            gym_id=current_gym.id,
            gym_username=current_gym.username,
            data=data,
            created_by=bill_creator,
        )
    except ValueError as e:
        error_msg = str(e)
        if "not found" in error_msg:
            raise HTTPException(status_code=404, detail=error_msg)
        else:
            raise HTTPException(status_code=400, detail=error_msg)

    # ONE commit for both member update + invoice (atomic)
    try:
        await db.flush()  # populate IDs for audit
        log_audit(db, current_gym.id, "Member", member.id, "UPDATE",
                  {"action": "Re-Admission", "PlanType": data.PlanType, "PlanPeriod": data.PlanPeriod},
                  current_gym.username, background_tasks=background_tasks)
        await add_offline_bill_message(
            db, request.headers, current_gym.id, member.created_invoice_id, bill_creator
        )
        await db.commit()
    except Exception:
        await db.rollback()
        raise

    await broadcast_member_mutation(str(current_gym.id), db)
    await db.refresh(member)
    await _attach_latest_invoice(db, current_gym.id, member, just_billed=True)
    # MED-04: Fernet decrypt + boto3 signing are CPU/IO-bound — run in thread pool
    settings = await get_async_gym_settings(current_gym.id, db)
    admission_expiry_days = effective_setting(settings, "admissionExpiryDays")
    response_data = await asyncio.to_thread(map_member_response, member, admission_expiry_days, True, True, caller_info[0] != "OWNER")
    return {
        "message": "Re-instate member successfully",
        "id": member.id,
        "invoiceCreated": (data.LastPaymentAmount is not None and data.LastPaymentAmount > 0),
        **response_data,
        "createdInvoiceId": member.created_invoice_id,
    }

@router.post("/renewal", status_code=status.HTTP_200_OK)
async def renew_member(
    data: MemberCreate, 
    request: Request,
    current_gym: Gym = Depends(get_current_gym), 
    db: AsyncSession = Depends(get_async_db),
    caller_info: tuple = Depends(get_caller_role),
    bill_creator: str = Depends(get_bill_creator),
    background_tasks: BackgroundTasks = None,
):
    """Renew a member's plan and create invoice. STAFF allowed to process renewals."""
    try:
        member = await process_renew_member(
            db=db,
            gym_id=current_gym.id,
            gym_username=current_gym.username,
            data=data,
            created_by=bill_creator,
        )
    except ValueError as e:
        error_msg = str(e)
        if "not found" in error_msg:
            raise HTTPException(status_code=404, detail=error_msg)
        else:
            raise HTTPException(status_code=400, detail=error_msg)

    # ONE commit for both member update + invoice (atomic)
    try:
        await db.flush()
        log_audit(db, current_gym.id, "Member", member.id, "UPDATE",
                  {"action": "Renewal", "PlanType": data.PlanType, "PlanPeriod": data.PlanPeriod},
                  current_gym.username, background_tasks=background_tasks)
        await add_offline_bill_message(
            db, request.headers, current_gym.id, member.created_invoice_id, bill_creator
        )
        await db.commit()
    except Exception:
        await db.rollback()
        raise

    await broadcast_member_mutation(str(current_gym.id), db)
    await db.refresh(member)
    await _attach_latest_invoice(db, current_gym.id, member, just_billed=True)
    settings = await get_async_gym_settings(current_gym.id, db)
    admission_expiry_days = effective_setting(settings, "admissionExpiryDays")
    response_data = await asyncio.to_thread(map_member_response, member, admission_expiry_days, True, True, caller_info[0] != "OWNER")
    return {
        "message": "Renewal successful",
        "id": member.id,
        "invoiceCreated": (data.LastPaymentAmount is not None and data.LastPaymentAmount > 0),
        **response_data,
        "createdInvoiceId": member.created_invoice_id,
    }

def _member_integrity_error(exc: IntegrityError, default_detail: str) -> HTTPException:
    """Map Member IntegrityError constraint names to safe 409 responses."""
    orig_msg = str(exc.orig or "")
    if "ix_member_gym_receipt" in orig_msg:
        detail = "This client number is already in use."
    elif "uq_member_aadhaar_hash" in orig_msg:
        detail = "A member with this Aadhaar number already exists in this gym."
    else:
        detail = default_detail
    return HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)


@router.post("", status_code=status.HTTP_201_CREATED)
@router.post("/", status_code=status.HTTP_201_CREATED)
@rate_limit("30/minute")
async def create_member(
    data: MemberCreate,
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller_info: tuple = Depends(get_caller_role),
    bill_creator: str = Depends(get_bill_creator),
    background_tasks: BackgroundTasks = None,
):
    """Create a new member (admission). STAFF allowed to process new admissions."""
    try:
        new_member = await process_member_creation(
            db=db,
            gym_id=current_gym.id,
            gym_username=current_gym.username,
            data=data,
            created_by=bill_creator,
        )
    except ValueError as e:
        await db.rollback()
        error_msg = str(e)
        if "Member limit reached" in error_msg:
            raise HTTPException(status_code=status.HTTP_402_PAYMENT_REQUIRED, detail=error_msg)
        elif "A member with this Aadhaar" in error_msg or "already in use" in error_msg:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=error_msg)
        else:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=error_msg)

    log_audit(db, current_gym.id, "Member", new_member.id, "CREATE",
              {"Name": data.Name, "PlanType": data.PlanType, "PlanPeriod": data.PlanPeriod},
              current_gym.username, background_tasks=background_tasks)
    await add_offline_bill_message(
        db, request.headers, current_gym.id, new_member.created_invoice_id, bill_creator
    )
    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise _member_integrity_error(exc, "Could not create member due to a data conflict.") from exc
    await broadcast_member_mutation(str(current_gym.id), db)
    await _attach_latest_invoice(db, current_gym.id, new_member, just_billed=True)

    settings = await get_async_gym_settings(current_gym.id, db)
    admission_expiry_days = effective_setting(settings, "admissionExpiryDays")
    response_data = await asyncio.to_thread(map_member_response, new_member, admission_expiry_days, True, True, caller_info[0] != "OWNER")
    return {
        "message": "New admission added successfully",
        "id": new_member.id,
        "invoiceCreated": (data.LastPaymentAmount is not None and data.LastPaymentAmount > 0),
        **response_data,
        "createdInvoiceId": new_member.created_invoice_id,
    }



@router.patch("/{id}", response_model=MemberResponse)
@router.put("/{id}", response_model=MemberResponse)
async def update_member(
    id: str,
    data: MemberUpdate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller_info: tuple = Depends(get_caller_role),
    background_tasks: BackgroundTasks = None,
):
    """Update member details. Used by both PUT and PATCH for compatibility. STAFF allowed."""
    stmt = select(Member).where(Member.id == id, Member.gymId == current_gym.id)
    res = await db.execute(stmt)
    member = res.scalars().first()
    if not member:
        raise HTTPException(status_code=404, detail="Member not found")
        
    try:
        await _apply_member_update(member, data, current_gym, db, background_tasks=background_tasks)
        await db.flush()
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise _member_integrity_error(exc, "Could not update member due to a data conflict.") from exc
    except HTTPException:
        await db.rollback()
        raise
    await db.refresh(member)
    invalidate_member_branch_cache(str(member.id))
    await broadcast_member_mutation(str(current_gym.id), db)
    await _attach_latest_invoice(db, current_gym.id, member)
    settings = await get_async_gym_settings(current_gym.id, db)
    admission_expiry_days = effective_setting(settings, "admissionExpiryDays")
    return await asyncio.to_thread(map_member_response, member, admission_expiry_days, True, True, caller_info[0] != "OWNER")



@router.post("/{member_id}/image")
@rate_limit("10/minute")
async def upload_member_image(
    member_id: str,
    request: Request,
    file: UploadFile = File(...),
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
    _rbac=Depends(require_owner_or_manager),
):
    """Upload profile photo for a member using object storage."""
    from core.storage import upload_image, delete_image, StorageFolder, get_signed_url

    stmt = select(Member).where(Member.id == member_id, Member.gymId == current_gym.id)
    res = await db.execute(stmt)
    member = res.scalars().first()
    if not member:
        raise HTTPException(status_code=404, detail="Member not found")

    image_bytes = await file.read()

    from datetime import datetime, timedelta, timezone
    # Delete old image if exists
    if getattr(member, 'imageStorageKey', None):
        delete_image(member.imageStorageKey)
    elif getattr(member, 'imageUrl', None) and not getattr(member, 'imageStorageKey', None):
        # Legacy fallback
        delete_image(member.imageUrl)

    storage_key = await upload_image(image_bytes, folder=StorageFolder.MEMBERS, mime_type=file.content_type)
    signed_url = get_signed_url(storage_key, expiry_seconds=604800)
    
    member.imageStorageKey = storage_key
    member.imageUrl = signed_url
    member.imageUrlExpiry = datetime.now(timezone.utc) + timedelta(seconds=604800)
    member.hasImage = True
    member.lastEditedBy = current_gym.username
    member.editReason = "Uploaded Profile Photo"

    log_audit(db, current_gym.id, "Member", member.id, "UPDATE", {"action": "Image Upload"}, current_gym.username, background_tasks=background_tasks)
    await db.commit()

    return {"message": "Image uploaded successfully", "imageUrl": get_signed_url(storage_key)}


@router.get("/{member_id}/image")
async def get_member_image(
    member_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    branch_filter: list | None = Depends(get_branch_filter),
    background_tasks: BackgroundTasks = None
):
    """Proxy-stream member profile photo. LOW-SEC-12: avoids signed URL in browser history.
    SEC-HIGH-3: branch_filter enforced — STAFF can only fetch photos of members in their branch.
    """
    from core.storage import download_image
    from fastapi.responses import Response

    stmt = select(Member).where(Member.id == member_id, Member.gymId == current_gym.id)
    res = await db.execute(stmt)
    member = res.scalars().first()

    if not member:
        raise HTTPException(status_code=404, detail="Image not found")

    # SEC-HIGH-3: Mirror the same branch-access check used by get_member_by_id
    if branch_filter is not None and member.branchId not in branch_filter:
        raise HTTPException(status_code=403, detail="Access to this member is restricted")

    storage_key = getattr(member, 'imageStorageKey', None) or getattr(member, 'imageUrl', None)
    if not storage_key:
        raise HTTPException(status_code=404, detail="Image not found")

    image_bytes, content_type = await download_image(storage_key)
    return Response(content=image_bytes, media_type=content_type)


@router.delete("/{member_id}/image", status_code=status.HTTP_204_NO_CONTENT)
async def delete_member_image(
    member_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
    _rbac=Depends(require_owner_or_manager),
):
    """Remove member profile photo."""
    from core.storage import delete_image
    
    stmt = select(Member).where(Member.id == member_id, Member.gymId == current_gym.id)
    res = await db.execute(stmt)
    member = res.scalars().first()
    if not member:
        raise HTTPException(status_code=404, detail="Member not found")

    if getattr(member, 'imageUrl', None):
        delete_image(member.imageUrl)

    member.imageUrl = None
    member.hasImage = False
    member.lastEditedBy = current_gym.username
    member.editReason = "Removed Profile Photo"

    log_audit(db, current_gym.id, "Member", member.id, "UPDATE", {"action": "Image Deleted"}, current_gym.username, background_tasks=background_tasks)
    await db.commit()
    
    return None

@router.get("/client/{client_number}", response_model=MemberResponse)
async def get_member_by_client_number(
    client_number: int,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    branch_filter: list | None = Depends(get_branch_filter),
    caller_info: tuple = Depends(get_caller_role),
    background_tasks: BackgroundTasks = None
):
    """Get member details by client number (receipt number)"""
    stmt = select(Member).where(
        Member.MembershipReceiptnumber == client_number,
        Member.gymId == current_gym.id,
        Member.isDeleted == False,  # Only return active members — prevents phantom IDs from deleted records
    )
    res = await db.execute(stmt)
    member = res.scalars().first()

    if not member:
        raise HTTPException(status_code=404, detail="Member not found")

    if branch_filter is not None and member.branchId not in branch_filter:
        raise HTTPException(status_code=403, detail="Access to this member is restricted")

    # FIX: use cache (10-min TTL)
    settings = await get_async_gym_settings(current_gym.id, db)
    admission_expiry_days = effective_setting(settings, "admissionExpiryDays")
    await _attach_latest_invoice(db, current_gym.id, member)
    return await asyncio.to_thread(map_member_response, member, admission_expiry_days, True, True, caller_info[0] != "OWNER")


@router.get("/{member_id}", response_model=MemberResponse)
async def get_member_by_id(
    member_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    branch_filter: list | None = Depends(get_branch_filter),
    caller_info: tuple = Depends(get_caller_role),
    background_tasks: BackgroundTasks = None
):
    """Get a single member by their UUID (used by invoice detail view)"""
    stmt = select(Member).where(
        Member.id == member_id,
        Member.gymId == current_gym.id
    )
    res = await db.execute(stmt)
    member = res.scalars().first()

    if not member:
        raise HTTPException(status_code=404, detail="Member not found")

    if branch_filter is not None and member.branchId not in branch_filter:
        raise HTTPException(status_code=403, detail="Access to this member is restricted")

    # FIX: use cache (10-min TTL)
    settings = await get_async_gym_settings(current_gym.id, db)
    admission_expiry_days = effective_setting(settings, "admissionExpiryDays")
    await _attach_latest_invoice(db, current_gym.id, member)
    return await asyncio.to_thread(map_member_response, member, admission_expiry_days, True, True, caller_info[0] != "OWNER")

