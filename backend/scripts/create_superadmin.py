"""CLI script to create or update a platform SuperAdmin account.

Usage:
    python scripts/create_superadmin.py --username admin
"""

import argparse
import asyncio
import getpass
import os
import sys

BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BACKEND_DIR)
os.chdir(BACKEND_DIR)

from fastapi import HTTPException  # noqa: E402
from sqlalchemy import func  # noqa: E402
from sqlalchemy.future import select  # noqa: E402

import core.database as core_database  # noqa: E402
from core import identity  # noqa: E402
from core.auth_tokens import revoke_all_superadmin_refresh_tokens  # noqa: E402
from core.security import get_password_hash  # noqa: E402
from models.auth import LoginIdentity  # noqa: E402
from models.platform import SuperAdmin  # noqa: E402


async def _upsert_superadmin(username: str, password_hash: str) -> str:
    norm = identity.normalize(username)
    if not norm or "@" in norm or any(ch.isspace() for ch in norm):
        raise ValueError("Username must be non-empty and contain no '@' or whitespace.")

    try:
        async with core_database.AsyncSessionLocal() as db:
            existing = await identity.resolve_superadmin(db, username)
            if existing is None:
                existing = (
                    await db.execute(
                        select(SuperAdmin).where(func.lower(SuperAdmin.username) == norm)
                    )
                ).scalars().first()

            if existing is not None:
                # Lock the row, so that a parallel refresh cannot make a new token.
                await db.execute(
                    select(SuperAdmin.id).where(SuperAdmin.id == existing.id).with_for_update()
                )
                existing.password = password_hash
                has_li = (
                    await db.execute(
                        select(LoginIdentity.identifier).where(
                            LoginIdentity.superAdminId == existing.id
                        )
                    )
                ).scalar_one_or_none()
                if has_li != identity.normalize(existing.username):
                    try:
                        await identity.release_superadmin(db, existing.id)
                        await identity.claim_superadmin(db, existing.username, existing.id)
                    except HTTPException as exc:
                        await db.rollback()
                        raise ValueError(
                            f"Username '{username}' is already used by another account."
                        ) from exc
                await revoke_all_superadmin_refresh_tokens(db, existing.id)
                action = "updated"
            else:
                if await identity.exists(db, username):
                    raise ValueError(
                        f"Username '{username}' is already used by a gym or staff account."
                    )
                sa = SuperAdmin(username=username.strip(), password=password_hash)
                db.add(sa)
                await db.flush()
                try:
                    await identity.claim_superadmin(db, sa.username, sa.id)
                except HTTPException as exc:
                    await db.rollback()
                    raise ValueError(
                        f"Username '{username}' is already used by a gym or staff account."
                    ) from exc
                action = "created"

            await db.commit()
            return action
    finally:
        await core_database.async_engine.dispose()


def main() -> int:
    parser = argparse.ArgumentParser(description="Create or update a platform SuperAdmin row.")
    parser.add_argument("--username", required=True, help="Superadmin username")
    args = parser.parse_args()

    username = args.username.strip()
    if not username or "@" in username or any(ch.isspace() for ch in username):
        print(
            "ERROR: --username must be non-empty and contain no '@' or whitespace.",
            file=sys.stderr,
        )
        return 1

    password = getpass.getpass("Password: ")
    if not password:
        print("ERROR: Password cannot be empty.", file=sys.stderr)
        return 1

    confirm = getpass.getpass("Confirm password: ")
    if password != confirm:
        print("ERROR: Passwords do not match.", file=sys.stderr)
        return 1

    password_hash = get_password_hash(password)
    try:
        action = asyncio.run(_upsert_superadmin(username, password_hash))
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    print(f"SuperAdmin '{username}' {action}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
