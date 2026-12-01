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
    conn = op.get_bind()
    insp = sa.inspect(conn)
    has_gym = insp.has_table("Gym")
    has_user = insp.has_table("User")
    has_gym_and_user = has_gym and has_user

    # 1. Pre-flight duplicate check — abort cleanly before touching schema/data.
    if not context.is_offline_mode() and has_gym_and_user:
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
    if not insp.has_table("LoginIdentity"):
        if not has_gym_and_user:
            return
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

    login_indexes = {idx["name"] for idx in sa.inspect(conn).get_indexes("LoginIdentity")}
    if "ix_login_identity_gym_id" not in login_indexes:
        op.create_index("ix_login_identity_gym_id", "LoginIdentity", ["gymId"], unique=False)
    if "ix_login_identity_user_id" not in login_indexes:
        op.create_index("ix_login_identity_user_id", "LoginIdentity", ["userId"], unique=False)

    # 3. Backfill from active gyms (Gym.isDeleted = false) and all of their users
    #    (including inactive users so soft-deleted staff keep their reservation).
    if has_gym:
        op.execute(
            """
            INSERT INTO "LoginIdentity" (identifier, kind, "gymId", "userId", "createdAt")
            SELECT lower(btrim(g.username)), 'username', g.id, NULL, COALESCE(g."createdAt", now())
            FROM "Gym" g
            WHERE g."isDeleted" = false
              AND g.username IS NOT NULL
              AND btrim(g.username) <> ''
            ON CONFLICT (identifier) DO NOTHING;
            """
        )
        op.execute(
            """
            INSERT INTO "LoginIdentity" (identifier, kind, "gymId", "userId", "createdAt")
            SELECT lower(btrim(g.email)), 'email', g.id, NULL, COALESCE(g."createdAt", now())
            FROM "Gym" g
            WHERE g."isDeleted" = false
              AND g.email IS NOT NULL
              AND btrim(g.email) <> ''
            ON CONFLICT (identifier) DO NOTHING;
            """
        )
    if has_gym_and_user:
        op.execute(
            """
            INSERT INTO "LoginIdentity" (identifier, kind, "gymId", "userId", "createdAt")
            SELECT lower(btrim(u.username)), 'username', u."gymId", u.id, COALESCE(u."createdAt", now())
            FROM "User" u
            JOIN "Gym" g ON g.id = u."gymId"
            WHERE g."isDeleted" = false
              AND u.username IS NOT NULL
              AND btrim(u.username) <> ''
            ON CONFLICT (identifier) DO NOTHING;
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
              AND btrim(u.email) <> ''
            ON CONFLICT (identifier) DO NOTHING;
            """
        )

    # 4. Drop legacy username indexes superseded by LoginIdentity.
    if has_gym:
        gym_indexes = {idx["name"] for idx in sa.inspect(conn).get_indexes("Gym")}
        if "uq_gym_username" in gym_indexes:
            op.execute('DROP INDEX IF EXISTS "uq_gym_username";')
    if has_user:
        user_indexes = {idx["name"] for idx in sa.inspect(conn).get_indexes("User")}
        if "uq_user_gym_username" in user_indexes:
            op.execute('DROP INDEX IF EXISTS "uq_user_gym_username";')


def downgrade() -> None:
    insp = sa.inspect(op.get_bind())
    if insp.has_table("LoginIdentity"):
        login_indexes = {idx["name"] for idx in insp.get_indexes("LoginIdentity")}
        if "ix_login_identity_user_id" in login_indexes:
            op.drop_index("ix_login_identity_user_id", table_name="LoginIdentity")
        if "ix_login_identity_gym_id" in login_indexes:
            op.drop_index("ix_login_identity_gym_id", table_name="LoginIdentity")
        op.drop_table("LoginIdentity")

    if insp.has_table("Gym"):
        gym_indexes = {idx["name"] for idx in insp.get_indexes("Gym")}
        if "uq_gym_username" not in gym_indexes:
            op.execute('CREATE UNIQUE INDEX uq_gym_username ON "Gym" (username);')

    if insp.has_table("User"):
        user_indexes = {idx["name"] for idx in insp.get_indexes("User")}
        if "uq_user_gym_username" not in user_indexes:
            op.execute('CREATE UNIQUE INDEX uq_user_gym_username ON "User" ("gymId", username);')
