"""Read-only pre-flight report for global login identifier collisions.

Matches the exact collision query run by Alembic migration
`010_global_login_identity`. Uses `DATABASE_URL` from the environment.
"""

import argparse
import os
import sys

import sqlalchemy as sa

PREFLIGHT_COLLISION_SQL = """
WITH candidates AS (
    SELECT
        lower(btrim(g.username)) AS identifier,
        'Gym.username' AS source,
        g.id::text AS gym_id,
        NULL::text AS user_id,
        g.username AS raw_value
    FROM "Gym" g
    WHERE g."isDeleted" = false
      AND g.username IS NOT NULL
      AND btrim(g.username) <> ''

    UNION ALL

    SELECT
        lower(btrim(g.email)) AS identifier,
        'Gym.email' AS source,
        g.id::text AS gym_id,
        NULL::text AS user_id,
        g.email AS raw_value
    FROM "Gym" g
    WHERE g."isDeleted" = false
      AND g.email IS NOT NULL
      AND btrim(g.email) <> ''

    UNION ALL

    SELECT
        lower(btrim(u.username)) AS identifier,
        'User.username' AS source,
        u."gymId"::text AS gym_id,
        u.id::text AS user_id,
        u.username AS raw_value
    FROM "User" u
    JOIN "Gym" g ON g.id = u."gymId"
    WHERE g."isDeleted" = false
      AND u.username IS NOT NULL
      AND btrim(u.username) <> ''

    UNION ALL

    SELECT
        lower(btrim(u.email)) AS identifier,
        'User.email' AS source,
        u."gymId"::text AS gym_id,
        u.id::text AS user_id,
        u.email AS raw_value
    FROM "User" u
    JOIN "Gym" g ON g.id = u."gymId"
    WHERE g."isDeleted" = false
      AND u.email IS NOT NULL
      AND btrim(u.email) <> ''
)
SELECT
    identifier,
    count(*) AS cnt,
    string_agg(
        source || '(gym=' || gym_id || COALESCE(', user=' || user_id, '') || ', raw=' || raw_value || ')',
        '; '
        ORDER BY source, gym_id, user_id
    ) AS details
FROM candidates
GROUP BY identifier
HAVING count(*) > 1
ORDER BY identifier;
"""


def _normalize_sync_url(url: str) -> str:
    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://") :]
    if url.startswith("postgresql+asyncpg://"):
        url = "postgresql://" + url[len("postgresql+asyncpg://") :]
    if url.startswith("postgresql://"):
        url = url.replace("postgresql://", "postgresql+psycopg2://", 1)
    return url


def _get_database_url() -> str:
    url = os.environ.get("DATABASE_URL", "").strip()
    if not url:
        try:
            from dotenv import load_dotenv

            load_dotenv()
            url = os.environ.get("DATABASE_URL", "").strip()
        except ImportError:
            pass
    if not url:
        print("ERROR: DATABASE_URL environment variable is not set.", file=sys.stderr)
        sys.exit(2)
    return _normalize_sync_url(url)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Report normalized login identifier collisions across Gym and User."
    )
    parser.add_argument(
        "--fail-on-collisions",
        action="store_true",
        help="Exit with code 1 if any collisions are detected.",
    )
    args = parser.parse_args()

    engine = sa.create_engine(_get_database_url(), pool_pre_ping=True)
    try:
        with engine.connect() as conn:
            conn.execute(sa.text("SET TRANSACTION READ ONLY"))
            rows = conn.execute(sa.text(PREFLIGHT_COLLISION_SQL)).fetchall()
    finally:
        engine.dispose()

    if not rows:
        print("OK: 0 login-identifier collisions found.")
        return 0

    print(f"COLLISIONS FOUND: {len(rows)} normalized identifier(s) conflict:")
    for row in rows:
        print(f"  - {row.identifier!r} ({row.cnt}x): {row.details}")

    return 1 if args.fail_on_collisions else 0


if __name__ == "__main__":
    raise SystemExit(main())
