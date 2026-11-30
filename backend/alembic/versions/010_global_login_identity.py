"""Global login identity registry (case-insensitive username/email uniqueness).

Revision ID: 010_global_login_identity
Revises: 009_unpartition_auditlog
Create Date: 2026-11-30
"""
from alembic import context, op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = "010_global_login_identity"
down_revision = "009_unpartition_auditlog"
branch_labels = None
depends_on = None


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


def upgrade() -> None:
    # 1. Pre-flight duplicate check — abort cleanly before touching schema/data.
    if not context.is_offline_mode():
        conn = op.get_bind()
        collisions = conn.execute(sa.text(PREFLIGHT_COLLISION_SQL)).fetchall()
        if collisions:
            lines = [
                f"  - {row.identifier!r} ({row.cnt}x): {row.details}"
                for row in collisions
            ]
            raise RuntimeError(
                "Migration 010_global_login_identity aborted: found "
                f"{len(collisions)} login-identifier collision(s). "
                "Resolve duplicates before running this migration:\n"
                + "\n".join(lines)
            )

    # 2. Create LoginIdentity table and indexes.
    op.create_table(
        "LoginIdentity",
        sa.Column("identifier", sa.String(), nullable=False),
        sa.Column("kind", sa.String(length=16), nullable=False),
        sa.Column("gymId", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("userId", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column(
            "createdAt",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint("kind IN ('username', 'email')", name="ck_login_identity_kind"),
        sa.ForeignKeyConstraint(["gymId"], ["Gym.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["userId"], ["User.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("identifier"),
    )
    op.create_index("ix_login_identity_gym_id", "LoginIdentity", ["gymId"], unique=False)
    op.create_index("ix_login_identity_user_id", "LoginIdentity", ["userId"], unique=False)

    # 3. Backfill from active gyms (Gym.isDeleted = false) and all of their users
    #    (including inactive users so soft-deleted staff keep their reservation).
    op.execute(
        """
        INSERT INTO "LoginIdentity" (identifier, kind, "gymId", "userId", "createdAt")
        SELECT lower(btrim(g.username)), 'username', g.id, NULL, COALESCE(g."createdAt", now())
        FROM "Gym" g
        WHERE g."isDeleted" = false
          AND g.username IS NOT NULL
          AND btrim(g.username) <> '';
        """
    )
    op.execute(
        """
        INSERT INTO "LoginIdentity" (identifier, kind, "gymId", "userId", "createdAt")
        SELECT lower(btrim(g.email)), 'email', g.id, NULL, COALESCE(g."createdAt", now())
        FROM "Gym" g
        WHERE g."isDeleted" = false
          AND g.email IS NOT NULL
          AND btrim(g.email) <> '';
        """
    )
    op.execute(
        """
        INSERT INTO "LoginIdentity" (identifier, kind, "gymId", "userId", "createdAt")
        SELECT lower(btrim(u.username)), 'username', u."gymId", u.id, COALESCE(u."createdAt", now())
        FROM "User" u
        JOIN "Gym" g ON g.id = u."gymId"
        WHERE g."isDeleted" = false
          AND u.username IS NOT NULL
          AND btrim(u.username) <> '';
        """
    )
    op.execute(
        """
        INSERT INTO "LoginIdentity" (identifier, kind, "gymId", "userId", "createdAt")
        SELECT lower(btrim(u.email)), 'email', u."gymId", u.id, COALESCE(u."createdAt", now())
        FROM "User" u
        JOIN "Gym" g ON g.id = u."gymId"
        WHERE g."isDeleted" = false
          AND u.email IS NOT NULL
          AND btrim(u.email) <> '';
        """
    )

    # 4. Drop legacy username indexes superseded by LoginIdentity.
    op.execute('DROP INDEX IF EXISTS "uq_gym_username";')
    op.execute('DROP INDEX IF EXISTS "uq_user_gym_username";')


def downgrade() -> None:
    op.drop_index("ix_login_identity_user_id", table_name="LoginIdentity")
    op.drop_index("ix_login_identity_gym_id", table_name="LoginIdentity")
    op.drop_table("LoginIdentity")

    op.execute(
        """
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_indexes
            WHERE tablename = 'Gym'
              AND indexname  = 'uq_gym_username'
          ) THEN
            CREATE UNIQUE INDEX uq_gym_username ON "Gym" (username);
          END IF;
        END $$;
        """
    )
    op.execute(
        """
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_indexes
            WHERE tablename = 'User'
              AND indexname  = 'uq_user_gym_username'
          ) THEN
            CREATE UNIQUE INDEX uq_user_gym_username ON "User" ("gymId", username);
          END IF;
        END $$;
        """
    )
