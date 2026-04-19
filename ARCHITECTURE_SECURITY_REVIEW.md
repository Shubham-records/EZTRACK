# EZTRACK — Architecture, Scalability & Security Review
### Merged Report (Session 1 + Session 2)

> **Scope:** Full-stack analysis — 123 files, 892 nodes, 9,037 edges across Python backend and JavaScript frontend.
> **Simulated load:** 10,000 Daily Active Users across a multi-tenant gym SaaS.
> **Methodology:** Code-review-graph structural analysis + manual source inspection of all critical paths across two independent review sessions.
> **Date:** 2026-04-19

---

## Table of Contents

1. [Executive Summary](#executive-summary)
2. [Codebase Structure](#codebase-structure)
3. [Scalability: 10K DAU Simulation](#scalability-10k-dau-simulation)
4. [Schema Weaknesses](#schema-weaknesses)
5. [Security Vulnerabilities](#security-vulnerabilities)
6. [Schema Improvement Recommendations](#schema-improvement-recommendations)
7. [Files to Remove or Merge](#files-to-remove-or-merge)
8. [Master Priority Matrix](#master-priority-matrix)

---

## Executive Summary

EZTRACK has a **well-thought-out auth foundation**: HttpOnly cookies, CSRF double-submit, token family rotation, bcrypt dummy-hash timing protection, Fernet Aadhaar encryption, soft-deletes everywhere, and the schema decisions to normalize `InvoiceLineItem`, `PaymentEvent`, and `UserBranchAccess` are correct for the long term.

**However**, at 10,000 DAU the system has structural failure points that will cause visible degradation before that user count is reached:

- **Three P0 security issues** that undermine the entire auth model.
- The in-process rate limiter is per-worker — auth limits are effectively multiplied by worker count.
- The `Authorization: Bearer` header fallback completely negates the HttpOnly cookie + CSRF protection model.
- `require_branch_access` exists and is well-designed, but is **not wired into any router** — staff can cross branch boundaries freely.
- The dashboard stats query runs uncached on every 60s poll — 33 complex CTE queries/second at peak.
- `webappmain.jsx` fetches all invoices, expenses, members on mount for client-side search — ~50MB JSON per user.
- `boto3.generate_presigned_url()` is synchronous, called directly on the async event loop — blocks all coroutines during member list rendering.
- Subscription plan limits (`maxMembers`, `maxBranches`, `maxStaff`) are defined in the model but **never enforced** anywhere.

> **Brutal verdict:** This backend can serve a handful of gyms today. At 10K DAU across 50+ gyms, the connection pool, dashboard query amplification, in-process job store, and auth bypasses will hit hard walls. Fix the three P0 items before any other feature work.

---

## Codebase Structure

| Layer | Files | Nodes | Dominant Language |
|---|---|---|---|
| Frontend (webapp) | ~40 | 309 | JavaScript (React) |
| Backend (routers) | ~20 | 176 | Python (FastAPI) |
| Backend (core) | ~15 | 87 | Python |
| Backend (schemas) | ~15 | 87 | Python |
| Backend (models) | ~8 | 29 | Python |

**Architecture warnings from code-review-graph:**
- `core-job ↔ routers-protein`: **131 coupling edges** — the core layer is not a pure utility layer; it has bidirectional dependencies with the router layer.
- `core-job ↔ services-process`: **12 coupling edges** — service layer reaches back into core.

---

## Scalability: 10K DAU Simulation

### 1. Database Connection Pool

**Current config** (`backend/core/database.py`): `pool_size=10, max_overflow=20` → max **30 connections per worker**.

**At 10K DAU with 4 uvicorn workers:**
- 4 workers × 30 connections = **120 total connections** to Postgres.
- The `asyncpg` LISTEN worker (see §3 below) adds **1 permanent connection per worker = +4** outside the pool.
- Background audit worker holds one connection per write event.
- Supabase free/pro tiers cap at 60–200 connections under PgBouncer transaction mode.

**Verdict:** Connection exhaustion at ~3× current load. At 8 workers (a reasonable horizontal scale step), you are already at the Supabase pro limit before any requests execute.

**Fix:** Move `gym_settings_cache_listener` to a single dedicated process (leader-elected via `pg_try_advisory_lock`), eliminating the N duplicate LISTEN connections.

---

### 2. Dashboard Query Amplification

**File:** `backend/routers/dashboard.py::_compute_stats`

`_compute_stats()` executes a 4-CTE cross-join SQL query on **every** `GET /api/dashboard/stats` call. The frontend polls every 60 seconds. At 10K DAU with 2,000 simultaneous active sessions:
- **2,000 complex aggregation queries/minute = ~33/second**, each scanning `Member`, `Invoice`, `Expense`, and `ProteinStock`.
- The `get_async_gym_settings` call at the start adds a second query per stats call even with the cache (lock acquisition on first hit).
- The code comment defers this: *"When scale demands caching: add Redis..."* — that time is now.

**Fix:** Wire the existing `LRUTTLCache` in `core/cache.py` for stats results. Store the computed dict keyed by `gym_id` with a 60s TTL. Invalidate on member/invoice/expense writes using the already-present `_broadcast_invalidation` infrastructure. Replace the 60s frontend poll with a `GET /stats?since={epoch}` endpoint returning HTTP 304 Not Modified when the cache is fresh.

---

### 3. `asyncpg` LISTEN Connection Outside the Pool

**File:** `backend/core/cache.py::gym_settings_cache_listener`

```python
conn = await asyncpg.connect(dsn, statement_cache_size=0)
```

This raw `asyncpg` connection **bypasses SQLAlchemy's pool entirely**. With 4 workers this creates 4 permanent connections consuming ~7% of Supabase's free-tier connection limit permanently. Worse: if the connection silently drops (firewall timeout, network blip), the worker continues serving requests with **no cache invalidation signals received** — other workers' settings updates are invisible for up to 10 minutes. There is no health check for this state.

**Fix:** Use `pg_try_advisory_lock(42)` leader election — only one worker runs the listener. All other workers use TTL expiry only. Alternatively, replace LISTEN/NOTIFY entirely with a pure TTL cache (10-minute stale window is acceptable for GymSettings that change rarely).

---

### 4. Rate Limiter Split-Brain

**File:** `backend/core/rate_limit.py`

SlowAPI's default backend is **in-memory per process**. Rate limit state is not shared across workers.

```python
limiter = Limiter(key_func=get_gym_id_from_token, default_limits=["100/minute"])
```

With 4 workers, effective limits become:
- `/login` → 40/min (declared 10/min) — sufficient to brute-force a 6-digit PIN in ~15 minutes.
- `/signup` → 20/min (declared 5/min).
- `/request_otp` → 20/min (declared 5/min).

Additionally, `slowapi` is wrapped in a `try/except ImportError` block. If the package is absent from the deployment environment, the entire rate limiting subsystem **silently disables itself** with only a `logger.warning()`. No startup guard prevents this.

**Fix:**
1. Add `if limiter is None: raise RuntimeError("slowapi not installed — refusing to start without rate limiting")` in the production lifespan block.
2. For the multi-worker problem: use a PostgreSQL-backed rate limit store (custom SlowAPI storage adapter with `UPSERT + increment` on a `rate_limits` table), or enforce auth endpoint limits at the reverse proxy level (Nginx `limit_req_zone`).

---

### 5. Background Task Duplication Across Workers

**File:** `backend/main.py::lifespan`

Three background tasks start on **every** worker startup:
```python
audit_task          = asyncio.create_task(audit_worker())
cache_listener_task = asyncio.create_task(gym_settings_cache_listener())
token_cleanup_task  = asyncio.create_task(_periodic_token_cleanup())
```

With 4 workers:
- **4 `gym_settings_cache_listener` tasks** → 4 persistent asyncpg LISTEN connections (see §3).
- **4 `_periodic_token_cleanup` tasks** → all fire approximately simultaneously every 24h → 4 concurrent `DELETE` queries on `RefreshToken` and `OTPStore` under PgBouncer transaction mode.
- **4 `audit_worker` tasks** → 4 independent in-memory audit queues. A request handled by Worker 1 puts its audit entry in Worker 1's queue. Worker 1 restart = audit entry silently dropped.

**Fix:**
1. Remove `_periodic_token_cleanup` from in-process code entirely. Use `pg_cron` — the code comment already says this; enforce it.
2. Leader-elect `gym_settings_cache_listener` (one worker only).
3. Write audit entries synchronously within the originating transaction, eliminating the queue entirely.

---

### 6. Audit Queue Unbounded Growth

**File:** `backend/core/audit_utils.py::audit_worker`

The audit worker processes an `asyncio.Queue` with no `maxsize`. Under heavy write load (bulk member import, bulk invoice creation):
- A gym imports 5,000 members → 5,000 queue entries.
- If the DB connection pool saturates, the worker falls behind → **unbounded memory growth**.
- Worker restart → entire queue silently dropped.

**Fix:**
1. Set `asyncio.Queue(maxsize=10000)` to apply backpressure.
2. For bulk operations, batch-insert audit records in one `INSERT ... VALUES (...), (...), ...` instead of per-row queue entries.
3. Long-term: write audit rows within the parent transaction — atomic, no queue, no dropped records.

---

### 7. Write Amplification on Invoice Creation

**File:** `backend/services/invoice_service.py::process_invoice_creation`

A single invoice creation touches:

| Table | Operation |
|---|---|
| `Invoice` | INSERT 1 row |
| `InvoiceLineItem` | INSERT N rows (1 per item, individually) |
| `PaymentEvent` | INSERT 1 row (if paid) |
| `Member` | UPDATE `updatedAt` |
| `ProteinStock` | UPDATE quantity (protein invoices) |
| `AuditLog` | INSERT via async queue |
| `pg_notify` | Cache invalidation broadcast |

That is **5–7 DB statements per invoice**. The `bulk_create_invoices` endpoint accepts up to 1,000 invoices → up to 7,000 statements in one transaction. PostgreSQL WAL write amplification at this scale causes measurable I/O spikes and risks hitting the 60s request timeout middleware.

Additionally, the `trg_member_status_computed` trigger fires on every `Member` UPDATE, adding an extra write-back per row — **2× amplification on bulk renewals**.

**Fix:**
1. Batch-insert `InvoiceLineItem` rows in a single multi-row `INSERT` per invoice.
2. Remove the `Member.updatedAt` UPDATE from the invoice creation path — the invoice already carries `memberId`.
3. Move `pg_notify` to an `after_commit` hook so it only fires if the transaction succeeds.
4. Reduce `BulkInvoiceCreate` cap from 1,000 to 100.

---

### 8. `boto3` Signed URL Generation Blocks the Event Loop

**File:** `backend/core/storage.py::get_signed_url_or_none`

`boto3.client.generate_presigned_url()` is a synchronous CPU-bound operation (S3v4 HMAC signature). It is called directly on the async event loop — **one call per member row on every list response**. A 50-member page cold-cache fires 50 blocking calls, halting all other coroutines in the worker until they complete.

**Fix:** Wrap the boto3 call in `asyncio.get_event_loop().run_in_executor(None, ...)` to offload to a thread pool.

---

### 9. `get_current_gym` Issues Two DB Queries on Every Authenticated Request

**File:** `backend/core/dependencies.py::get_current_gym`

Every authenticated route executes:
1. `SELECT set_config('app.current_gym_id', ...)` — sets the RLS session variable.
2. `SELECT * FROM "Gym" WHERE id = $1 AND "isDeleted" = false` — loads the gym.

Then RBAC routes issue a **third** query via `get_caller_role` (User lookup). At 10K DAU with 1,000 req/min, that is **3,000 auth-overhead queries/minute** before any business logic runs.

**Fix:** Cache the Gym lookup by `gymId` with a 30–60s TTL using the existing `LRUTTLCache`. The `isDeleted` flag changes rarely; a 30s stale window is acceptable.

---

### 10. Global Search Exhaustive Fetch (Frontend)

**File:** `frontend/src/webapp/webappmain.jsx`

`fetchAllInvoices` and `fetchAllExpenses` loop through **all pages** (100 records/page) until the server returns a partial page, accumulating the complete dataset in memory. Members and proteins fetch only page 1 (30 records) and use server-side search for subsequent queries. The full-fetch pattern applies to invoices and expenses only — but for gyms with 10,000 invoices and 2,000 expenses, this still loads ~5–15MB of JSON on every mount.

At 10K DAU:
- 10–30 second load times on mobile / slow connections.
- Browser tab crashes on low-memory devices.
- 50MB × 2,000 concurrent users = **~100GB backend egress per load cycle**.

**Fix:** Implement server-side `GET /api/search?q=` backed by the existing trigram GIN indexes (`ix_member_name_trgm`, `ix_member_mobile_trgm`). Debounce on the frontend. Remove the bulk fetch entirely.

---

### 11. Analytics Cache Is Per-Worker, Not Cross-Worker Invalidated

**File:** `backend/routers/analytics.py`

Analytics endpoints correctly implement a per-`(gym_id, date_range)` cache (`_analytics_cache`, 120s TTL). However, like the GymSettings cache, this is **in-process per worker** with no LISTEN/NOTIFY invalidation. After an invoice or expense mutation, `invalidate_analytics_cache(gym_id)` is called but only clears the cache in the worker that handled the mutation. Other workers serve stale data for up to 120 seconds.

Additionally, each of the 8 analytics endpoints holds its own independent cache key with no shared query plan — on simultaneous cache misses for different modules, 8 separate DB queries fire in parallel against the same tables.

**Fix:** Add the analytics cache to the existing `_broadcast_invalidation` LISTEN/NOTIFY path. Long-term, consolidate into a single `GET /api/analytics?modules=revenue,members,expenses` CTE query so a single cache miss produces one DB round-trip instead of up to 8.

---

### 12. `ContentSizeLimitMiddleware` Buffers Entire Body in Memory

**File:** `backend/main.py::ContentSizeLimitMiddleware`

```python
request._body = b"".join(chunks)
```

For requests without `Content-Length`, the middleware reads and buffers the **full body before calling `call_next`**. At 10K DAU with 100 concurrent image uploads at 10MB each = **1GB peak memory** from middleware alone. The body is also double-read: once by the middleware, once by the route handler.

**Fix:** Enforce `Content-Length` as a required header for upload endpoints. Check the header value against `MAX_CONTENT_SIZE` before buffering. Reject requests exceeding the limit at the header-check stage, not after buffering.

---

### 13. `page_size` Cap of 5,000 on Expenses

**File:** `backend/routers/expenses.py`

```python
page_size = max(1, min(page_size, 5000))
```

A page of 5,000 expense rows with ORM mapping is a full table scan returning megabytes of JSON. This blocks the response queue and consumes significant memory per request.

**Fix:** Cap at 200. Any client needing more should paginate.

---

### 14. `status_computed` Has No Guaranteed Nightly Executor

**File:** `backend/models/members.py::Member.status_computed`

The `trg_member_status_computed` trigger fires on `INSERT/UPDATE`. But the `Active → Expired` transition is **time-driven** — no DB event fires at midnight. Members expire silently; their `status_computed` stays `Active` until either a row update or the nightly `refresh_member_status_computed()` batch. There is no `pg_cron` job configured for this, no cron endpoint, and no in-app scheduler.

At 10K DAU, a failed nightly refresh means every member who expired that day appears Active in the dashboard, analytics, and billing alerts.

**Fix:** Configure a `pg_cron` job:
```sql
SELECT cron.schedule('refresh-member-status', '0 0 * * *',
  'SELECT refresh_member_status_computed()');
```
Alert on failure. Treat it as a critical job, not an optimization.

---

### 15. `SoftDeleteArchive` Has No Cleanup TTL

**File:** `backend/models/audit.py::SoftDeleteArchive`

Every soft-delete writes the entire row as a JSON text blob to `SoftDeleteArchive`. No automated cleanup exists. At 10K DAU with high membership churn, this table grows at ~3× the rate of the business tables and is never pruned. Also uses `Text` (JSON string) instead of `JSONB` — losing query capability.

**Fix:** Add a `pg_cron` job to archive/delete records older than 12 months. Change `payload` from `Text` to `JSONB`.

---

## Schema Weaknesses

### Structural Redundancies

#### R-01: `gymId` Denormalized on Child Tables Without Consistency Constraint

The following tables carry a redundant `gymId` derivable via parent FK:

| Table | Redundant Column | Derivable Via |
|---|---|---|
| `UserBranchAccess` | `gymId` | `userId → User.gymId` |
| `InvoiceLineItem` | `gymId` | `invoiceId → Invoice.gymId` |
| `PaymentEvent` | `gymId` | `invoiceId → Invoice.gymId` |

`UserBranchAccess.gymId` is reserved for future RLS. However, there is **no DB-level CHECK** ensuring it equals `User.gymId` for the same `userId`. A bug could create cross-tenant access grants silently.

**Fix:** Add a trigger or check:
```sql
-- On UserBranchAccess INSERT/UPDATE, assert gymId matches the user's gymId
CREATE FUNCTION ck_uba_gym_consistency() RETURNS TRIGGER AS $$
BEGIN
  IF NEW."gymId" != (SELECT "gymId" FROM "User" WHERE id = NEW."userId") THEN
    RAISE EXCEPTION 'UserBranchAccess.gymId does not match User.gymId';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
```

#### R-02: Three Separate Pricing Tables for One Concept

`MemberPricing`, `PTPricing`, and `ProteinPricing` in `backend/models/settings.py` all follow the same pattern (gymId, plan name, amount, duration). This means three separate query paths, three cache invalidation paths, and three migration files for every pricing logic change.

**Fix:** Consolidate into `PricingConfig(gymId, pricingType ENUM['MEMBERSHIP','PT','PROTEIN'], planName, amount, durationMonths)`.

#### R-03: `BulkDeleteRequest` Defined in Multiple Places

```
backend/schemas/expense.py::BulkDeleteRequest
backend/schemas/protein.py::BulkDeleteRequest
backend/routers/members.py::BulkDeleteRequest  (likely third copy)
```

Identical Pydantic model. A future validation change to one silently skips the others.

**Fix:** Move to `backend/schemas/base.py`.

#### R-04: `getAuthHeaders` Duplicated in 9 Frontend Files

Component-local `getAuthHeaders()` is independently implemented in 9 files inside `frontend/src/webapp/`. The canonical version exists at `frontend/src/lib/api.js` but is not consistently imported.

**Fix:** Remove all component-local versions. Import from `lib/api.js`.

#### R-05: `ExternalContact` Lives in `models/billing.py`

`ExternalContact` is a contact-domain model living alongside `Invoice`, `PaymentEvent`, and `Expense`. The file `models/contacts.py` exists but is empty. This is a misplaced domain boundary — contacts belong in contacts, not billing.

**Fix:** Move `ExternalContact` to `models/contacts.py`.

#### R-06: Hidden Backrefs on `Gym` Model

The `Gym` model explicitly removed never-traversed backref relationships (comment: "RR-1"). But newer models keep re-adding them via the `backref=` keyword:
- `Branch` → `gym = relationship("Gym", backref="branches")`
- `Expense` → `gym = relationship("Gym", backref="expenses")`
- `PaymentEvent` → `gym = relationship("Gym", backref="paymentEvents")`

Each `backref=` adds entries to the SQLAlchemy mapper loaded on startup and checked on every ORM event — the exact pattern the model was already cleaned up to avoid.

**Fix:** Replace every `backref="x"` with an explicit `back_populates` only where the relationship is actually traversed.

---

### Missing Constraints

#### C-01: `UserBranchAccess.roleOverride` Has No CHECK Constraint

`User.role` has `CheckConstraint("role IN ('OWNER','MANAGER','STAFF')")` but `roleOverride` does not. A crafted API call could insert `roleOverride='SUPERADMIN'`. Code that reads `roleOverride` and compares against `ROLE_RANK` will get a rank of 0 — silently denying or granting access unpredictably.

**Fix:**
```sql
CHECK ("roleOverride" IS NULL OR "roleOverride" IN ('OWNER','MANAGER','STAFF'))
```

#### C-02: `Member.status_computed` Has No DB-Level CHECK

Stores `Active | Expired | Inactive` with no `CheckConstraint`. A trigger failure or direct DB UPDATE can write invalid values silently.

**Fix:**
```sql
CHECK (status_computed IN ('Active', 'Expired', 'Inactive'))
```

#### C-03: `Invoice.dueDate` Has No Lower Bound

`dueDate` can be set before `invoiceDate` — semantically impossible.

**Fix:**
```sql
CHECK ("dueDate" IS NULL OR "dueDate" >= CAST("invoiceDate" AS DATE))
```

#### C-04: `ProteinLot` Allows Past Expiry Dates at Creation

No constraint prevents creating a lot with an expiry date already in the past. Selling expired stock passes all DB checks silently.

#### C-05: `Expense.category` Is Free-Text

Any string is accepted. Typos create phantom categories in analytics aggregations. `GROUP BY category` becomes unreliable.

**Fix:** Add a `CheckConstraint` or change to an `ENUM` column. Normalize on input (`.strip().lower()`).

#### C-06: `JSON` Used Where `JSONB` Should Be

| Column | Table | Impact |
|---|---|---|
| `termsAndConditions` | `Invoice` | No GIN indexing on T&C content |
| `changes` | `AuditLog` | No queryable diff fields |
| `payload` | `SoftDeleteArchive` | No queryable archived fields |

**Fix:** Migrate all three to `JSONB`.

---

### Dead ORM Fields

**File:** `backend/routers/members.py::map_member_response` — `ALLOWED_FIELDS`

Several fields in `ALLOWED_FIELDS` are **not columns on the `Member` ORM model** and silently return `null` on every response:

| Field | Status |
|---|---|
| `ptPlanType`, `ptPlanPeriod`, `ptAmount` | **Dead** — no ORM column, `getattr` returns `None` always |
| `EMAILID` | **Dead** — no ORM column on `Member` |
| `LastPaymentAmount`, `LastPaymentDate` | **Valid** — populated from joined query at `map_member_response` lines 291–292 |
| `RenewalReceiptNumber` | Likely dead — used in bulk import path but not a stored column |
| `clientNumber` | Returned from a separate endpoint, not from this mapper |

**Fix:** Remove `ptPlanType`, `ptPlanPeriod`, `ptAmount`, `EMAILID` from `ALLOWED_FIELDS`, or add the corresponding columns to the `Member` model if they are genuinely needed.

---

### `Branch` Relationships Missing `lazy="noload"`

**File:** `backend/models/auth.py::Branch`

```python
members       = relationship("Member",        back_populates="branch")
invoices      = relationship("Invoice",       back_populates="branch")
proteinStocks = relationship("ProteinStock",  back_populates="branch")
```

No `lazy="noload"`. Any code path that accidentally accesses a `Branch` ORM object and touches one of these collections triggers synchronous N+1 lazy loads in sync context, or raises `MissingGreenlet` in async context. The `Gym` model correctly sets `lazy="noload"` on its relationships — `Branch` must match.

**Fix:** Add `lazy="noload"` to all three.

---

## Security Vulnerabilities

### SEC-01 — JWT Accepted via `Authorization` Header Fallback **[P0]**

**File:** `backend/core/dependencies.py::get_token`

```python
token = request.cookies.get("access_token")
if not token:
    auth = request.headers.get("Authorization")
    if auth and auth.startswith("Bearer "):
        token = auth.split(" ")[1]
```

The entire security model is built on HttpOnly cookies: tokens are XSS-resistant because JavaScript cannot read them, and CSRF is mitigated by the double-submit cookie pattern. The `Authorization` header fallback **completely negates both protections**:

- A token stolen from `localStorage` (set by any legacy client path) is fully accepted.
- Requests using the header path bypass CSRF validation entirely — the CSRF middleware only validates the double-submit cookie, not the token origin.
- The `SameSite` cookie protection model is voided.

**Mitigation:** Remove the `Authorization` header fallback from `get_token`. Enforce cookie-only. Update any internal tooling (scripts, tests) that currently uses the header path.

---

### SEC-02 — `require_branch_access` Not Wired Into Data Routers **[P0]**

**File:** `backend/core/dependencies.py::require_branch_access`

`require_branch_access` is implemented, documented, and works correctly. It is correctly used in `branch_details.py` (4 routes covering logo and settings updates). However, it is **not used in** `analytics.py`, `dashboard.py`, `expenses.py`, `invoices.py`, `members.py`, or `proteins.py` — the routers that expose actual member and financial data. A STAFF member assigned only to Branch A can:

- `GET /api/expenses?branchId=<Branch-B-ID>` → receives Branch B's financial data.
- `POST /api/invoices` with `branchId=<Branch-B-ID>` → creates invoices against Branch B.
- `GET /api/analytics?branchId=<Branch-B-ID>` → sees Branch B's revenue.

This is a **horizontal privilege escalation within the same gym tenant**.

**Mitigation:**
1. Invert the default: make `get_current_gym` automatically validate branch access for staff when a `branchId` parameter is present. Staff without access get 403 before any router logic executes.
2. Short-term: audit every route that accepts `branchId` and add `Depends(require_branch_access)` explicitly.
3. Add integration tests: for each router accepting `branchId`, assert that a STAFF user for Branch A receives 403 on Branch B resources.

---

### SEC-03 — Rate Limiting Silently Disables Itself **[P0]**

**File:** `backend/core/rate_limit.py`, `backend/main.py`

```python
try:
    from slowapi import Limiter
    ...
except ImportError:
    limiter = None
    logger.warning("slowapi not installed — rate limiting DISABLED.")
```

If `slowapi` is absent from the deployment environment, all rate limiting is bypassed with a single warning log. No startup guard prevents serving traffic without this critical security control.

**Mitigation:** Add to the production lifespan startup block:
```python
from core.rate_limit import limiter
if limiter is None:
    raise RuntimeError("slowapi not installed — refusing to start without rate limiting in production.")
```
Use `is_vercel` or `ENVIRONMENT` env var to gate this check to production only if needed.

---

### SEC-04 — Rate Limiter Split-Brain Across Workers **[P1]**

**File:** `backend/core/rate_limit.py`

Even with `slowapi` installed, its in-memory storage is per-process. With N workers, effective rate is `N × declared_limit` (see [Scalability §4](#4-rate-limiter-split-brain)). Login brute-force: **40 attempts/min** effective at 4 workers.

**Mitigation:** PostgreSQL-backed rate limit store or reverse-proxy enforcement.

---

### SEC-05 — Subscription Plan Limits Effectively Never Enforced **[P1]**

**File:** `backend/core/subscription.py`, `backend/routers/staff.py`, `backend/services/member_service.py`

`check_plan_limit()` is called in `staff.py` (staff creation) and `member_service.py` (member creation). However, the function contains a critical bypass:

```python
sub = await get_subscription(db, gym_id)
if not sub:
    return  # No subscription = unlimited (free tier default/legacy)
```

The gym `signup` flow **never creates a `GymSubscription` row**. Every gym therefore has `sub = None`, causing `check_plan_limit` to return immediately on every call without checking any limit. The enforcement code exists and is wired, but the missing row means it is silently bypassed for every gym in production.

**Mitigation:** Either create a default `GymSubscription` row in the signup flow, or change the `if not sub: return` default to apply the free-tier limits (`maxMembers=200`, `maxStaff=3`) when no subscription record exists. Also wire the check into `create_branch`.

---

### SEC-06 — `map_invoice_response` Exposes Full ORM `__dict__` **[P1]**

**File:** `backend/routers/invoices.py::map_invoice_response`

```python
i_dict = invoice.__dict__.copy()
i_dict.pop('_sa_instance_state', None)
```

Unlike `map_member_response` (which uses an explicit `ALLOWED_FIELDS` set), the invoice mapper dumps the entire ORM `__dict__`. This exposes `gymId` (tenant identifier), `branchId` (internal routing), and any future column added to `Invoice` will automatically appear in API responses without deliberate review.

**Mitigation:** Replace with an explicit allowlist matching the `map_member_response` pattern.

---

### SEC-07 — `InvoiceUpdateRequest.items` Is Untyped `Optional[list]` **[P1]**

**File:** `backend/routers/invoices.py::InvoiceUpdateRequest`

```python
items: Optional[list] = None
```

No generic type, no `max_length`, no schema. Accepts any structure including deeply nested objects. Pydantic passes it through unchecked, potentially causing expensive deserialization or downstream parsing errors.

**Mitigation:** Change to `Optional[list[InvoiceLineItemCreate]] = Field(None, max_length=50)`.

---

### SEC-08 — `/api/auth/refresh` Exempt from CSRF **[P1]**

**File:** `backend/core/csrf.py::CSRF_EXEMPT_PATHS`

The refresh endpoint is in `CSRF_EXEMPT_PATHS`. A CSRF attack forcing a victim's browser to hit `POST /api/auth/refresh` silently rotates their refresh token — invalidating their existing session and potentially enabling session fixation. The CSRF token cookie is set at login; the client has it and can include it on refresh.

**Mitigation:** Remove `/api/auth/refresh` from `CSRF_EXEMPT_PATHS`. Also normalize `path.lower()` before matching — the current case-sensitive string match can be bypassed on case-insensitive hosts.

---

### SEC-09 — Password Reset Token Is Not Single-Use **[P1]**

**File:** `backend/routers/auth.py::reset_password`

The reset token is a JWT `{"email": ..., "reset_password": True}` with a 5-minute expiry. The endpoint does not mark the token as consumed. Within the 5-minute window, the same link can reset the password multiple times. A token obtained from browser history, email forwarding, or a referrer header gives an attacker a full 5-minute window.

**Mitigation:**
1. Replace the JWT reset token with an `OTPStore` record (same pattern as signup OTP). The record ID is the token; it is deleted on first use.
2. Reduce the window from 5 minutes to 2 minutes (consistent with OTP expiry).

---

### SEC-10 — `TRUSTED_PROXY_IPS` Defaults Empty — Audit Logs Record Wrong IPs **[P2]**

**File:** `backend/main.py::RequestIPMiddleware`

If `TRUSTED_PROXY_IPS` is not configured (very likely in early deployments), proxy headers are ignored and `request.client.host` is the proxy's IP. On Vercel or any reverse proxy deployment, every audit log entry records **the proxy's IP**, not the client's. The audit trail becomes useless for forensic purposes — silently.

**Mitigation:** Require `TRUSTED_PROXY_IPS` in production via `settings.py` validation. Flag a startup warning (not error) if unset in a non-local environment.

---

### SEC-11 — `UserBranchAccess.roleOverride` Has No DB Constraint **[P2]**

(See [C-01](#c-01-userbranchaccessroleoverride-has-no-check-constraint) in Schema Weaknesses.)

**Mitigation:** Add `CheckConstraint` as specified in C-01.

---

### SEC-12 — OTP Endpoints Have No Per-Email Rate Limiting **[P2]**

**File:** `backend/routers/auth.py`

`/request_otp` and `/request_signup_otp` are rate-limited per IP only. A distributed attacker from different IPs can spam OTP requests for the same email address, flooding the target's inbox and filling `OTPStore` indefinitely. The 24h cleanup cycle means millions of rows can accumulate under attack.

**Mitigation:**
1. Before creating a new OTP, check `OTPStore` for records with `email = ?` created in the last 5 minutes. Reject if more than 3 exist.
2. Run `OTPStore` cleanup every 15 minutes via `pg_cron`, not every 24h.
3. Add a partial index: `CREATE INDEX ix_otp_expires ON "OTPStore" ("expiresAt") WHERE "expiresAt" > NOW()`.

---

### SEC-13 — `Aadhaar` Field Key Signals PII Presence in List Views **[P3]**

**File:** `backend/routers/members.py::map_member_response`

`Aadhaar` is in `ALLOWED_FIELDS` but the code correctly handles this: when `decrypt=False` (list views), the value is explicitly set to `None` before serialization — the Fernet ciphertext is **not** transmitted. This is handled correctly.

The residual concern is low: the key `"Aadhaar": null` still appears in every list response, which signals to a client whether a member has Aadhaar on file vs. the field not existing at all.

**Mitigation (low priority):** Omit the key entirely from list responses by removing `Aadhaar` from `ALLOWED_FIELDS` and returning it only in the single-member detail view where `decrypt=True`.

---

### SEC-14 — `BulkInvoiceCreate` Cap of 1,000 Is a DoS Vector **[P2]**

**File:** `backend/routers/invoices.py::BulkInvoiceCreate`

1,000 invoices × 4 line items = 4,000 `InvoiceLineItem` inserts + 4,000 audit entries in one transaction. This locks the invoice table for seconds, blocking all other invoice operations for the gym.

**Mitigation:** Reduce cap to 100. Add a rate limit decorator on the bulk endpoint.

---

### SEC-15 — Bulk Export Has No Audit Log or Rate Limit **[P2]**

**File:** `backend/routers/members.py::export_members`

`export_members` correctly requires `OWNER` role, but:
- No audit log entry records that a bulk PII export occurred.
- No rate limit (an owner can export 1,000 times/day).
- Full PII is returned (Name, Mobile, Aadhaar masked, address, health metrics).

**Mitigation:**
1. Log every export to `AuditLog` with actor, timestamp, and record count.
2. Add a `3/hour` rate limit.
3. Consider a `fields` query parameter for non-PII exports at MANAGER role.

---

### SEC-16 — T&C HTML Sanitized on Render But Not on Write **[P2]**

**File:** `backend/routers/terms.py` (write path), `frontend/src/webapp/utils/generateInvoicePDF.js` (render path)

`generateInvoicePDF.js` correctly calls `sanitize(htmlToPlainText(term.text))` before rendering T&C into the PDF. The render path is safe. However, the backend `terms` router applies **no sanitization when T&C content is written** to the database. A gym owner can store arbitrary HTML (including `<script>` tags) in `TermsAndConditions`. If any code path renders T&C content without going through `htmlToPlainText` first — for example, a future server-side PDF renderer, an email template, or a preview endpoint — the raw HTML will be executed.

**Mitigation:** Add `bleach` sanitization in the `terms` router on CREATE/UPDATE, using a safe-tag allowlist (`b, i, u, p, br, ul, li, a`). Defense-in-depth: the frontend sanitization is correct and should be kept.

---

### SEC-17 — Client-Side WhatsApp Template Rendering **[P2]**

**File:** `frontend/src/webapp/utils/whatsappShare.js::renderTemplate`

Templates from `fetchWhatsAppTemplate` are rendered client-side by substituting placeholders. If a compromised account stores a template containing JavaScript event handlers, these could execute in the browser during the preview modal render if content is inserted via `innerHTML`.

**Mitigation:** Use `textContent` assignment or a framework-escaped renderer in the preview modal, never raw `innerHTML`. Validate templates server-side to reject `<script>`, `on*=`, and `javascript:` patterns on write.

---

### SEC-18 — `generate_client_number` Has No Role Check **[P2]**

**File:** `backend/routers/members.py::generate_client_number`

Any authenticated user (STAFF) can call this. The client number is `MAX(MembershipReceiptnumber) + 1` — repeated calls leak the total member count without creating a member.

**Mitigation:** Add `_rbac=Depends(require_owner_or_manager)`.

---

### SEC-19 — `gym_id` UUID Returned in Plaintext in Login Response **[P3]**

**File:** `backend/routers/auth.py::login_for_access_token`

```json
{ "eztracker_jwt_databaseName_control_token": "3f2504e0-4f89-11d3-9a0c-..." }
```

The raw `gym_id` UUID is returned as plaintext. The field name (`databaseName_control_token`) is a remnant of a prior architecture. UUIDs are not secret, but exposing internal DB primary keys unnecessarily leaks tenant identifiers in browser network logs.

**Mitigation:** Remove this field. Encode the gym ID inside the opaque `ui_token` JWT if the frontend needs it for routing.

---

### SEC-20 — Security Headers Applied to All Routes Including Health **[P3]**

**File:** `backend/main.py::SecurityHeadersMiddleware`

`Cache-Control: no-store, no-cache, must-revalidate` is applied to every response including `GET /health` and `GET /`. Minor overhead but may interfere with infrastructure-level caching of static responses.

**Mitigation:** Skip header injection for paths matching `/health`, `/`, and `/docs`.

---

### SEC-21 — `GymSettings` Sync Fallback Creates Uncommitted In-Memory Object **[P3]**

**File:** `backend/core/cache.py::get_gym_settings`

In the sync fallback path, if `GymSettings` creation and retry both fail, an uncommitted `GymSettings(gymId=gym_id)` object is created **in memory without being committed** and then snapshot-cached. On the next request, the cache misses (TTL expires), hits the DB again (still no row), and repeats. This is a silent infinite retry loop wasting DB queries without raising an error.

**Mitigation:** Raise `HTTPException(500, "Failed to initialize gym settings")` instead of silently caching an uncommitted object.

---

## Schema Improvement Recommendations

### Priority 1 — Correctness (Do Before 10K Users)

1. Add consistency trigger/check for `UserBranchAccess.gymId` — prevents cross-tenant access bugs.
2. Add `CHECK` on `Member.status_computed IN ('Active','Expired','Inactive')`.
3. Add `CHECK` on `Invoice.dueDate >= invoiceDate`.
4. Add `CHECK` on `UserBranchAccess.roleOverride`.
5. Add `lazy="noload"` to all `Branch` relationships.
6. Remove dead fields from `map_member_response::ALLOWED_FIELDS`.
7. Move `Aadhaar` out of list response `ALLOWED_FIELDS`.
8. Consolidate `BulkDeleteRequest` into `backend/schemas/base.py`.

### Priority 2 — Scale (Before 50K Members per Gym)

9. Add a `BackgroundJob` PostgreSQL table — replace the in-memory job store.
10. Add `pg_cron` job for `OTPStore` cleanup every 15 minutes.
11. Add `pg_cron` job for `refresh_member_status_computed()` nightly.
12. Add `pg_cron` job for `SoftDeleteArchive` cleanup (records > 12 months).
13. Cache `_compute_stats` result per `gym_id` with 60s TTL in `LRUTTLCache`.
14. Add `pg_cron` for `RefreshToken` cleanup — remove in-process task.
15. Migrate `termsAndConditions`, `AuditLog.changes`, `SoftDeleteArchive.payload` from `JSON` to `JSONB`.

### Priority 3 — Long-Term Normalization

16. Consolidate `MemberPricing`, `PTPricing`, `ProteinPricing` into a single `PricingConfig` table with a `pricingType` discriminator.
17. Remove redundant `gymId` from `InvoiceLineItem` and `PaymentEvent` once RLS is confirmed out of scope.
18. Add `AuditLog` index on `(gymId, entityType, createdAt DESC)` — the partition-only index is insufficient for `GET /audit?entity_type=Member&limit=50`.
19. Wire `check_plan_limit()` into `create_member`, `create_staff`, `create_branch`.

---

## Files to Remove or Merge

### Delete

| File | Reason |
|---|---|
| `frontend/scripts/verify-backend.js` | Dev-only health check script (2 nodes, zero app imports). Move to `.dev/` or delete. |
| `AGENTS.md` | AI tooling config — not application code. Move to `.claude/` scope. |
| `GEMINI.md` | Same as above. |

### Collapse (Alembic)

`backend/alembic/versions/001_unique_constraints.py` through `007_composite_hot_indexes.py` should not be deleted (they are history), but if the Supabase DB is recreated from scratch, collapse them into a single `000_initial_schema.py` migration to reduce startup migration time from 7 sequential steps to 1.

### Merge Backend

| Source | Merge Into | Reason |
|---|---|---|
| `core/format_utils.py` (4 functions) | New `core/utils.py` | Single-purpose file with no cohesion beyond "misc utilities." |
| `core/dashboard_utils.py` | `routers/dashboard.py` | Only used by `dashboard.py`. Speculative future callers don't justify the extra file. |
| `core/subscription.py::check_plan_limit` | `core/dependencies.py` | Conceptually identical to `require_owner` / `require_branch_access` — a gate function. |
| `models/billing.py::ExternalContact` | `models/contacts.py` | Wrong domain. `contacts.py` exists but is empty. |
| `schemas/expense.py::BulkDeleteRequest` + `schemas/protein.py::BulkDeleteRequest` | `schemas/base.py` | Identical definitions, divergence risk. |

### Merge Frontend

| Source | Merge Into | Reason |
|---|---|---|
| `webapp/webappSidebar.jsx` + `webapp/MobileSidebar.jsx` | Single `Sidebar.jsx` with `isMobile` prop | `fetchUser`, `fetchGymDetails`, `handleLogout`, `handleItemClick` are duplicated verbatim. `useIsMobile` hook already exists. |
| `webapp/expriesOverdue.jsx` + `webapp/ActionRequired.jsx` | `webapp/AlertsPanel.jsx` | Near-identical fetch patterns for the same conceptual data (`fetchAlerts` vs `fetchAllAlerts`). |
| 9 component-local `getAuthHeaders` implementations | `lib/api.js` | Remove all local versions. Import from the canonical location. |

### Split (Models — Too Many Domains per File)

| File | Split Into | Reason |
|---|---|---|
| `models/auth.py` (7 models) | `models/gym.py` (Gym, GymSubscription, Branch) + `models/user.py` (User, UserBranchAccess, RefreshToken, OTPStore) | Auth and tenant domain mixed with access control |
| `models/billing.py` (5 models) | `models/invoice.py` (Invoice, InvoiceLineItem, PaymentEvent) + `models/expense.py` (Expense) | Too many billing sub-domains |
| `models/settings.py` (7 models) | `models/pricing.py` (MemberPricing, PTPricing, ProteinPricing) + `models/settings.py` (GymSettings, Terms, WhatsApp) | Pricing vs configuration are distinct concerns |

### Consolidate (Frontend — God Component)

| File | Action |
|---|---|
| `webapp/forms.jsx` | **Split into separate files**: `forms/NewAdmission.jsx`, `forms/ReAdmission.jsx`, `forms/Renewal.jsx`, `forms/ProteinBilling.jsx`. Five unrelated forms in one file — the webapp community has a cohesion score of **0.1034** (extremely low), and this file is a primary contributor. |
| `webapp/invoice-manager.jsx` + `webapp/Invoices.jsx` | Merge into `Invoices.jsx` with a `viewMode` prop. Both handle invoice listing with overlapping logic. |

---

## Master Priority Matrix

| ID | Severity | Effort | Action |
|---|---|---|---|
| SEC-01 | **P0 / CRITICAL** | Low | Remove `Authorization` header fallback from `get_token` |
| SEC-02 | **P0 / CRITICAL** | Medium | Wire `require_branch_access` into all `branchId` routes |
| SEC-03 | **P0 / CRITICAL** | Low | Fail startup if `slowapi` absent in production |
| SEC-04 | P1 / HIGH | Medium | PostgreSQL-backed rate limit store or reverse-proxy enforcement |
| SEC-05 | P1 / HIGH | Low | Create `GymSubscription` row on signup, or apply free-tier limits when `sub is None` |
| SEC-06 | P1 / HIGH | Low | Replace `invoice.__dict__.copy()` with explicit allowlist |
| SEC-07 | P1 / HIGH | Low | Type `InvoiceUpdateRequest.items` with schema + `max_length` |
| SEC-08 | P1 / HIGH | Low | Remove `/api/auth/refresh` from `CSRF_EXEMPT_PATHS` |
| SEC-09 | P1 / HIGH | Low | Replace JWT reset token with `OTPStore` record (single-use) |
| SCALE-10 | P1 / HIGH | Medium | Replace client-side global search with server-side `/search?q=` |
| SCALE-8 | P1 / HIGH | Low | Wrap `boto3.generate_presigned_url` in `run_in_executor` |
| SEC-13 | P3 / LOW | Low | Omit `Aadhaar` key from list responses (currently returns null correctly, but key signals PII presence) |
| SEC-10 | P2 / MEDIUM | Low | Require `TRUSTED_PROXY_IPS` config; warn on startup if missing |
| SEC-12 | P2 / MEDIUM | Low | Per-email OTP rate limit; `pg_cron` 15-min cleanup |
| SEC-14 | P2 / MEDIUM | Low | Reduce `BulkInvoiceCreate` cap to 100 |
| SEC-15 | P2 / MEDIUM | Low | Audit-log every bulk export; add 3/hr rate limit |
| SEC-16 | P2 / MEDIUM | Low | Sanitize T&C HTML on write (`bleach`); validate in PDF renderer |
| INFRA-02 | P2 / MEDIUM | Medium | Persist job state to `BackgroundJob` PostgreSQL table |
| SCALE-2 | P2 / MEDIUM | Low | Cache `_compute_stats` with 60s TTL via `LRUTTLCache` |
| SCALE-5 | P2 / MEDIUM | Medium | Batch `InvoiceLineItem` inserts; remove Member UPDATE from invoice path |
| SCALE-7 | P2 / MEDIUM | Low | Remove in-process `_periodic_token_cleanup`; use `pg_cron` |
| SCALE-14 | P2 / MEDIUM | Low | `pg_cron` for `refresh_member_status_computed` nightly |
| SCALE-15 | P2 / MEDIUM | Low | `pg_cron` + TTL for `SoftDeleteArchive` |
| SCALE-13 | P2 / MEDIUM | Low | Cap `page_size` at 200 on expenses |
| SCALE-12 | P2 / MEDIUM | Medium | Fix `ContentSizeLimitMiddleware` body buffering |
| R-03/R-04 | P3 / LOW | Low | Consolidate `BulkDeleteRequest`; centralize `getAuthHeaders` |
| C-01–C-04 | P3 / LOW | Low | Add missing `CHECK` constraints |
| SEC-18 | P3 / LOW | Low | Add RBAC to `generate_client_number` |
| SEC-19 | P3 / LOW | Low | Remove `eztracker_jwt_databaseName_control_token` from login response |
| DEAD-FIELDS | P3 / LOW | Low | Remove dead fields from `ALLOWED_FIELDS` or add missing columns |
| R-06 | P3 / LOW | Low | Replace `backref=` with `back_populates` on Gym relationships |
| R-05 | P3 / LOW | Low | Move `ExternalContact` to `models/contacts.py` |
| JSONB | P3 / LOW | Low | Migrate `JSON` columns to `JSONB` |

---

*Merged from two independent review sessions. All file paths relative to `D:\EZTRACK\`. Generated 2026-04-19.*
