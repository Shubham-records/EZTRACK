# How to Add or Change Table Columns

All schema changes go through **Alembic migrations**. Never edit the DB directly — changes won't survive a reset.

---

## Step 1 — Update the ORM model

Edit the relevant file in `backend/models/`:

| Table | Model file |
|-------|-----------|
| Member | `models/members.py` |
| Invoice, InvoiceLineItem, PaymentEvent, Expense | `models/billing.py` |
| ProteinStock, ProteinLot | `models/inventory.py` |
| Gym, User, Branch, GymSubscription, RefreshToken | `models/auth.py` |
| GymSettings, MemberPricing, PTPricing, ProteinPricing, TermsAndConditions, WhatsAppTemplate | `models/settings.py` |
| ExternalContact | `models/contacts.py` |
| AuditLog, AuditQueue, SoftDeleteArchives | `models/audit.py` |

Example — adding a `nickname` column to Member:

```python
# models/members.py
nickname = Column(String(100), nullable=True)
```

## Step 2 — Create a migration

```bash
cd backend
venv\Scripts\alembic revision -m "add_member_nickname"
```

Edit the generated file in `backend/alembic/versions/`:

```python
def upgrade() -> None:
    op.execute("""
        ALTER TABLE "Member"
        ADD COLUMN IF NOT EXISTS "nickname" VARCHAR(100);
    """)

def downgrade() -> None:
    op.execute('ALTER TABLE "Member" DROP COLUMN IF EXISTS "nickname";')
```

## Step 3 — Apply it

```bash
venv\Scripts\alembic upgrade head
```

## Step 4 — Update schemas if needed

If the column should be exposed via the API, update the relevant file in `backend/schemas/`.

---

## Common Column Patterns

```python
# String
op.execute('ALTER TABLE "Member" ADD COLUMN IF NOT EXISTS "nickname" VARCHAR(100)')

# Integer with default
op.execute('ALTER TABLE "Member" ADD COLUMN IF NOT EXISTS "visitCount" INTEGER DEFAULT 0')

# Decimal/money
op.execute('ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "tipAmount" NUMERIC(12,2) DEFAULT 0')

# Boolean
op.execute('ALTER TABLE "Member" ADD COLUMN IF NOT EXISTS "isVIP" BOOLEAN DEFAULT FALSE NOT NULL')

# Nullable timestamp
op.execute('ALTER TABLE "Member" ADD COLUMN IF NOT EXISTS "lastVisitAt" TIMESTAMPTZ NULL')

# Text (long)
op.execute('ALTER TABLE "Member" ADD COLUMN IF NOT EXISTS "notes" TEXT')
```

---

## Adding an index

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
```

> Never use `CREATE INDEX CONCURRENTLY` inside a migration — it fails inside Alembic's transaction.
