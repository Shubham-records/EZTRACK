"""Run Alembic migrations to head before the app starts (used by the Docker CMD on Render).

Needs no alembic.ini: the script location is set here and alembic/env.py reads
DATABASE_URL from core.config.settings.

Safety: refuses to run against a non-empty database that has no alembic_version
table, so a fresh `upgrade` never replays 001+ on an existing unstamped schema.
A brand-new empty database (no tables in the public schema) is initialized to head.
Exit code != 0 aborts the container start, so Render keeps the previous deploy live.
"""
import os
import sys
import traceback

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
            inspector = inspect(conn)
            schema = "public" if conn.dialect.name == "postgresql" else None
            has_alembic = inspector.has_table("alembic_version", schema=schema)
            if not has_alembic:
                existing_tables = [
                    t
                    for t in inspector.get_table_names(schema=schema)
                    if t != "alembic_version"
                ]
                if existing_tables:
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
    try:
        command.upgrade(cfg, "head")
    except Exception:
        traceback.print_exc(file=sys.stderr)
        return 1

    if has_alembic:
        print("MIGRATE OK: database is at head")
    else:
        print("MIGRATE OK: built schema on empty database")
    return 0


if __name__ == "__main__":
    sys.exit(main())
