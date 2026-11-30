"""Run Alembic migrations to head before the app starts (used by the Docker CMD on Render).

Needs no alembic.ini: the script location is set here and alembic/env.py reads
DATABASE_URL from core.config.settings.

Safety: refuses to run against a database that has never been stamped by Alembic,
so a fresh `upgrade` never replays 001+ on an existing production schema.
Exit code != 0 aborts the container start, so Render keeps the previous deploy live.
"""
import os
import sys

BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BACKEND_DIR)
os.chdir(BACKEND_DIR)

from alembic import command  # noqa: E402
from alembic.config import Config  # noqa: E402
from sqlalchemy import create_engine, inspect  # noqa: E402

from core.config import settings  # noqa: E402


def _sync_url(url: str) -> str:
    if url.startswith("postgresql+asyncpg://"):
        url = "postgresql://" + url[len("postgresql+asyncpg://"):]
    return url.replace("postgresql://", "postgresql+psycopg2://", 1)


def main() -> int:
    engine = create_engine(_sync_url(settings.DATABASE_URL))
    try:
        with engine.connect() as conn:
            if not inspect(conn).has_table("alembic_version"):
                print(
                    "MIGRATE ABORTED: database has no alembic_version table. "
                    "Stamp it first (alembic stamp <current revision>) instead of replaying all migrations.",
                    file=sys.stderr,
                )
                return 1
    finally:
        engine.dispose()

    cfg = Config()
    cfg.set_main_option("script_location", os.path.join(BACKEND_DIR, "alembic"))
    command.upgrade(cfg, "head")
    print("MIGRATE OK: database is at head")
    return 0


if __name__ == "__main__":
    sys.exit(main())
