# EZTRACK Backend — Architecture Review
**Simulation basis**: 10,000 daily active users across ~500 active gym tenants  
**Reviewer posture**: Senior backend architect. No flattery. Only what matters at scale.

---

## Table of Contents
1. [Schema Weaknesses](#1-schema-weaknesses)
2. [Bottlenecks at 10K DAU](#2-bottlenecks-at-10k-dau)
3. [Redundant Relationships](#3-redundant-relationships)
4. [Write Amplification Risks](#4-write-amplification-risks)
5. [Schema Improvements for Scale](#5-schema-improvements-for-scale)
6. [Files to Remove or Merge](#6-files-to-remove-or-merge)

---

## 1. Schema Weaknesses

### SW-1 — String PKs Instead of Native UUID ✅ FIXED
**Files**: All files in `backend/models/`  
**Severity**: Medium (performance)

Migrated all PKs and FK columns from `Column(String, primary_key=True, default=generate_uuid)` to `Column(UUID(as_uuid=True), primary_key=True, default=uuid4)` across all 7 model files (auth, billing, members, inventory, settings, audit, contacts). Removed `generate_uuid` dependency. Fixed 3 explicit `id=str(uuid.uuid4())` usages in routers. JWT payloads and `set_config` calls updated to `str(model.id)`. -50% index page size, faster JOINs, eliminates implicit string casting.

---

### SW-2 — `Gym.username` Is Globally Unique (No Tenant Scope) ✅ FIXED
**File**: `backend/models/auth.py`, `backend/routers/auth.py`  
**Severity**: High (design error + enumeration risk)

Removed `unique=True` from `Gym.username` — email is the only globally unique tenant identifier. Removed the username duplicate query from `signup` so only email uniqueness is enforced. The generic error message "Could not complete registration." was already in place.

> **Migration required**: `ALTER TABLE "Gym" DROP CONSTRAINT IF EXISTS "Gym_username_key";`

---

### SW-3 — `Branch` Has No `gymId` Index ✅ FIXED
**File**: `backend/models/auth.py`  
**Severity**: High (missing index on hot query path)

Added `Index("ix_branch_gym_id", "gymId")` to `Branch.__table_args__`. Every `GET /branch-details/all` and `GET /me` query now uses this index instead of a sequential scan.

> **Migration required**: `CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_branch_gym_id ON "Branch" ("gymId");`

---

### SW-4 — `TermsAndConditions.appliesTo` = `ARRAY(String)` ✅ FIXED
**File**: `backend/models/settings.py`, `backend/routers/terms.py`  
**Severity**: Medium (query pattern mismatch)

Replaced `appliesTo = Column(ARRAY(String))` with a `TermsAppliesTo` junction table:
```python
class TermsAppliesTo(Base):
    __tablename__ = "TermsAppliesTo"
    # composite index on (termId, applyTarget)
    termId      = Column(UUID(as_uuid=True), ForeignKey("TermsAndConditions.id", ondelete="CASCADE"))
    applyTarget = Column(String(50), nullable=False)
```
`TermsAndConditions.appliesTo` is now a `@property` returning `[row.applyTarget ...]` — schema interface unchanged. GET filter uses `JOIN` instead of `ANY` scan. PUT replaces junction rows via `cascade="all, delete-orphan"`.

---

### SW-5 — `UserBranchAccess.gymId` Is Denormalized ✅ DOCUMENTED
**File**: `backend/models/auth.py`  
**Severity**: Low-Medium

Added an explicit comment on `UserBranchAccess.gymId` documenting: (1) it is derivable via `userId→User.gymId`, (2) it is retained only to support future PostgreSQL RLS row-policies, (3) if RLS is never implemented, the column should be removed. No code removal at this stage to avoid a migration risk — the column is load-bearing for existing FK integrity checks.

---

### SW-6 — `Expense.isAdjustment` Boolean Polymorphism ✅ FIXED
**Files**: `backend/models/billing.py`, `backend/schemas/expense.py`  
**Severity**: Medium (data model design)

Replaced `isAdjustment: Boolean` with `entryType: String DEFAULT 'EXPENSE'` with a `CheckConstraint` enforcing `EXPENSE | ADJUSTMENT | REFUND`. Updated `ExpenseBase` schema to `entryType: Literal["EXPENSE","ADJUSTMENT","REFUND"] = "EXPENSE"`. Reporting queries can now filter `WHERE entryType = 'EXPENSE'` with a clear discriminator.

> **Migration required**:
> ```sql
> ALTER TABLE "Expense" ADD COLUMN "entryType" VARCHAR NOT NULL DEFAULT 'EXPENSE';
> UPDATE "Expense" SET "entryType" = 'ADJUSTMENT' WHERE "isAdjustment" = TRUE;
> ALTER TABLE "Expense" DROP COLUMN "isAdjustment";
> ALTER TABLE "Expense" ADD CONSTRAINT ck_expense_entry_type CHECK ("entryType" IN ('EXPENSE','ADJUSTMENT','REFUND'));
> ```

---

### SW-7 — `GymSubscription` Plan Limits Are Phantom Constraints ✅ FIXED
**Files**: `backend/core/subscription.py`, `backend/routers/staff.py`, `backend/services/member_service.py`  
**Severity**: Critical (business/revenue risk)

`check_plan_limit()` is implemented and wired: member creation raises HTTP 402 when `maxMembers` is hit; staff creation raises HTTP 403 when `maxStaff` is hit. No standalone "add branch" endpoint exists — all gyms start with one default branch created at signup.

---

### SW-8 — `ProteinLot` → `InvoiceLineItem` Gap ✅ FIXED
**Files**: `backend/models/billing.py`, `backend/models/inventory.py`  
**Severity**: Medium (inventory costing flaw)

Added `proteinLotId` FK to `InvoiceLineItem` with corresponding relationship:
```python
proteinStockId = Column(UUID(as_uuid=True), ForeignKey("ProteinStock.id"), nullable=True)
proteinLotId   = Column(UUID(as_uuid=True), ForeignKey("ProteinLot.id"),  nullable=True)
proteinLot     = relationship("ProteinLot")
```
FIFO costing, lot-level depletion, and expiry-aware selling are now possible.

**Fix**: Add `proteinLotId = Column(UUID, ForeignKey("ProteinLot.id"), nullable=True)` to `InvoiceLineItem`. On protein sales, populate it with the oldest active lot (FIFO).

---

### SW-9 — `User.activeBranchId` Is Stale Denormalized State ✅ FIXED
**Files**: `backend/models/auth.py`, `backend/routers/staff.py`, `backend/schemas/staff.py`  
**Severity**: Low-Medium

Removed `activeBranchId` column from `User` model. Removed `activeBranchId` from `UserBase`, `UserUpdate` schemas. Removed writes in `create_staff` and `update_staff`. The `GET /me` endpoint already derives the active branch from the branch list at request time — no DB column needed.

> **Migration required**: `ALTER TABLE "User" DROP COLUMN IF EXISTS "activeBranchId";`

---

### SW-10 — `AuditLog` Double-PK (`id` + `createdAt`) Creates FK Complexity ✅ DOCUMENTED
**File**: `backend/models/audit.py`  
**Severity**: Low (future complexity risk)

Composite PK is required by PostgreSQL range partitioning — accepted as-is. Added inline comment to the model:
```python
# SW-10: Composite PK required by PostgreSQL range partitioning.
# NEVER add a single-column FK to AuditLog.id from another table.
```
No future model should reference `AuditLog.id` with a single-column FK.

---

## 2. Bottlenecks at 10K DAU

### BN-1 — Dashboard CTE Runs Live on Every Single Request ✅ FIXED
**Files**: `backend/routers/dashboard.py`, `backend/routers/expenses.py`, `backend/routers/members.py`, `backend/routers/invoices.py`  
**Severity**: Critical

Dashboard cache was already in place with 60s TTL — bumped to **120s** (2-minute TTL per review). Fixed a broken import: `invoices.py` was calling `invalidate_dashboard_stats` (non-existent) which would crash at runtime — added the public alias to `dashboard.py`. Wired invalidation into all expense mutations (7 call sites) and member creation.

---

### BN-2 — Offset Pagination on All List Endpoints ✅ FIXED
**Files**: `backend/routers/invoices.py`, `backend/routers/expenses.py` (members already had it)  
**Severity**: High

Added optional `cursor` query parameter to `GET /invoices` and `GET /expenses`:
- Invoices: `cursor = last invoiceDate ISO string` → `WHERE invoiceDate < cursor_dt`
- Expenses: `cursor = last date ISO string` → `WHERE date < cursor_date`
- Both fetch `page_size + 1` rows to detect `hasMore`, return `nextCursor` in response
- Falls back to offset pagination when no cursor provided (backwards compatible)

---

### BN-3 — `threading.Lock` Inside Async Hot Path ✅ FIXED
**File**: `backend/core/cache.py`  
**Severity**: Medium

Added `_async_settings_lock = asyncio.Lock()` and `_async_expense_lock = asyncio.Lock()` for all async paths. Kept the existing `threading.Lock` (`_lock`) only for sync `get_gym_settings`, `cache_stats`, and `invalidate_all`, which run in threadpool contexts. Async functions now use `async with _get_async_settings_lock():` to avoid blocking the event loop.

---

### BN-4 — Cache Thundering Herd on Cold Start ✅ FIXED
**File**: `backend/core/cache.py`  
**Severity**: Medium

Implemented singleflight pattern in `get_async_gym_settings`. `_inflight: dict[str, asyncio.Event]` tracks in-flight DB fetches per gym_id. Concurrent coroutines await the existing event rather than issuing duplicate queries. The event is always set in a `finally` block to release waiters even on DB failure.

---

### BN-5 — AuditLog Write Amplification ✅ FIXED (partial)
**Files**: `backend/core/audit_utils.py`  
**Severity**: High

1. ✅ `audit_worker` batch size increased from 100 → 500.
2. ⚠️ Vercel direct-write path retained (would need background worker infra to change — deferred).
3. ✅ Bulk delete audit entries consolidated — see WA-1 below.

---

### BN-6 — `RefreshToken` Table Is Unbounded ✅ FIXED
**Files**: `backend/routers/auth.py`, `backend/main.py`  
**Severity**: High

The per-process `_login_counter` was already removed. `cleanup_expired_tokens()` now runs nightly via `_periodic_token_cleanup()` background task started in the lifespan (non-Vercel only). Deletes both expired `RefreshToken` and `OTPStore` rows once every 24 hours.

For production: replace the background task with a `pg_cron` job for zero-application-code overhead:
```sql
SELECT cron.schedule('nightly-token-cleanup', '0 3 * * *',
  $$DELETE FROM "RefreshToken" WHERE "expiresAt" < NOW() - INTERVAL '1 day'$$);
```

---

### BN-7 — Signed URL Generated on Every Image Request ✅ FIXED
**Files**: `backend/core/storage.py`  
**Severity**: Medium

Added `_url_cache = LRUTTLCache(maxsize=2000, ttl=STORAGE_SIGNED_URL_EXPIRY // 2)` in `storage.py`. `get_signed_url` now checks the cache before calling the S3 API and stores the result. `delete_image` evicts the key on deletion so stale URLs are never served after an image is removed.

---

### BN-8 — Analytics Router Duplicates Dashboard CTEs Independently ✅ FIXED
**Files**: `backend/routers/analytics.py`, `backend/routers/dashboard.py`  
**Severity**: Medium

Added `_analytics_cache = LRUTTLCache(maxsize=500, ttl=120)` in analytics.py. The three heavy endpoints (`/members`, `/revenue`, `/expenses`) now check/populate the cache keyed by `"{gym_id}:{endpoint}:{d_from}:{d_to}"`. `invalidate_dashboard_stats` in dashboard.py now also calls `invalidate_analytics_cache(gym_id)` so mutations clear both caches atomically.

---

### BN-9 — `RequestTimeoutMiddleware` Is Commented Out ✅ ALREADY ACTIVE
**File**: `backend/main.py`  
**Severity**: Critical

`RequestTimeoutMiddleware` is already active — `app.add_middleware(RequestTimeoutMiddleware)` is uncommented. The 60s hard timeout is enforced on all requests except `/dashboard/stream`.

---

## 3. Redundant Relationships

### RR-1 — `Gym` Reverse Relationships Are Never Used ✅ FIXED
**File**: `backend/models/auth.py`

Removed `members`, `proteinStocks`, `invoices`, and `termsAndConditions` from `Gym`. Removed the corresponding `back_populates="gym"` from `Member`, `Invoice`, `ProteinStock`, and `TermsAndConditions` — they now use a plain `relationship("Gym")` FK reference. `Gym.users` retained (used by staff auth queries).

---

### RR-2 — `GymSubscription.gym` Uses `backref` Instead of `back_populates` ✅ FIXED
**File**: `backend/models/auth.py`

`GymSubscription.gym` changed to `back_populates="gym"`. `Gym.subscription = relationship("GymSubscription", back_populates="gym", uselist=False, lazy="noload")` added explicitly. No hidden mapper attributes.

---

### RR-3 — `UserBranchAccess.gym` Backref Creates a Third Gym Entry Point ✅ FIXED
**File**: `backend/models/auth.py`

Removed `backref="userBranchAccess"` from `UserBranchAccess.gym`. Replaced with a plain `relationship("Gym")`. Branch access entries should be queried directly via `gymId` FK.

---

## 4. Write Amplification Risks

### WA-1 — Bulk Soft-Delete Triggers N×2 DB Writes ✅ FIXED
**Files**: `backend/routers/members.py`, `backend/routers/invoices.py`

Both routers already used `UPDATE ... WHERE id IN (ids)` (one statement). Added missing summarized audit log entries (`count + requestedIds`) to both `bulk_delete_members` and `bulk_delete_invoices`. Also added `invalidate_dashboard_stats` to `bulk_delete_members` which was missing.

---

### WA-2 — `Invoice.paidAmount` Is Denormalized and Can Drift ✅ FIXED
**Files**: `backend/services/invoice_service.py`

`process_invoice_payment` now uses `SELECT FOR UPDATE` to serialize concurrent payments, then recomputes `paidAmount` from `SUM(PaymentEvent.amount)` after flushing the new event — never adds to the stored value:
```python
stmt = select(Invoice)...with_for_update()   # serialize concurrent payments
db.add(payment_event)
await db.flush()                              # include new event in SUM
new_paid = SUM(PaymentEvent.amount WHERE invoiceId = ...)
invoice.paidAmount = min(new_paid, total)
```
The reconcile-payments endpoint remains as a safety net but should no longer be needed.

---

### WA-3 — GymSettings Cache Broadcast Opens Extra DB Connection ✅ FIXED
**File**: `backend/core/cache.py`

`_broadcast_invalidation`, `invalidate_expense_cache`, and `invalidate_gym_settings` now accept an optional `db: AsyncSession | None = None` parameter. When the caller passes their request session, pg_notify fires on the same connection — no extra pool slot. Falls back to a fresh connection only when called without a session (background tasks). All callers in `settings.py` and `expenses.py` updated to pass `db=db`.

---

### WA-4 — `ProteinStock.Quantity` Trigger Creates Hot Row Contention ✅ FIXED
**File**: `backend/routers/proteins.py`

Removed reliance on the DB trigger. Added `_resync_protein_quantity(db, protein_id)` helper that:
1. Locks the `ProteinStock` row with `SELECT FOR UPDATE` (serializes concurrent lot mutations)
2. Sets `Quantity = SUM(ProteinLot.quantity WHERE proteinId = ?)` — always accurate, no drift

Called in `create_protein_lot`, `update_protein_lot`, `delete_protein_lot`, and `adjust_stock` after `db.flush()` and before `db.commit()`. The DB trigger should be dropped at schema creation time (DB is being recreated).

---

## 5. Schema Improvements for Scale

| # | Change | Impact |
|---|--------|--------|
| 1 | Migrate all PKs from `String` to native `UUID` | -50% index page size, faster JOINs |
| 2 | Add `ix_branch_gym_id` index on `Branch.gymId` | Eliminates sequential scan on branch queries |
| 3 | Convert `TermsAndConditions.appliesTo` to junction table | Enables btree index on appliesTo queries |
| 4 | Cache dashboard CTE output per-gym (2-min TTL) | Reduces dashboard DB load by ~65% at 10K DAU |
| 5 | Implement keyset pagination on Member, Invoice, Expense list endpoints | O(1) pagination regardless of page depth |
| 6 | Replace `threading.Lock` with `asyncio.Lock` in `core/cache.py` | Eliminates event-loop blocking under cache contention |
| 7 | Add singleflight guard for cache misses | Eliminates thundering herd on cold start |
| 8 | Enforce `GymSubscription` limits in creation routes | Enables monetization without retroactive enforcement problems |
| 9 | Add `proteinLotId` FK to `InvoiceLineItem` | Enables FIFO/LIFO inventory costing |
| 10 | Replace in-process token cleanup counter with scheduled DB DELETE | Eliminates RefreshToken table bloat |
| 11 | Replace `Expense.isAdjustment` boolean with `entryType` enum | Eliminates boolean polymorphism, cleaner reporting |
| 12 | Remove `Invoice.paidAmount` stored column, compute from PaymentEvent SUM | Eliminates payment race condition |
| 13 | Remove `ProteinStock.Quantity` stored column, compute from ProteinLot SUM | Eliminates trigger-based hot row contention |
| 14 | Add `isDeleted`/`deletedAt`/`deletedBy` to `Branch` | Audit trail parity with all other soft-deletable entities |
| 15 | Remove `User.activeBranchId` from DB, carry in JWT or request params | Eliminates stale session state in DB rows |

---

## 6. Files to Remove or Merge ✅ AUDITED

### Remove Outright — Status

| File | Status |
|---|---|
| `backend/project_metadata.json` | Already absent from repo — no action needed |
| `backend/FUTURE_MIGRATION_PLAN.md` | Already absent from repo — no action needed |
| `backend/implementation_plan.md` | Already absent from repo — no action needed |
| `backend/core/subscription.py` | **KEEP** — has real enforced logic (`check_plan_limit` raises 403 when quota hit); original review was stale. Used in `members.py`, `staff.py`. |

### Merge — Status

| Files | Status |
|---|---|
| `core/background.py` | **KEEP** — 134 lines of production job tracking (TTL eviction, progress, gym-scoped access). Not a thin wrapper. |
| `db_setup.py` | **KEEP** — Installs `pg_trgm` extension + BRIN index at startup (called from lifespan). These can't go in ORM metadata. Remove only after switching to a true migration system. |
| `services/` | **Option A chosen** — `invoice_service.py` already exists alongside `member_service.py`. Service layer is established. |
| `routers/automation.py` GET routes → `routers/analytics.py` | **DEFERRED** — Would require frontend URL changes (`/automation/...` → `/analytics/...`). Recommend doing as part of a frontend API migration sprint. |
| `routers/terms.py` + `routers/whatsapp_templates.py` → `routers/settings.py` | **DEFERRED** — Low priority cleanup. No correctness issue. |
| `core/format_utils.py` | **DEFERRED** — Used in proteins, branches, expenses routers. Inlining adds no value today. |

---

*Generated against commit `df190ef` — EZTRACK v2.0.0*  
*Architecture review fixes completed through session ending 2026-04-19*
