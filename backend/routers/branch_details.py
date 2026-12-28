"""
routers/branch_details.py  (v2)
================================
Changes from v1:
  - Logo upload/delete now uses core/storage.py (object storage) instead of BYTEA.
  - GET /logo now returns a short-lived signed URL instead of streaming bytes.
  - GET /logo/base64 kept for PDF generation — fetches signed URL, downloads bytes,
    encodes as base64.  This keeps PDF generation working without routing all binary
    traffic through the API.
  - logoData / logoMimeType columns replaced with logoUrl / logoMimeType in Branch model.
"""

import base64
from cachetools import TTLCache

_base64_logo_cache = TTLCache(maxsize=100, ttl=3600)  # 1 hour cache

import httpx
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, BackgroundTasks
from fastapi.responses import Response
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from typing import Optional

from core.database import get_async_db  # RD-01: removed unused sync get_db
from core.dependencies import get_current_gym, require_owner_or_manager, require_branch_access, get_branch_filter
from core.storage import upload_image, async_get_signed_url, async_get_signed_url_or_none, delete_image, StorageFolder
from models import Gym, Branch
from schemas.branch_details import BranchDetailsUpdate, BranchDetailsCreate

router = APIRouter()


# ─── Helpers ─────────────────────────────────────────────────────────────────

def _to_response(b: Branch, resolved_logo_url: str | None = None) -> dict:
    """
    Build a branch detail response dict.

    SEC-NEW-07 / BN-BRANCH-FIX: `get_signed_url()` is NOT called here.
    Callers that need the logo URL must pre-resolve it with
    `async_get_signed_url_or_none` and pass it as `resolved_logo_url`.
    This keeps the sync helper free of blocking boto3 HMAC calls.

    - `hasLogo` is a boolean derived from `b.logoUrl` (no IO).
    - `logoUrl` carries the pre-resolved signed URL when provided.
    """
    return {
        "id": str(b.id),
        "gymId": str(b.gymId),
        "branchId": str(b.id),
        "gymName": b.displayName or b.name,
        "phone": b.phone,
        "whatsapp": b.whatsapp,
        "email": b.email,
        "slogan": b.slogan,
        "website": b.website,
        "address": b.address,
        "city": b.city,
        "state": b.state,
        "pincode": b.pincode,
        "phoneCountryCode": b.phoneCountryCode or "+91",
        "hasLogo": bool(b.logoUrl),
        "logoUrl": resolved_logo_url,
        "authorizedSignatory": b.authorizedSignatory,
        "signatureImage": b.signatureImage,
    }


async def _get_default_branch(gym_id: str, db: AsyncSession) -> Branch:
    stmt = select(Branch).where(
        Branch.gymId == gym_id,
        Branch.isDefault == True,
    )
    res = await db.execute(stmt)
    branch = res.scalars().first()

    if not branch:
        stmt2 = select(Branch).where(Branch.gymId == gym_id)
        res2 = await db.execute(stmt2)
        branch = res2.scalars().first()

    if not branch:
        stmt_gym = select(Gym).where(Gym.id == gym_id)
        res_gym = await db.execute(stmt_gym)
        gym = res_gym.scalars().first()
        branch = Branch(
            gymId=gym_id,
            name=gym.gymname,
            displayName=gym.gymname,
            isActive=True,
            isDefault=True,
        )
        db.add(branch)
        await db.commit()
    await db.refresh(branch)

    return branch


# ─── GET endpoints ────────────────────────────────────────────────────────────

@router.get("")
async def get_gym_details(
    include_logo: bool = False,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None
):
    """Get gym-level details (default branch).
    Pass ?include_logo=true to get a signed logo URL (adds an external IO call).
    """
    branch = await _get_default_branch(current_gym.id, db)
    logo_url = await async_get_signed_url_or_none(branch.logoUrl) if include_logo else None
    return _to_response(branch, resolved_logo_url=logo_url)


@router.get("/all")
async def get_all_branch_details(
    include_logo: bool = False,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    branch_filter: list | None = Depends(get_branch_filter),  # SEC-MEDIUM: restrict STAFF to their branches
    background_tasks: BackgroundTasks = None
):
    """Get all branch details. Pass ?include_logo=true to include signed logo URLs."""
    import asyncio
    from sqlalchemy import or_
    stmt = select(Branch).where(Branch.gymId == current_gym.id)
    if branch_filter is not None:
        stmt = stmt.where(Branch.id.in_(branch_filter))
    res = await db.execute(stmt)
    branches = res.scalars().all()
    if not branches:
        branches = [await _get_default_branch(current_gym.id, db)]
    if include_logo:
        logo_urls = await asyncio.gather(*[async_get_signed_url_or_none(b.logoUrl) for b in branches])
    else:
        logo_urls = [None] * len(branches)
    return [_to_response(b, resolved_logo_url=u) for b, u in zip(branches, logo_urls)]


@router.get("/for-invoice")
async def get_details_for_invoice(
    branch_id: Optional[str] = None,
    include_logo: bool = True,   # invoicing always needs the logo for PDF
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None
):
    """Smart endpoint: branch-specific details if available, else default branch.
    Defaults include_logo=True since this is used for PDF generation.
    """
    if branch_id:
        stmt = select(Branch).where(
            Branch.gymId == current_gym.id,
            Branch.id == branch_id,
        )
        res = await db.execute(stmt)
        branch = res.scalars().first()
        if branch:
            logo_url = await async_get_signed_url_or_none(branch.logoUrl) if include_logo else None
            return _to_response(branch, resolved_logo_url=logo_url)

    default_branch = await _get_default_branch(current_gym.id, db)
    logo_url = await async_get_signed_url_or_none(default_branch.logoUrl) if include_logo else None
    return _to_response(default_branch, resolved_logo_url=logo_url)


@router.get("/branch/{branch_id}")
async def get_branch_details(
    branch_id: str,
    include_logo: bool = False,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _branch_access=Depends(require_branch_access),
    background_tasks: BackgroundTasks = None
):
    """Get details for a specific branch. Pass ?include_logo=true for a signed URL."""
    stmt = select(Branch).where(
        Branch.gymId == current_gym.id,
        Branch.id == branch_id,
    )
    res = await db.execute(stmt)
    branch = res.scalars().first()
    
    if not branch:
        raise HTTPException(status_code=404, detail="Branch not found")
    logo_url = await async_get_signed_url_or_none(branch.logoUrl) if include_logo else None
    return _to_response(branch, resolved_logo_url=logo_url)


# ─── POST endpoints ──────────────────────────────────────────────────────────

@router.post("/branch", status_code=201)
async def create_branch(
    data: BranchDetailsCreate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """HIGH-03: Create a new branch, enforcing subscription branch limits."""
    from core.subscription import check_plan_limit, invalidate_plan_limit_cache
    await check_plan_limit(db, current_gym.id, "branches")

    branch = Branch(
        gymId=current_gym.id,
        name=data.gymName or current_gym.gymname,
        displayName=data.gymName or current_gym.gymname,
        phone=data.phone,
        whatsapp=data.whatsapp,
        email=data.email,
        slogan=data.slogan,
        website=data.website,
        address=data.address,
        city=data.city,
        state=data.state,
        pincode=data.pincode,
        phoneCountryCode=data.phoneCountryCode or "+91",
        authorizedSignatory=data.authorizedSignatory,
        signatureImage=data.signatureImage,
        isActive=True,
        isDefault=False,
    )
    db.add(branch)
    await db.commit()
    invalidate_plan_limit_cache(current_gym.id, "branches")
    await db.refresh(branch)
    return _to_response(branch)


# ─── PUT endpoints ────────────────────────────────────────────────────────────

@router.put("")
async def update_gym_details(
    data: BranchDetailsUpdate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),  # SEC-VULN-10: STAFF must not edit gym profile
    background_tasks: BackgroundTasks = None
):
    """Update gym-level details (default branch)."""
    branch = await _get_default_branch(current_gym.id, db)
    update_data = data.model_dump(exclude_unset=True)
    if "gymName" in update_data:
        update_data["displayName"] = update_data.pop("gymName")
    for key, value in update_data.items():
        if hasattr(branch, key):
            setattr(branch, key, value)
    await db.commit()
    await db.refresh(branch)
    logo_url = await async_get_signed_url_or_none(branch.logoUrl)
    return _to_response(branch, resolved_logo_url=logo_url)


@router.put("/branch/{branch_id}")
async def update_branch_details(
    branch_id: str,
    data: BranchDetailsUpdate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),  # SEC-VULN-10
    _branch_access=Depends(require_branch_access),
    background_tasks: BackgroundTasks = None
):
    """Update a specific branch's details."""
    stmt = select(Branch).where(
        Branch.id == branch_id,
        Branch.gymId == current_gym.id,
    )
    res = await db.execute(stmt)
    branch = res.scalars().first()
    
    if not branch:
        raise HTTPException(status_code=404, detail="Branch not found")
    
    update_data = data.model_dump(exclude_unset=True)
    if "gymName" in update_data:
        update_data["displayName"] = update_data.pop("gymName")

    deactivating = update_data.get("isActive") is False and branch.isActive

    for key, value in update_data.items():
        if hasattr(branch, key):
            setattr(branch, key, value)

    if deactivating:
        from datetime import datetime, timezone
        branch.isDeleted = True
        branch.deletedAt = datetime.now(timezone.utc)
        branch.deletedBy = current_gym.username
        from core.audit_utils import log_audit
        log_audit(db, current_gym.id, "Branch", branch.id, "DELETE",
                  {"action": "deactivation", "branchName": branch.name},
                  current_gym.username, background_tasks=background_tasks)

    await db.commit()
    await db.refresh(branch)
    return _to_response(branch)


# ─── Logo upload endpoints ────────────────────────────────────────────────────

@router.post("/logo")
async def upload_gym_logo(
    file: UploadFile = File(...),
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),  # SEC-VULN-11: only owner/manager can replace gym logo
    background_tasks: BackgroundTasks = None
):
    """
    Upload gym-level logo.
    Stores image in object storage (Supabase / R2 / S3).
    Returns a signed URL valid for STORAGE_SIGNED_URL_EXPIRY seconds.
    """
    branch = await _get_default_branch(current_gym.id, db)
    data = await file.read()

    # Upload new logo — returns storage key (not a URL)
    storage_key = await upload_image(data, folder=StorageFolder.LOGOS, mime_type=file.content_type)

    old_key = branch.logoUrl
    branch.logoUrl      = storage_key
    await db.commit()

    # Delete the old logo only after the new one is saved.
    if old_key:
        _base64_logo_cache.pop(old_key, None)
        delete_image(old_key)

    return {
        "message": "Logo uploaded successfully",
        "logoUrl": await async_get_signed_url(storage_key),
    }


@router.post("/branch/{branch_id}/logo")
async def upload_branch_logo(
    branch_id: str,
    file: UploadFile = File(...),
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),  # SEC-VULN-11
    _branch_access=Depends(require_branch_access),
    background_tasks: BackgroundTasks = None
):
    """Upload logo for a specific branch."""
    stmt = select(Branch).where(
        Branch.gymId == current_gym.id,
        Branch.id == branch_id,
    )
    res = await db.execute(stmt)
    branch = res.scalars().first()
    if not branch:
        raise HTTPException(status_code=404, detail="Branch not found")

    data = await file.read()

    storage_key = await upload_image(data, folder=StorageFolder.LOGOS, mime_type=file.content_type)
    old_key = branch.logoUrl
    branch.logoUrl      = storage_key
    await db.commit()

    # Delete the old logo only after the new one is saved.
    if old_key:
        _base64_logo_cache.pop(old_key, None)
        delete_image(old_key)

    return {
        "message": "Branch logo uploaded successfully",
        "logoUrl": await async_get_signed_url(storage_key),
    }


# ─── Logo signed URL endpoints ────────────────────────────────────────────────

@router.get("/logo")
async def get_gym_logo_url(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None
):
    """
    Get a fresh signed URL for the gym logo.
    Frontend should call this endpoint each time it needs to display the logo.
    Do NOT cache the URL on the frontend beyond its expiry window.
    """
    branch = await _get_default_branch(current_gym.id, db)
    if not branch.logoUrl:
        raise HTTPException(status_code=404, detail="No logo found")
    return {"logoUrl": await async_get_signed_url(branch.logoUrl)}


@router.get("/logo/base64")
async def get_gym_logo_base64(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None
):
    """
    Get gym logo as base64 string for PDF embedding.
    Fetches the object via signed URL and encodes it in-memory.
    This keeps PDF generation working without storing binary in DB.
    """
    branch = await _get_default_branch(current_gym.id, db)
    if not branch.logoUrl:
        return {"logo": None}

    signed_url = await async_get_signed_url(branch.logoUrl)

    # Check cache first
    cached_b64 = _base64_logo_cache.get(branch.logoUrl)
    if cached_b64:
        return {"logo": cached_b64}

    try:
        async with httpx.AsyncClient() as client:
            response = await client.get(signed_url, timeout=10)
            response.raise_for_status()
            b64 = base64.b64encode(response.content).decode("utf-8")
            mime = "image/png"
            result = f"data:{mime};base64,{b64}"
            _base64_logo_cache[branch.logoUrl] = result
            return {"logo": result}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Could not fetch logo for PDF: {e}")


@router.get("/branch/{branch_id}/logo")
async def get_branch_logo_url(
    branch_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _branch_access=Depends(require_branch_access),
    background_tasks: BackgroundTasks = None
):
    """Get a fresh signed URL for a specific branch logo."""
    stmt = select(Branch).where(
        Branch.gymId == current_gym.id,
        Branch.id == branch_id,
    )
    res = await db.execute(stmt)
    branch = res.scalars().first()
    if not branch or not branch.logoUrl:
        raise HTTPException(status_code=404, detail="No logo found for this branch")
    return {"logoUrl": await async_get_signed_url(branch.logoUrl)}


# ─── Logo delete endpoints ────────────────────────────────────────────────────

@router.delete("/logo")
async def delete_gym_logo(
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """Delete the gym logo from object storage."""
    branch = await _get_default_branch(current_gym.id, db)
    if not branch.logoUrl:
        raise HTTPException(status_code=404, detail="No logo to delete")
    delete_image(branch.logoUrl)
    _base64_logo_cache.pop(branch.logoUrl, None)
    branch.logoUrl      = None
    await db.commit()
    return {"message": "Logo deleted"}


@router.delete("/branch/{branch_id}/logo")
async def delete_branch_logo(
    branch_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager),
    _branch_access=Depends(require_branch_access),
    background_tasks: BackgroundTasks = None
):
    """Delete a specific branch's logo from object storage."""
    stmt = select(Branch).where(
        Branch.gymId == current_gym.id,
        Branch.id == branch_id,
    )
    res = await db.execute(stmt)
    branch = res.scalars().first()
    if not branch:
        raise HTTPException(status_code=404, detail="Branch not found")
    if not branch.logoUrl:
        raise HTTPException(status_code=404, detail="No logo to delete")
    delete_image(branch.logoUrl)
    _base64_logo_cache.pop(branch.logoUrl, None)
    branch.logoUrl      = None
    await db.commit()
    return {"message": "Branch logo deleted"}

