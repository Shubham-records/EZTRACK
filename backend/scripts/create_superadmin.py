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

from sqlalchemy.future import select  # noqa: E402

from core.database import AsyncSessionLocal, async_engine  # noqa: E402
from core.security import get_password_hash  # noqa: E402
from models.platform import SuperAdmin  # noqa: E402


async def _upsert_superadmin(username: str, password_hash: str) -> str:
    try:
        async with AsyncSessionLocal() as db:
            existing = (
                await db.execute(select(SuperAdmin).where(SuperAdmin.username == username))
            ).scalars().first()
            if existing is not None:
                existing.password = password_hash
                action = "updated"
            else:
                db.add(SuperAdmin(username=username, password=password_hash))
                action = "created"
            await db.commit()
            return action
    finally:
        await async_engine.dispose()


def main() -> int:
    parser = argparse.ArgumentParser(description="Create or update a platform SuperAdmin row.")
    parser.add_argument("--username", required=True, help="Superadmin username")
    args = parser.parse_args()

    username = args.username.strip()
    if not username or any(ch.isspace() for ch in username):
        print("ERROR: --username must be non-empty and contain no whitespace.", file=sys.stderr)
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
    action = asyncio.run(_upsert_superadmin(username, password_hash))
    print(f"SuperAdmin '{username}' {action}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
