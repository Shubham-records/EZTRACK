"""
routers/staff.py
================
SEC-01 / SEC-02: RBAC enforced on all staff management endpoints.

- GET /api/staff         — OWNER or MANAGER can list staff
- POST /api/staff        — OWNER only can create staff
- DELETE /api/staff/{id} — OWNER only
- PUT /api/staff/{id}    — OWNER or MANAGER

SEC-NEW-05: update_staff() now uses typed UserUpdate schema (replaces raw dict).
            - Role is validated as Literal["OWNER","MANAGER","STAFF"]
            - MANAGER cannot promote another user to OWNER
P14: create_staff() now enforces GymSubscription.maxStaff.
P12: update_staff() syncs UserBranchAccess junction table in addition to branchIds JSON.
"""
import logging
from fastapi import APIRouter, Depends, HTTPException, status, Request, BackgroundTasks, UploadFile, File
from sqlalchemy.orm import Session
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import update, delete, func
from typing import List

from core.database import get_async_db
from core.dependencies import (
    get_current_gym, require_owner, require_owner_or_manager, get_caller_role, ROLE_RANK
)
from core.cache import broadcast_user_role_invalidation
from core.security import get_password_hash
from core.rate_limit import rate_limit
from models import Gym, User, UserBranchAccess, RefreshToken
from schemas.staff import UserCreate, UserUpdate, UserResponse
from schemas.bulk import BulkDeleteRequest
from core.storage import upload_image, upload_document, delete_image, async_get_signed_url, StorageFolder

from core.cache import LRUTTLCache

logger = logging.getLogger(__name__)
router = APIRouter()

# AUDIT-FIX (Medium): Cache the staff list for 5 minutes.
_staff_list_cache = LRUTTLCache(maxsize=500, ttl=300)

def _invalidate_staff_list_cache_local(gym_id: str) -> None:
    _staff_list_cache.pop(str(gym_id), None)

async def broadcast_staff_invalidation(gym_id: str, db: AsyncSession | None = None) -> None:
    _invalidate_staff_list_cache_local(gym_id)
    from core.cache import broadcast_gym_changed
    await broadcast_gym_changed("staff", gym_id, db=db)


@router.get("", response_model=List[UserResponse])
@router.get("/", response_model=List[UserResponse])
async def get_staff(
    archived: bool = False,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager), # SEC-01: MANAGER+ only
    background_tasks: BackgroundTasks = None
):
    """List all staff members for the gym."""
    if archived:
        stmt = select(User).where(
            User.gymId == current_gym.id,
            User.isActive == False
        )
        result = await db.execute(stmt)
        return result.scalars().all()

    gym_id = str(current_gym.id)
    cached = _staff_list_cache.get(gym_id)
    if cached is not None:
        return cached

    stmt = select(User).where(
        User.gymId == current_gym.id,
        User.isActive == True
    )
    result = await db.execute(stmt)
    users = result.scalars().all()
    _staff_list_cache.set(gym_id, users)
    return users


@router.post("", response_model=UserResponse, status_code=status.HTTP_201_CREATED)
@router.post("/", response_model=UserResponse, status_code=status.HTTP_201_CREATED)
async def create_staff(
    data: UserCreate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner), # SEC-01: OWNER only
    background_tasks: BackgroundTasks = None
):
    """Create a new staff account. Only gym OWNERs can create staff.
    P14: Enforces GymSubscription.maxStaff limit.
    """
    # P14: Enforce maxStaff subscription limit
    from core.subscription import check_plan_limit, invalidate_plan_limit_cache
    await check_plan_limit(db, current_gym.id, "staff")

    # Check for duplicate username within this gym
    exist_stmt = select(User).where(
        User.gymId == current_gym.id,
        User.username == data.username
    )
    exist_res = await db.execute(exist_stmt)
    existing = exist_res.scalars().first()
    if existing:
        raise HTTPException(status_code=400, detail="Username already exists in this gym")

    hashed_password = get_password_hash(data.password)
    new_user = User(
        gymId=current_gym.id,
        username=data.username,
        password=hashed_password,
        role=data.role,
        permissions=data.permissions,
        fullName=data.fullName,
        phone=data.phone,
        email=data.email,
        address=data.address,
        gender=data.gender,
        dob=data.dob,
        joiningDate=data.joiningDate,
        documentType=data.documentType,
        documentNumber=data.documentNumber,
        documentUrl=data.documentUrl,
        photoUrl=data.photoUrl,
    )

    db.add(new_user)
    await db.flush()  # assign new_user.id

    # Sync UserBranchAccess junction table
    if data.branchIds:
        for bid in data.branchIds:
            uba = UserBranchAccess(
                userId=new_user.id,
                branchId=bid,
                gymId=current_gym.id,
            )
            db.add(uba)

    from core.audit_utils import log_audit
    # Note: log_audit uses a synchronous write, which is okay as long as it's quick, 
    # but since it takes a session, we should provide the raw values or assume db handles it synchronously for addition. 
    # Actually, log_audit uses db.add(), which is fully async-compatible in SQLAlchemy since it doesn't await block.
    log_audit(db, current_gym.id, "Staff", new_user.id, "CREATE",
              {"username": new_user.username, "role": new_user.role},
              current_gym.username, background_tasks=background_tasks)

    await db.commit()
    invalidate_plan_limit_cache(current_gym.id, "staff")
    await db.refresh(new_user)
    await broadcast_staff_invalidation(str(current_gym.id), db=db)
    logger.info("New staff '%s' (role=%s) created for gym %s", new_user.username, new_user.role, current_gym.id)
    return new_user


@router.put("/{user_id}", response_model=UserResponse)
@rate_limit("10/minute")
async def update_staff(
    user_id: str,
    data: UserUpdate,   # SEC-NEW-05: typed schema replaces raw dict
    request: Request,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner_or_manager), # MANAGER+ for edits
    background_tasks: BackgroundTasks = None
):
    """Update staff member details. MANAGERs and OWNERs only.

    SEC-NEW-05: MANAGERs cannot promote a user to OWNER — only OWNERs can.
    This prevents privilege escalation via the update endpoint.
    """
    caller_role, caller_username, *_ = caller

    stmt = select(User).where(
        User.id == user_id,
        User.gymId == current_gym.id,
        User.isActive == True
    )
    result = await db.execute(stmt)
    user = result.scalars().first()
    
    if not user:
        raise HTTPException(status_code=404, detail="Staff member not found")

    # SEC-MEDIUM: MANAGER cannot edit an OWNER row at all — not just promotions.
    # This blocks a MANAGER from clearing an OWNER's branchIds (service-denial).
    if caller_role != "OWNER" and getattr(user, "role", None) == "OWNER":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only OWNERs can modify other OWNER accounts.",
        )

    # SEC-NEW-05: MANAGER cannot promote anyone to OWNER
    if data.role is not None:
        if (
            ROLE_RANK.get(caller_role, 0) < ROLE_RANK["OWNER"]
            and data.role == "OWNER"
        ):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Only OWNERs can assign the OWNER role.",
            )
        user.role = data.role

    if data.permissions is not None:
        user.permissions = data.permissions
    if data.branchIds is not None:
        # P2-9: Smart branch update diff-based
        ba_stmt = select(UserBranchAccess).where(UserBranchAccess.userId == user.id)
        ba_res = await db.execute(ba_stmt)
        existing_access = ba_res.scalars().all()
        existing_bids = {ba.branchId for ba in existing_access}
        new_bids = set(data.branchIds)
        
        bids_to_remove = existing_bids - new_bids
        bids_to_add = new_bids - existing_bids
        
        if bids_to_remove:
            del_stmt = delete(UserBranchAccess).where(
                UserBranchAccess.userId == user.id,
                UserBranchAccess.branchId.in_(bids_to_remove)
            )
            await db.execute(del_stmt)
            
        for bid in bids_to_add:
            db.add(UserBranchAccess(
                userId=user.id,
                branchId=bid,
                gymId=current_gym.id,
            ))

    if data.password:
        user.password = get_password_hash(data.password)

    # Profile updates
    for field in [
        "fullName", "phone", "email", "address", "gender", 
        "dob", "joiningDate", "documentType", "documentNumber"
    ]:
        val = getattr(data, field, None)
        if val is not None:
            setattr(user, field, val)

    from core.audit_utils import log_audit
    log_audit(db, current_gym.id, "Staff", user.id, "UPDATE",
              {"role": data.role, "branchAccess": data.branchIds, "password_changed": bool(data.password)},
              caller_username)

    await db.commit()
    await db.refresh(user)
    await broadcast_user_role_invalidation(str(user.id), db=db)
    await broadcast_staff_invalidation(str(current_gym.id), db=db)
    logger.info(
        "Staff '%s' updated by '%s' (caller_role=%s)",
        user.username, caller_username, caller_role
    )
    return user


@router.delete("/{user_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_staff(
    user_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner), # OWNER only for deletions
    background_tasks: BackgroundTasks = None
):
    """Delete a staff member. Only gym OWNERs can remove staff.
    Soft-deletes (archives) active staff. Hard-deletes already inactive (archived) staff.
    """
    stmt = select(User).where(
        User.id == user_id,
        User.gymId == current_gym.id
    )
    result = await db.execute(stmt)
    user = result.scalars().first()
    
    if not user:
        raise HTTPException(status_code=404, detail="Staff member not found")

    if not user.isActive:
        # Permanently delete from DB
        await db.execute(delete(User).where(User.id == user.id))
        await db.execute(delete(UserBranchAccess).where(UserBranchAccess.userId == user.id))
        
        from core.audit_utils import log_audit
        log_audit(db, current_gym.id, "Staff", user.id, "HARD_DELETE",
                  {"username": user.username, "role": user.role},
                  current_gym.username, background_tasks=background_tasks)
                  
        await db.commit()
        await broadcast_user_role_invalidation(str(user.id), db=db)
        await broadcast_staff_invalidation(str(current_gym.id), db=db)
        logger.info("Staff '%s' (id=%s) permanently hard-deleted by OWNER from gym %s.", user.username, user.id, current_gym.id)
        return None

    # Soft-delete (archive) active user
    from datetime import datetime, timezone
    user.isActive = False
    user.deletedAt = datetime.now(timezone.utc)

    # Remove their branch access immediately
    await db.execute(delete(UserBranchAccess).where(UserBranchAccess.userId == user.id))

    # Revoke refresh tokens
    rt_result = await db.execute(
        update(RefreshToken).where(
            RefreshToken.userId == user.id,
            RefreshToken.isRevoked == False,
        ).values(isRevoked=True)
    )
    revoked_count = rt_result.rowcount

    from core.audit_utils import log_audit
    log_audit(db, current_gym.id, "Staff", user.id, "DELETE",
              {"username": user.username, "role": user.role},
              current_gym.username, background_tasks=background_tasks)

    await db.commit()
    await broadcast_user_role_invalidation(str(user.id), db=db)
    await broadcast_staff_invalidation(str(current_gym.id), db=db)
    logger.info(
        "Staff '%s' (id=%s) archived by gym %s — %d refresh token(s) revoked.",
        user.username, user.id, current_gym.id, revoked_count,
    )
    return None


@router.post("/bulk-delete", status_code=status.HTTP_200_OK)
async def bulk_delete_staff(
    data: BulkDeleteRequest,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    background_tasks: BackgroundTasks = None,
    _rbac=Depends(require_owner)
):
    """Bulk delete staff members. Hard-deletes if already archived, else soft-deletes. OWNER only."""
    ids = data.ids
    if not ids:
        raise HTTPException(status_code=400, detail="No IDs provided")

    # Find matched staff
    stmt = select(User).where(User.id.in_(ids), User.gymId == current_gym.id)
    res = await db.execute(stmt)
    users = res.scalars().all()

    active_ids = [u.id for u in users if u.isActive]
    inactive_ids = [u.id for u in users if not u.isActive]

    deleted_count = 0

    # 1. Hard-delete already archived
    if inactive_ids:
        hard_del = delete(User).where(User.id.in_(inactive_ids))
        hard_res = await db.execute(hard_del)
        deleted_count += hard_res.rowcount
        await db.execute(delete(UserBranchAccess).where(UserBranchAccess.userId.in_(inactive_ids)))

    # 2. Soft-delete active
    if active_ids:
        from datetime import datetime, timezone
        soft_del = update(User).where(
            User.id.in_(active_ids)
        ).values(isActive=False, deletedAt=datetime.now(timezone.utc))
        soft_res = await db.execute(soft_del)
        deleted_count += soft_res.rowcount

        await db.execute(delete(UserBranchAccess).where(UserBranchAccess.userId.in_(active_ids)))

        await db.execute(
            update(RefreshToken).where(
                RefreshToken.userId.in_(active_ids),
                RefreshToken.isRevoked == False,
            ).values(isRevoked=True)
        )

    from core.audit_utils import log_audit
    log_audit(db, current_gym.id, "Staff", "bulk", "DELETE",
              {"count": deleted_count, "requestedIds": len(ids)},
              current_gym.username, background_tasks=background_tasks)

    await db.commit()

    for uid in ids:
        await broadcast_user_role_invalidation(str(uid), db=db)
    await broadcast_staff_invalidation(str(current_gym.id), db=db)

    return {"message": f"Processed {deleted_count} staff members", "count": deleted_count}


@router.post("/{user_id}/restore", response_model=UserResponse)
async def restore_staff(
    user_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner), # OWNER only to restore/reactivate
    background_tasks: BackgroundTasks = None
):
    """Restore (reactivate) an archived staff member."""
    stmt = select(User).where(
        User.id == user_id,
        User.gymId == current_gym.id,
        User.isActive == False
    )
    result = await db.execute(stmt)
    user = result.scalars().first()
    if not user:
        raise HTTPException(status_code=404, detail="Archived staff member not found")

    user.isActive = True
    user.deletedAt = None

    from core.audit_utils import log_audit
    log_audit(db, current_gym.id, "Staff", user.id, "RESTORE",
              {"username": user.username, "role": user.role},
              current_gym.username, background_tasks=background_tasks)

    await db.commit()
    await db.refresh(user)
    await broadcast_staff_invalidation(str(current_gym.id), db=db)
    logger.info("Staff '%s' (id=%s) restored by OWNER in gym %s.", user.username, user.id, current_gym.id)
    return user


@router.post("/{user_id}/photo")
async def upload_staff_photo(
    user_id: str,
    file: UploadFile = File(...),
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Upload a profile photo for a staff member."""
    stmt = select(User).where(
        User.id == user_id,
        User.gymId == current_gym.id,
        User.isActive == True
    )
    res = await db.execute(stmt)
    user = res.scalars().first()
    if not user:
        raise HTTPException(status_code=404, detail="Staff member not found")

    data = await file.read()

    # Delete old photo if exists
    if user.photoUrl:
        delete_image(user.photoUrl)

    storage_key = await upload_image(data, folder=StorageFolder.STAFF_PHOTOS, mime_type=file.content_type)
    user.photoUrl = storage_key
    await db.commit()

    return {
        "message": "Photo uploaded successfully",
        "photoUrl": await async_get_signed_url(storage_key),
    }


@router.delete("/{user_id}/photo", status_code=status.HTTP_204_NO_CONTENT)
async def delete_staff_photo(
    user_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Delete a staff member's profile photo."""
    stmt = select(User).where(
        User.id == user_id,
        User.gymId == current_gym.id,
        User.isActive == True
    )
    res = await db.execute(stmt)
    user = res.scalars().first()
    if not user:
        raise HTTPException(status_code=404, detail="Staff member not found")

    if user.photoUrl:
        delete_image(user.photoUrl)
        user.photoUrl = None
        await db.commit()

    return None


@router.post("/{user_id}/document")
async def upload_staff_document(
    user_id: str,
    file: UploadFile = File(...),
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Upload an authorised document (PDF/Image) for a staff member."""
    stmt = select(User).where(
        User.id == user_id,
        User.gymId == current_gym.id,
        User.isActive == True
    )
    res = await db.execute(stmt)
    user = res.scalars().first()
    if not user:
        raise HTTPException(status_code=404, detail="Staff member not found")

    data = await file.read()

    # Delete old document if exists
    if user.documentUrl:
        delete_image(user.documentUrl)

    storage_key = await upload_document(data, folder=StorageFolder.STAFF_DOCS, mime_type=file.content_type)
    user.documentUrl = storage_key
    await db.commit()

    return {
        "message": "Document uploaded successfully",
        "documentUrl": await async_get_signed_url(storage_key),
    }


@router.delete("/{user_id}/document", status_code=status.HTTP_204_NO_CONTENT)
async def delete_staff_document(
    user_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    """Delete a staff member's document."""
    stmt = select(User).where(
        User.id == user_id,
        User.gymId == current_gym.id,
        User.isActive == True
    )
    res = await db.execute(stmt)
    user = res.scalars().first()
    if not user:
        raise HTTPException(status_code=404, detail="Staff member not found")

    if user.documentUrl:
        delete_image(user.documentUrl)
        user.documentUrl = None
        await db.commit()

    return None
