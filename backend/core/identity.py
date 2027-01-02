"""Global login-identity helpers (normalization, validation, claim/release, lookup)."""

from typing import Literal
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from models.auth import Gym, LoginIdentity, User
from models.platform import SuperAdmin

IdentityKind = Literal["username", "email"]


def normalize(value: str | None) -> str | None:
    """Return stripped lowercase identifier, or None if empty/None/contains NUL."""
    if value is None or "\x00" in value:
        return None
    cleaned = value.strip().lower()
    return cleaned if cleaned else None


def is_valid_username(value: str | None) -> bool:
    """Return True if value is 3-50 chars with no '@' and no whitespace."""
    if not isinstance(value, str):
        return False
    if "@" in value or any(ch.isspace() for ch in value):
        return False
    return 3 <= len(value) <= 50


async def exists(db: AsyncSession, identifier: str | None) -> bool:
    """Return True if the normalized identifier is already claimed."""
    norm = normalize(identifier)
    if not norm:
        return False
    stmt = select(LoginIdentity.identifier).where(LoginIdentity.identifier == norm)
    return (await db.execute(stmt)).scalar_one_or_none() is not None


async def _claim_entry(
    db: AsyncSession,
    norm: str,
    kind: IdentityKind,
    detail: str,
    *,
    gym_id: UUID | str | None = None,
    user_id: UUID | str | None = None,
    superadmin_id: UUID | str | None = None,
) -> LoginIdentity:
    """Insert one LoginIdentity row or raise HTTP 409 if the identifier is taken."""
    existing = (
        await db.execute(
            select(LoginIdentity.identifier).where(LoginIdentity.identifier == norm)
        )
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)

    entry = LoginIdentity(
        identifier=norm,
        kind=kind,
        gymId=gym_id,
        userId=user_id,
        superAdminId=superadmin_id,
    )
    try:
        async with db.begin_nested():
            db.add(entry)
            await db.flush()
    except IntegrityError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=detail,
        ) from exc
    return entry


async def claim(
    db: AsyncSession,
    identifier: str | None,
    kind: IdentityKind,
    gym_id: UUID | str,
    user_id: UUID | str | None = None,
) -> LoginIdentity:
    """Claim a global login identifier for a gym owner (user_id=None) or staff user.

    Raises HTTPException 409 ('Username already taken' / 'Email already taken') on
    collision, checking existence first and guarding flush() with a savepoint on
    IntegrityError to close TOCTOU races.
    """
    if kind not in ("username", "email"):
        raise ValueError(f"Unsupported identity kind: {kind!r}")

    norm = normalize(identifier)
    if not norm:
        raise ValueError("Identifier cannot be empty")

    detail = "Username already taken" if kind == "username" else "Email already taken"
    return await _claim_entry(db, norm, kind, detail, gym_id=gym_id, user_id=user_id)


async def claim_superadmin(
    db: AsyncSession,
    username: str | None,
    superadmin_id: UUID | str,
) -> LoginIdentity:
    """Claim a global username for a superadmin account."""
    norm = normalize(username)
    if not norm:
        raise ValueError("Username cannot be empty")

    return await _claim_entry(
        db,
        norm,
        "username",
        "Username already taken",
        superadmin_id=superadmin_id,
    )


async def release_superadmin(
    db: AsyncSession,
    superadmin_id: UUID | str,
) -> None:
    """Delete all login identity rows owned by a superadmin."""
    stmt = delete(LoginIdentity).where(LoginIdentity.superAdminId == superadmin_id)
    await db.execute(stmt)


async def release(
    db: AsyncSession,
    identifier: str | None,
    user_id: UUID | str | None = None,
    gym_id: UUID | str | None = None,
) -> None:
    """Release one login identifier if present.

    When user_id is set, delete only the row owned by that user.
    When user_id is None and gym_id is set, delete only the owner row for that gym.
    """
    norm = normalize(identifier)
    if not norm:
        return
    stmt = delete(LoginIdentity).where(LoginIdentity.identifier == norm)
    if user_id is not None:
        stmt = stmt.where(LoginIdentity.userId == user_id)
        if gym_id is not None:
            stmt = stmt.where(LoginIdentity.gymId == gym_id)
    elif gym_id is not None:
        stmt = stmt.where(
            LoginIdentity.gymId == gym_id,
            LoginIdentity.userId.is_(None),
        )
    await db.execute(stmt)


async def release_all_for_user(
    db: AsyncSession,
    user_id: UUID | str,
    gym_id: UUID | str | None = None,
) -> None:
    """Release all login identifiers belonging to a user (optionally scoped by gym_id)."""
    stmt = delete(LoginIdentity).where(LoginIdentity.userId == user_id)
    if gym_id is not None:
        stmt = stmt.where(LoginIdentity.gymId == gym_id)
    await db.execute(stmt)


async def resolve(
    db: AsyncSession,
    identifier: str | None,
) -> tuple[Gym, User | None] | None:
    """Resolve a username or email to an active (Gym, User | None), or None.

    Returns (gym, None) for an active gym owner (Gym.isDeleted == False),
    (gym, user) for an active staff user (Gym.isDeleted == False and User.isActive == True),
    or None if unknown, inactive, or belonging to a deleted gym.
    """
    norm = normalize(identifier)
    if not norm:
        return None

    stmt = (
        select(LoginIdentity.userId, Gym, User)
        .select_from(LoginIdentity)
        .join(Gym, (Gym.id == LoginIdentity.gymId) & (Gym.isDeleted == False))
        .outerjoin(
            User,
            (User.id == LoginIdentity.userId)
            & (User.gymId == Gym.id)
            & (User.isActive == True),
        )
        .where(
            LoginIdentity.identifier == norm,
            LoginIdentity.gymId.is_not(None),
        )
    )
    row = (await db.execute(stmt)).first()
    if not row:
        return None

    row_user_id, gym, user = row
    if row_user_id is not None and user is None:
        # Staff user is inactive or missing
        return None
    return (gym, user)


async def resolve_superadmin(
    db: AsyncSession,
    identifier: str | None,
) -> SuperAdmin | None:
    """Resolve a username to a SuperAdmin via LoginIdentity, or return None."""
    norm = normalize(identifier)
    if not norm:
        return None

    stmt = (
        select(SuperAdmin)
        .select_from(LoginIdentity)
        .join(SuperAdmin, SuperAdmin.id == LoginIdentity.superAdminId)
        .where(LoginIdentity.identifier == norm)
    )
    return (await db.execute(stmt)).scalars().first()
