"""
routers/staff.py
================
RBAC rules for staff management endpoints:

- GET /api/staff                — OWNER or MANAGER lists staff.
- POST /api/staff               — OWNER or MANAGER creates staff of lower rank.
- PUT /api/staff/{id}           — OWNER or MANAGER updates staff of lower rank.
- DELETE /api/staff/{id}        — OWNER or MANAGER archives active staff of lower rank.
                                  Only OWNER deletes archived staff permanently.
- POST /api/staff/{id}/restore  — OWNER or MANAGER restores archived staff of lower rank.
- POST /api/staff/bulk-delete   — OWNER only deletes or archives multiple staff.

P14: create_staff() enforces GymSubscription.maxStaff.
P12: update_staff() syncs UserBranchAccess junction table.
"""
import logging
import uuid
from fastapi import APIRouter, Depends, HTTPException, status, Request, BackgroundTasks, UploadFile, File
from sqlalchemy.orm import Session
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy import update, delete, func
from typing import List

from core import identity
from core.database import get_async_db
from core.dependencies import (
    get_current_gym, require_owner, require_owner_or_manager, get_caller_role, ROLE_RANK
)
from core.cache import broadcast_user_role_invalidation
from core.security import get_password_hash
from core.rate_limit import rate_limit
from models import Gym, LoginIdentity, User, UserBranchAccess, RefreshToken, Branch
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
    await broadcast_gym_changed("staff", gym_id, db=db, commit=True)


def _assert_staff_authz(
    caller: tuple,
    *,
    target_role: str | None = None,
    new_role: str | None = None,
) -> None:
    """Enforce rank-based RBAC on staff mutations.

    Gym OWNER (token without userId) is unrestricted.
    Any other caller may only target users with strictly lower rank, and may
    only assign roles strictly below their own rank.
    """
    caller_role, _caller_username, caller_user_id = caller
    if caller_user_id is None and caller_role == "OWNER":
        return

    caller_rank = ROLE_RANK.get(caller_role, 0)
    if target_role is not None:
        target_rank = ROLE_RANK.get(target_role, 0)
        if target_rank >= caller_rank:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Insufficient permissions to modify a user of equal or higher rank.",
            )
    if new_role is not None:
        new_rank = ROLE_RANK.get(new_role, 0)
        if new_rank >= caller_rank:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Cannot assign a role equal to or higher than your own.",
            )


async def _validate_branch_ids(
    db: AsyncSession,
    gym_id,
    branch_ids: list[str] | None,
) -> list[uuid.UUID]:
    """Validate that every branchId belongs to gym_id and is not deleted."""
    if not branch_ids:
        return []
    parsed_bids: list[uuid.UUID] = []
    for bid in branch_ids:
        try:
            parsed_bids.append(uuid.UUID(str(bid)))
        except (ValueError, TypeError):
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Branch not found",
            )
    unique_bids = list(dict.fromkeys(parsed_bids))
    stmt = select(Branch.id).where(
        Branch.id.in_(unique_bids),
        Branch.gymId == gym_id,
        Branch.isDeleted == False,
    )
    found_ids = set((await db.execute(stmt)).scalars().all())
    if len(found_ids) != len(unique_bids):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Branch not found",
        )
    return unique_bids


async def _ensure_user_identity(
    db: AsyncSession,
    identifier: str | None,
    kind: identity.IdentityKind,
    gym_id,
    user_id,
) -> None:
    """Keep an existing LoginIdentity owned by this user or claim it if absent."""
    norm = identity.normalize(identifier)
    if not norm:
        return
    existing = (
        await db.execute(
            select(LoginIdentity).where(LoginIdentity.identifier == norm)
        )
    ).scalars().first()
    if existing is not None:
        if existing.userId == user_id and existing.gymId == gym_id:
            return
        detail = "Username already taken" if kind == "username" else "Email already taken"
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)
    await identity.claim(db, norm, kind, gym_id, user_id=user_id)


@router.get("", response_model=List[UserResponse])
@router.get("/", response_model=List[UserResponse])
async def get_staff(
    archived: bool = False,
    includeOwner: bool = False,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager), # SEC-01: MANAGER+ only
    background_tasks: BackgroundTasks = None
):
    """List staff members for the gym.

    When includeOwner is true and archived is false, put the primary owner first.
    """
    if archived:
        stmt = select(User).where(
            User.gymId == current_gym.id,
            User.isActive == False
        )
        result = await db.execute(stmt)
        return result.scalars().all()

    gym_id = str(current_gym.id)
    users = _staff_list_cache.get(gym_id)
    if users is None:
        stmt = select(User).where(
            User.gymId == current_gym.id,
            User.isActive == True
        )
        result = await db.execute(stmt)
        users = result.scalars().all()
        _staff_list_cache.set(gym_id, users)

    if not includeOwner:
        return users

    gym_row = (
        await db.execute(
            select(Gym).where(Gym.id == current_gym.id, Gym.isDeleted == False)
        )
    ).scalars().first()
    if gym_row is None:
        return list(users)

    owner_entry = UserResponse(
        id=gym_row.id,
        gymId=gym_row.id,
        username=gym_row.username,
        email=gym_row.email,
        role="OWNER",
        fullName=None,
        permissions=[],
        branchIds=[],
        isActive=True,
        createdAt=gym_row.createdAt,
        isPrimaryOwner=True,
    )
    return [owner_entry, *users]


@router.post("", response_model=UserResponse, status_code=status.HTTP_201_CREATED)
@router.post("/", response_model=UserResponse, status_code=status.HTTP_201_CREATED)
async def create_staff(
    data: UserCreate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """Create a staff account of lower rank. OWNER and MANAGER can create staff."""
    _caller_role, caller_username, _caller_user_id = caller
    _assert_staff_authz(caller, new_role=data.role or "STAFF")
    validated_branch_ids = await _validate_branch_ids(db, current_gym.id, data.branchIds)

    # P14: Enforce maxStaff subscription limit
    from core.subscription import check_plan_limit, invalidate_plan_limit_cache
    await check_plan_limit(db, current_gym.id, "staff")

    if await identity.exists(db, data.username):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Username already taken",
        )
    if data.email and await identity.exists(db, data.email):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Email already taken",
        )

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

    await identity.claim(db, new_user.username, "username", current_gym.id, user_id=new_user.id)
    if new_user.email:
        await identity.claim(db, new_user.email, "email", current_gym.id, user_id=new_user.id)

    # Sync UserBranchAccess junction table
    for bid in validated_branch_ids:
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
              caller_username, background_tasks=background_tasks)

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
    """Update staff member details for a user of lower rank.

    Callers cannot change their own role or assign a role equal to or higher than their own.
    """
    caller_role, caller_username, caller_user_id = caller

    stmt = select(User).where(
        User.id == user_id,
        User.gymId == current_gym.id,
        User.isActive == True
    )
    result = await db.execute(stmt)
    user = result.scalars().first()
    
    if not user:
        raise HTTPException(status_code=404, detail="Staff member not found")

    if data.role is not None:
        _assert_staff_authz(caller, new_role=data.role)

    if (
        caller_user_id is not None
        and str(user.id) == str(caller_user_id)
        and data.role is not None
        and data.role != (user.role or "STAFF")
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot change your own role",
        )

    _assert_staff_authz(
        caller,
        target_role=getattr(user, "role", None) or "STAFF",
        new_role=data.role,
    )

    validated_branch_ids = (
        await _validate_branch_ids(db, current_gym.id, data.branchIds)
        if data.branchIds is not None
        else None
    )

    if data.role is not None:
        user.role = data.role

    if data.permissions is not None:
        user.permissions = data.permissions
    if validated_branch_ids is not None:
        # P2-9: Smart branch update diff-based
        ba_stmt = select(UserBranchAccess).where(
            UserBranchAccess.userId == user.id,
            UserBranchAccess.gymId == current_gym.id,
        )
        ba_res = await db.execute(ba_stmt)
        existing_access = ba_res.scalars().all()
        existing_bids = {ba.branchId for ba in existing_access}
        new_bids = set(validated_branch_ids)
        
        bids_to_remove = existing_bids - new_bids
        bids_to_add = new_bids - existing_bids
        
        if bids_to_remove:
            del_stmt = delete(UserBranchAccess).where(
                UserBranchAccess.userId == user.id,
                UserBranchAccess.gymId == current_gym.id,
                UserBranchAccess.branchId.in_(bids_to_remove),
            )
            await db.execute(del_stmt)
            
        for bid in bids_to_add:
            db.add(UserBranchAccess(
                userId=user.id,
                branchId=bid,
                gymId=current_gym.id,
            ))

    if data.username is not None:
        old_username_norm = identity.normalize(user.username)
        if data.username != old_username_norm:
            await identity.claim(db, data.username, "username", current_gym.id, user_id=user.id)
            await identity.release(db, old_username_norm, user_id=user.id)
        user.username = data.username

    if "email" in data.model_fields_set:
        old_email_norm = identity.normalize(user.email)
        new_email = data.email
        if new_email != old_email_norm:
            if new_email is not None:
                await identity.claim(db, new_email, "email", current_gym.id, user_id=user.id)
            if old_email_norm is not None:
                await identity.release(db, old_email_norm, user_id=user.id)
        user.email = new_email

    if data.password:
        user.password = get_password_hash(data.password)
        await db.execute(
            update(RefreshToken).where(
                RefreshToken.userId == user.id,
                RefreshToken.gymId == current_gym.id,
                RefreshToken.isRevoked == False,
            ).values(isRevoked=True)
        )

    # Profile updates
    for field in [
        "fullName", "phone", "address", "gender",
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
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """Archive an active user of lower rank, or permanently delete an archived user.

    OWNER and MANAGER can archive active staff of lower rank.
    Only OWNER can permanently delete an archived user.
    """
    caller_role, caller_username, caller_user_id = caller

    stmt = select(User).where(
        User.id == user_id,
        User.gymId == current_gym.id
    )
    result = await db.execute(stmt)
    user = result.scalars().first()
    
    if not user:
        raise HTTPException(status_code=404, detail="Staff member not found")

    if caller_user_id is not None and str(user.id) == str(caller_user_id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot archive yourself",
        )

    if not user.isActive:
        if ROLE_RANK.get(caller_role, 0) < ROLE_RANK["OWNER"]:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Owner access required",
            )
        _assert_staff_authz(caller, target_role=getattr(user, "role", None) or "STAFF")
        # Permanently delete from DB
        await identity.release_all_for_user(db, user.id, gym_id=current_gym.id)
        await db.execute(
            delete(RefreshToken).where(
                RefreshToken.userId == user.id,
                RefreshToken.gymId == current_gym.id,
            )
        )
        await db.execute(
            delete(UserBranchAccess).where(
                UserBranchAccess.userId == user.id,
                UserBranchAccess.gymId == current_gym.id,
            )
        )
        await db.execute(
            delete(User).where(
                User.id == user.id,
                User.gymId == current_gym.id,
            )
        )
        
        from core.audit_utils import log_audit
        log_audit(db, current_gym.id, "Staff", user.id, "HARD_DELETE",
                  {"username": user.username, "role": user.role},
                  caller_username, background_tasks=background_tasks)
                  
        await db.commit()
        await broadcast_user_role_invalidation(str(user.id), db=db)
        await broadcast_staff_invalidation(str(current_gym.id), db=db)
        logger.info("Staff '%s' (id=%s) permanently hard-deleted by OWNER from gym %s.", user.username, user.id, current_gym.id)
        return None

    _assert_staff_authz(caller, target_role=getattr(user, "role", None) or "STAFF")

    # Soft-delete (archive) active user (keeps LoginIdentity rows reserved)
    from datetime import datetime, timezone
    user.isActive = False
    user.deletedAt = datetime.now(timezone.utc)

    # Remove their branch access immediately
    await db.execute(
        delete(UserBranchAccess).where(
            UserBranchAccess.userId == user.id,
            UserBranchAccess.gymId == current_gym.id,
        )
    )

    # Revoke refresh tokens
    rt_result = await db.execute(
        update(RefreshToken).where(
            RefreshToken.userId == user.id,
            RefreshToken.gymId == current_gym.id,
            RefreshToken.isRevoked == False,
        ).values(isRevoked=True)
    )
    revoked_count = rt_result.rowcount

    from core.audit_utils import log_audit
    log_audit(db, current_gym.id, "Staff", user.id, "DELETE",
              {"username": user.username, "role": user.role},
              caller_username, background_tasks=background_tasks)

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
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner)
):
    """Bulk delete staff members. Hard-deletes if already archived, else soft-deletes. OWNER only."""
    _caller_role, caller_username, caller_user_id = caller
    ids = data.ids
    if not ids:
        raise HTTPException(status_code=400, detail="No IDs provided")

    if caller_user_id is not None and any(
        str(uid).strip().lower() == str(caller_user_id).lower() for uid in ids
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot archive yourself",
        )

    # Find matched staff
    stmt = select(User).where(User.id.in_(ids), User.gymId == current_gym.id)
    res = await db.execute(stmt)
    users = res.scalars().all()
    for u in users:
        _assert_staff_authz(caller, target_role=getattr(u, "role", None) or "STAFF")

    active_ids = [u.id for u in users if u.isActive]
    inactive_ids = [u.id for u in users if not u.isActive]

    deleted_count = 0

    # 1. Hard-delete already archived
    if inactive_ids:
        for uid in inactive_ids:
            await identity.release_all_for_user(db, uid, gym_id=current_gym.id)
        await db.execute(
            delete(RefreshToken).where(
                RefreshToken.userId.in_(inactive_ids),
                RefreshToken.gymId == current_gym.id,
            )
        )
        await db.execute(
            delete(UserBranchAccess).where(
                UserBranchAccess.userId.in_(inactive_ids),
                UserBranchAccess.gymId == current_gym.id,
            )
        )
        hard_del = delete(User).where(
            User.id.in_(inactive_ids),
            User.gymId == current_gym.id,
        )
        hard_res = await db.execute(hard_del)
        deleted_count += hard_res.rowcount

    # 2. Soft-delete active (keeps LoginIdentity rows reserved)
    if active_ids:
        from datetime import datetime, timezone
        soft_del = update(User).where(
            User.id.in_(active_ids),
            User.gymId == current_gym.id,
        ).values(isActive=False, deletedAt=datetime.now(timezone.utc))
        soft_res = await db.execute(soft_del)
        deleted_count += soft_res.rowcount

        await db.execute(
            delete(UserBranchAccess).where(
                UserBranchAccess.userId.in_(active_ids),
                UserBranchAccess.gymId == current_gym.id,
            )
        )

        await db.execute(
            update(RefreshToken).where(
                RefreshToken.userId.in_(active_ids),
                RefreshToken.gymId == current_gym.id,
                RefreshToken.isRevoked == False,
            ).values(isRevoked=True)
        )

    from core.audit_utils import log_audit
    log_audit(db, current_gym.id, "Staff", "bulk", "DELETE",
              {"count": deleted_count, "requestedIds": len(ids)},
              caller_username, background_tasks=background_tasks)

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
    caller: tuple = Depends(get_caller_role),
    _rbac=Depends(require_owner_or_manager),
    background_tasks: BackgroundTasks = None
):
    """Restore an archived staff member of lower rank. OWNER and MANAGER can restore."""
    _caller_role, caller_username, _caller_user_id = caller
    stmt = select(User).where(
        User.id == user_id,
        User.gymId == current_gym.id,
        User.isActive == False
    )
    result = await db.execute(stmt)
    user = result.scalars().first()
    if not user:
        raise HTTPException(status_code=404, detail="Archived staff member not found")

    _assert_staff_authz(caller, target_role=getattr(user, "role", None) or "STAFF")

    await _ensure_user_identity(db, user.username, "username", current_gym.id, user.id)
    if user.email:
        await _ensure_user_identity(db, user.email, "email", current_gym.id, user.id)

    user.isActive = True
    user.deletedAt = None

    from core.audit_utils import log_audit
    log_audit(db, current_gym.id, "Staff", user.id, "RESTORE",
              {"username": user.username, "role": user.role},
              caller_username, background_tasks=background_tasks)

    await db.commit()
    await db.refresh(user)
    await broadcast_staff_invalidation(str(current_gym.id), db=db)
    logger.info("Staff '%s' (id=%s) restored by '%s' in gym %s.", user.username, user.id, caller_username, current_gym.id)
    return user


def _assert_staff_media_authz(caller: tuple, user: User) -> None:
    """Allow callers to edit their own media, else require higher rank."""
    _caller_role, _caller_username, caller_user_id = caller
    if caller_user_id is not None and str(user.id) == str(caller_user_id):
        return
    _assert_staff_authz(caller, target_role=user.role or "STAFF")


@router.post("/{user_id}/photo")
async def upload_staff_photo(
    user_id: str,
    file: UploadFile = File(...),
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    caller: tuple = Depends(get_caller_role),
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
    _assert_staff_media_authz(caller, user)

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
    caller: tuple = Depends(get_caller_role),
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
    _assert_staff_media_authz(caller, user)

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
    caller: tuple = Depends(get_caller_role),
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
    _assert_staff_media_authz(caller, user)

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
    caller: tuple = Depends(get_caller_role),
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
    _assert_staff_media_authz(caller, user)

    if user.documentUrl:
        delete_image(user.documentUrl)
        user.documentUrl = None
        await db.commit()

    return None
