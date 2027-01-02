"""Support superadmin accounts in LoginIdentity and RefreshToken.

Revision ID: 023_single_login
Revises: 022_whatsapp_auto_bills

Uses no session SET because production uses a transaction pooler.
"""

from alembic import context, op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "023_single_login"
down_revision = "022_whatsapp_auto_bills"
branch_labels = None
depends_on = None

_OWNER_CHECK_SQL = (
    '("gymId" IS NOT NULL AND "superAdminId" IS NULL) '
    'OR ("gymId" IS NULL AND "superAdminId" IS NOT NULL AND "userId" IS NULL)'
)


def _column_names(bind, table_name: str) -> set[str]:
    return {col["name"] for col in sa.inspect(bind).get_columns(table_name)}


def _index_names(bind, table_name: str) -> set[str]:
    return {idx["name"] for idx in sa.inspect(bind).get_indexes(table_name)}


def _fk_names(bind, table_name: str) -> set[str]:
    return {fk["name"] for fk in sa.inspect(bind).get_foreign_keys(table_name)}


def _check_names(bind, table_name: str) -> set[str]:
    return {ck["name"] for ck in sa.inspect(bind).get_check_constraints(table_name)}


def _check_superadmin_collisions(bind, has_sa_col: bool) -> None:
    """Stop the upgrade if any superadmin username duplicates another account."""
    sa_dups = bind.execute(
        sa.text(
            """
            SELECT COUNT(*) FROM (
                SELECT lower(btrim(username)) AS ident
                FROM "SuperAdmin"
                WHERE username IS NOT NULL AND btrim(username) <> ''
                GROUP BY lower(btrim(username))
                HAVING COUNT(*) > 1
            ) AS dup_sa
            """
        )
    ).scalar() or 0
    if sa_dups > 0:
        raise RuntimeError(
            "Migration 023_single_login stopped: duplicate superadmin usernames exist."
        )

    if has_sa_col:
        li_sql = """
            SELECT COUNT(*)
            FROM "SuperAdmin" sa
            JOIN "LoginIdentity" li ON li.identifier = lower(btrim(sa.username))
            WHERE sa.username IS NOT NULL
              AND btrim(sa.username) <> ''
              AND (li."superAdminId" IS NULL OR li."superAdminId" <> sa.id)
        """
    else:
        li_sql = """
            SELECT COUNT(*)
            FROM "SuperAdmin" sa
            JOIN "LoginIdentity" li ON li.identifier = lower(btrim(sa.username))
            WHERE sa.username IS NOT NULL
              AND btrim(sa.username) <> ''
        """
    li_collisions = bind.execute(sa.text(li_sql)).scalar() or 0
    if li_collisions > 0:
        raise RuntimeError(
            "Migration 023_single_login stopped: a superadmin username collides with an existing login identity."
        )


def _upgrade_owner_table(
    bind,
    table_name: str,
    fk_name: str,
    index_name: str,
    check_name: str,
    has_superadmin_table: bool,
    *,
    backfill_superadmins: bool = False,
) -> None:
    """Make gymId nullable and add superAdminId, index, FK, and owner check."""
    op.alter_column(
        table_name,
        "gymId",
        existing_type=postgresql.UUID(as_uuid=True),
        nullable=True,
    )

    cols = _column_names(bind, table_name)
    if "superAdminId" not in cols:
        op.add_column(
            table_name,
            sa.Column("superAdminId", postgresql.UUID(as_uuid=True), nullable=True),
        )

    if has_superadmin_table and fk_name not in _fk_names(bind, table_name):
        op.create_foreign_key(
            fk_name,
            table_name,
            "SuperAdmin",
            ["superAdminId"],
            ["id"],
            ondelete="CASCADE",
        )

    if index_name not in _index_names(bind, table_name):
        op.create_index(index_name, table_name, ["superAdminId"], unique=False)

    if backfill_superadmins and has_superadmin_table:
        op.execute(
            """
            INSERT INTO "LoginIdentity" (identifier, kind, "gymId", "userId", "superAdminId", "createdAt")
            SELECT lower(btrim(sa.username)), 'username', NULL, NULL, sa.id, COALESCE(sa."createdAt", now())
            FROM "SuperAdmin" sa
            WHERE sa.username IS NOT NULL
              AND btrim(sa.username) <> ''
            ON CONFLICT (identifier) DO NOTHING;
            """
        )

    if check_name not in _check_names(bind, table_name):
        op.create_check_constraint(check_name, table_name, _OWNER_CHECK_SQL)


def _downgrade_owner_table(
    bind,
    table_name: str,
    fk_name: str,
    index_name: str,
    check_name: str,
) -> None:
    """Delete superadmin rows and remove superAdminId schema changes."""
    cols = _column_names(bind, table_name)
    if "superAdminId" in cols:
        op.execute(f'DELETE FROM "{table_name}" WHERE "superAdminId" IS NOT NULL;')

    if check_name in _check_names(bind, table_name):
        op.drop_constraint(check_name, table_name, type_="check")

    if index_name in _index_names(bind, table_name):
        op.drop_index(index_name, table_name=table_name)

    if fk_name in _fk_names(bind, table_name):
        op.drop_constraint(fk_name, table_name, type_="foreignkey")

    if "superAdminId" in _column_names(bind, table_name):
        op.drop_column(table_name, "superAdminId")

    op.alter_column(
        table_name,
        "gymId",
        existing_type=postgresql.UUID(as_uuid=True),
        nullable=False,
    )


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    has_li = insp.has_table("LoginIdentity")
    has_rt = insp.has_table("RefreshToken")
    has_sa = insp.has_table("SuperAdmin")

    if not context.is_offline_mode() and has_li and has_sa:
        li_cols = _column_names(bind, "LoginIdentity")
        _check_superadmin_collisions(bind, "superAdminId" in li_cols)

    if has_li:
        _upgrade_owner_table(
            bind,
            "LoginIdentity",
            "fk_login_identity_super_admin_id",
            "ix_login_identity_super_admin_id",
            "ck_login_identity_owner",
            has_sa,
            backfill_superadmins=True,
        )

    if has_rt:
        _upgrade_owner_table(
            bind,
            "RefreshToken",
            "fk_refresh_token_super_admin_id",
            "ix_refresh_token_super_admin_id",
            "ck_refresh_token_owner",
            has_sa,
            backfill_superadmins=False,
        )


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)

    if insp.has_table("LoginIdentity"):
        _downgrade_owner_table(
            bind,
            "LoginIdentity",
            "fk_login_identity_super_admin_id",
            "ix_login_identity_super_admin_id",
            "ck_login_identity_owner",
        )

    if insp.has_table("RefreshToken"):
        _downgrade_owner_table(
            bind,
            "RefreshToken",
            "fk_refresh_token_super_admin_id",
            "ix_refresh_token_super_admin_id",
            "ck_refresh_token_owner",
        )
