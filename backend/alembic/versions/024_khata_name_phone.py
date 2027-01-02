"""Replace KhataCustomer phone-only unique index with name + phone index.

Revision ID: 024_khata_name_phone
Revises: 023_single_login
"""

from alembic import context, op
import sqlalchemy as sa

revision = "024_khata_name_phone"
down_revision = "023_single_login"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    if not sa.inspect(bind).has_table("KhataCustomer"):
        return

    op.execute("DROP INDEX IF EXISTS uq_khata_customer_gym_phone;")
    op.execute(
        r"""
        CREATE UNIQUE INDEX IF NOT EXISTS uq_khata_customer_gym_name_phone
        ON "KhataCustomer" ("gymId", phone, lower(btrim(regexp_replace(name, E'\\s+', ' ', 'g'))))
        WHERE phone IS NOT NULL AND "isDeleted" = false;
        """
    )


def downgrade() -> None:
    bind = op.get_bind()
    if not sa.inspect(bind).has_table("KhataCustomer"):
        return

    if not context.is_offline_mode():
        dups = (
            bind.execute(
                sa.text(
                    """
                    SELECT COUNT(*) FROM (
                        SELECT "gymId", phone
                        FROM "KhataCustomer"
                        WHERE phone IS NOT NULL AND "isDeleted" = false
                        GROUP BY "gymId", phone
                        HAVING COUNT(*) > 1
                    ) AS dup_phones
                    """
                )
            ).scalar()
            or 0
        )
        if dups > 0:
            raise RuntimeError(
                "Migration 024_khata_name_phone stopped: one phone is used by more than one active customer in a gym."
            )

    op.execute("DROP INDEX IF EXISTS uq_khata_customer_gym_name_phone;")
    op.execute(
        """
        CREATE UNIQUE INDEX IF NOT EXISTS uq_khata_customer_gym_phone
        ON "KhataCustomer" ("gymId", phone)
        WHERE phone IS NOT NULL AND "isDeleted" = false;
        """
    )
