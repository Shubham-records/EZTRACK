# How to Migrate the Database

EZTRACK uses **Alembic** for all schema changes. Migrations live in `backend/alembic/versions/`.

---

## Fresh DB Reset (drop + recreate)

Use this after a Supabase DB drop, or to start completely clean.

```bash
cd backend

# 1. Wipe the public schema
python scripts/reset_db.py          # prompts for confirmation
python scripts/reset_db.py --yes    # skip prompt (CI / scripts)

# 2. Apply all migrations from scratch
venv\Scripts\alembic upgrade head
```

That's it — all tables, indexes, RLS policies, triggers, and AuditLog partitions are created.

---

## Apply Pending Migrations (existing DB)

```bash
cd backend
venv\Scripts\alembic upgrade head
```

---

## Create a New Migration

When you add/change a model, create an Alembic migration:

```bash
cd backend
venv\Scripts\alembic revision -m "describe_what_changed"
```

This creates a new file in `backend/alembic/versions/`. Edit the `upgrade()` and `downgrade()` functions.

### Rules for writing migrations

- Always use `IF NOT EXISTS` / `IF EXISTS` in raw SQL to keep migrations idempotent.
- Never use `CREATE INDEX CONCURRENTLY` inside a migration — Alembic runs inside a transaction and Postgres rejects it.
- For new columns that already exist in the ORM model (added before the migration), use `ADD COLUMN IF NOT EXISTS`.

### Example: adding a column

```python
def upgrade() -> None:
    op.execute("""
        ALTER TABLE "Member"
        ADD COLUMN IF NOT EXISTS "nickname" VARCHAR(100);
    """)

def downgrade() -> None:
    op.execute('ALTER TABLE "Member" DROP COLUMN IF EXISTS "nickname";')
```

### Example: adding an index

```python
def upgrade() -> None:
    op.execute("""
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_indexes
            WHERE tablename = 'Member' AND indexname = 'ix_member_nickname'
          ) THEN
            CREATE INDEX ix_member_nickname ON "Member" (nickname);
          END IF;
        END $$;
    """)

def downgrade() -> None:
    op.execute('DROP INDEX IF EXISTS ix_member_nickname;')
```

---

## Check Current Migration State

```bash
cd backend
venv\Scripts\alembic current      # which revision is applied
venv\Scripts\alembic history      # full migration chain
venv\Scripts\alembic heads        # latest revision(s)
```

---

## Rollback One Migration

```bash
cd backend
venv\Scripts\alembic downgrade -1
```

---

## Migration Chain

```
000_create_tables          ← creates all tables (Base.metadata.create_all)
001_unique_constraints     ← gym/user unique indexes
002_member_status_indexes  ← partial indexes for Active/Expired status
003_partition_auditlog     ← AuditLog partitioned by month (2026-03 → 2027-12)
004_rls_policies           ← Row Level Security on all data tables
005_member_status_column   ← status_computed column + trigger + nightly function
006_optimized_dashboard_indexes
007_composite_hot_indexes
008_branch_soft_delete     ← isDeleted / deletedAt / deletedBy on Branch
009_trgm_brin_indexes      ← pg_trgm GIN indexes for member name/mobile search
```
