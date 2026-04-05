# EZTRACK — Architecture & Security Audit

**Date**: 2026-04-05  
**Scope**: Full codebase (`backend/` + `frontend/src/`) — simulated at **10,000 DAU**  
**Verdict**: The codebase has strong foundational security (JWT rotation, Aadhaar encryption, RLS, RBAC), but contains **critical structural weaknesses** and **latent vulnerabilities** that will cause production failures at scale.

---

## Table of Contents

1. [Schema & Architecture Weaknesses](#1-schema--architecture-weaknesses)
2. [Bottlenecks at 10K DAU](#2-bottlenecks-at-10k-dau)
3. [Redundant Relationships & Write Amplification](#3-redundant-relationships--write-amplification)
4. [Security Vulnerabilities & Mitigations](#4-security-vulnerabilities--mitigations)
5. [Files to Remove or Merge](#5-files-to-remove-or-merge)
6. [Schema Improvement Roadmap](#6-schema-improvement-roadmap)
7. [Frontend Impact Analysis](#7-frontend-impact-analysis)

---

## 1. Schema & Architecture Weaknesses

### 1.1 Monolithic Models File — `all_models.py` (974 lines)

**Problem**: Every single model lives in one file. At 16 models and 974 lines, this is already painful. Adding any new feature (attendance, personal training sessions, class scheduling) will push this past 1,500 lines.

**Impact at 10K DAU**: Every developer touching any model must parse 974 lines. Merge conflicts will be constant. Circular import risk grows as models reference each other.

**Fix**: Split into per-domain files:

```
models/
  __init__.py          # re-exports all models for backward compat
  gym.py               # Gym, GymSubscription, GymSettings
  user.py              # User, UserBranchAccess, RefreshToken
  branch.py            # Branch
  member.py            # Member
  invoice.py           # Invoice, PaymentEvent
  protein.py           # ProteinStock, ProteinLot
  expense.py           # Expense, ExternalContact
  pricing.py           # PricingConfig
  audit.py             # AuditLog, SoftDeleteArchive
  terms.py             # TermsAndConditions, WhatsAppTemplate
```

### 1.2 Member Table is Overloaded (40+ columns)

**Problem**: `Member` has 40+ columns including denormalized payment data (`LastPaymentAmount`, `LastPaymentDate`, `RenewalReceiptNumber`), status fields, Aadhaar crypto, image metadata, and computed statuses. This violates SRP.

**Impact at 10K DAU**:
- Every UPDATE on any Member field rewrites the entire row (PostgreSQL's MVCC creates a full row copy)
- TOAST overhead on wide rows degrades vacuum performance
- The `status_computed` trigger fires on every `NextDuedate` UPDATE, adding latency

**Fix — Extract these to child tables**:

| Current Column(s) | Move To | Relationship |
|---|---|---|
| `LastPaymentAmount`, `LastPaymentDate`, `RenewalReceiptNumber` | **Already in Invoice** — DELETE these columns | N/A (query via Invoice JOIN) |
| `Aadhaar`, `AadhaarHash` | `MemberIdentity` table | 1:1 |
| `imageUrl`, `hasImage` | `MemberMedia` table | 1:1 |
| `height`, `weight`, `Age` | `MemberBiometrics` table | 1:1 |
| `extraDays`, `agreeTerms`, `Remark`, `editReason`, `lastEditedBy` | `MemberMeta` table | 1:1 |

### 1.3 Invoice.items — JSON Column Without Schema Enforcement

**Problem**: `Invoice.items = Column(JSON)` stores line items as an unvalidated JSON blob. There is no DB-level constraint on structure. A malformed frontend payload can silently insert `{"foo": "bar"}` as a line item.

**Impact at 10K DAU**:
- PDF generation (`generateInvoicePDF.js`) will crash on malformed items
- Analytics aggregation queries cannot index into JSON efficiently
- No referential integrity between items and actual products

**Fix**: Create an `InvoiceLineItem` table:

```sql
CREATE TABLE "InvoiceLineItem" (
    id          VARCHAR PRIMARY KEY,
    invoiceId   VARCHAR NOT NULL REFERENCES "Invoice"(id),
    description VARCHAR NOT NULL,
    quantity    INTEGER NOT NULL CHECK (quantity > 0),
    rate        NUMERIC(12,2) NOT NULL,
    amount      NUMERIC(12,2) NOT NULL,
    productId   VARCHAR REFERENCES "ProteinStock"(id),  -- nullable
    sortOrder   INTEGER DEFAULT 0
);
```

### 1.4 PricingConfig — Polymorphic Abuse

**Problem**: `PricingConfig` uses a `configType` discriminator (`member | protein | pt`) to store three entirely different pricing structures in one table. Member pricing uses `planType + periodType`, protein uses `brandName`, PT uses `planType + periodType` again.

**Impact**: The partial unique indexes (`uq_pricing_member`, `uq_pricing_protein`, `uq_pricing_pt`) are workarounds for what should be separate tables. Queries must always include `configType` filter or they silently mix pricing types.

**Fix**: Split into `MemberPricing`, `ProteinPricing`, `PTPricing` — each with clean constraints.

### 1.5 No Composite Foreign Keys for Tenant Isolation

**Problem**: Every child table has `gymId` but relies on application-layer filtering (`WHERE gymId = ?`) for tenant isolation. The RLS `set_config('app.current_gym_id', ...)` in `get_async_db()` is a good step, but RLS policies are NOT actually defined on any table.

**Impact at 10K DAU**: A single bug in any router (missing `gymId` filter) leaks data across tenants. This is a **P0 data breach risk**.

**Fix**: Actually create RLS policies:

```sql
ALTER TABLE "Member" ENABLE ROW LEVEL SECURITY;
CREATE POLICY member_isolation ON "Member"
    USING ("gymId" = current_setting('app.current_gym_id'));
```

Apply to: `Member`, `Invoice`, `PaymentEvent`, `Expense`, `ProteinStock`, `ProteinLot`, `AuditLog`, `PricingConfig`, `ExternalContact`, `Branch`, `User`, `GymSettings`.

### 1.6 Duplicate / Redundant Indexes on Member

**Problem**: `Member` has **overlapping partial indexes** doing the same thing:

| Index | Definition |
|---|---|
| `ix_member_gym_active` | `(gymId, NextDuedate) WHERE NextDuedate IS NOT NULL` |
| `ix_member_status_active` | `(gymId, NextDuedate) WHERE NextDuedate IS NOT NULL AND isDeleted = false` |
| `ix_member_status_expired` | `(gymId, NextDuedate) WHERE NextDuedate IS NOT NULL AND isDeleted = false` |
| `idx_member_gym_active_v2` | `(gymId, NextDuedate) WHERE isDeleted = false` |

> **`ix_member_status_active` and `ix_member_status_expired` are literally identical.** Same columns, same WHERE clause. One of them is dead weight.

**Fix**: Drop `ix_member_gym_active`, `ix_member_status_expired`. Keep `idx_member_gym_active_v2` and `ix_member_status_active`.

### 1.7 `ExternalContact` Has No Soft-Delete

**Problem**: Every other entity has `isDeleted + deletedAt` columns. `ExternalContact` only has `isActive`. A hard DELETE on contacts silently destroys audit trails.

**Fix**: Add `isDeleted`, `deletedAt` columns. Change `isActive = False` operations to set `isDeleted = True`.

---

## 2. Bottlenecks at 10K DAU

### 2.1 Dashboard Stats — Full Table Scans Every 60s

**Problem**: `GET /api/dashboard/stats` runs a 4-CTE query across `Member`, `Invoice`, `Expense`, `ProteinStock` on every call. The frontend polls this every 60 seconds.

**Math at 10K DAU** (assuming 200 concurrent gyms):
- 200 gyms × 1 query/60s = **3.3 queries/sec**
- Each CTE scans the full table per gym
- At 500 members + 2,000 invoices per gym → **~1M rows scanned/minute** across all gyms

**Fix**: Cache dashboard stats per gym with a 60s TTL (you already have the cache infra in `core/cache.py`). Invalidate on member/invoice/expense mutations.

### 2.2 Member List — N+1 Signed URL Generation

**Problem**: `map_member_response()` calls `get_signed_url_or_none()` for every member. This creates an HTTP round-trip to S3/Supabase per row.

**Math at 10K DAU**: A page of 50 members = 50 S3 API calls. At 200ms each = **10 seconds of latency** just for image URLs.

**Fix**: Batch pre-sign URLs. S3 doesn't have a batch API, so generate them asynchronously with `asyncio.gather()`, or better: use a CDN with a uniform URL pattern (`/cdn/members/{id}.webp`) instead of per-request signed URLs.

### 2.3 Audit Queue — Unbounded Memory Growth

**Problem**: `audit_queue: asyncio.Queue(maxsize=10000)` is bounded at 10K entries. But the `audit_worker()` flushes 100 at a time with a 1s sleep. Under burst load (bulk imports), the queue fills and silently drops entries.

**Math**: A bulk import of 1,000 members = 1,000 audit entries. Queue capacity: 10,000. Three concurrent bulk imports = 3,000 entries. Safe for now, but any sustained burst will drop audit logs.

**Fix**: Use a persistent queue (PostgreSQL `pg_notify` with `FOR UPDATE SKIP LOCKED` job table) instead of an in-process asyncio Queue. Dropped audit entries are a compliance risk.

### 2.4 Connection Pool Exhaustion

**Problem**: `pool_size=50, max_overflow=100` means up to 150 concurrent DB connections per worker. With `--workers 4` = **600 connections**. Supabase free tier allows 60. Even paid tiers cap at 200-500.

**Fix**: Use PgBouncer in transaction mode (Supabase provides this at port 6543). Reduce `pool_size` to 10 and `max_overflow` to 20.

### 2.5 Pending Summary — Full Table Materialization

**Problem**: `GET /api/invoices/pending/summary` fetches ALL pending invoices into Python and does the math in a loop. No SQL aggregation.

```python
for inv in invoices:          # ← loads every PENDING/PARTIAL invoice
    remaining = inv.total - inv.paidAmount
    total_pending += remaining
```

**Fix**: Replace with a single SQL aggregate:
```sql
SELECT SUM(total - COALESCE("paidAmount", 0)) AS total_pending,
       COUNT(*) FILTER (WHERE "dueDate" < CURRENT_DATE) AS overdue_count
FROM "Invoice"
WHERE "gymId" = :gym_id AND status IN ('PENDING', 'PARTIAL');
```

### 2.6 `generate-client-number` — SELECT FOR UPDATE on Gym Row

**Problem**: `generate_client_number()` locks the entire Gym row with `FOR UPDATE`. Every concurrent member creation at the same gym serializes here.

**Impact at 10K DAU**: If 5 staff members create members simultaneously, they queue behind this lock. P95 latency spikes to seconds.

**Fix**: Use a PostgreSQL `SEQUENCE` per gym, or use `SELECT MAX(...) + 1` without the `FOR UPDATE` (the unique constraint protects against duplicates).

---

## 3. Redundant Relationships & Write Amplification

### 3.1 Member ↔ Invoice — Denormalized Payment Data

| Member Column | Derived From |
|---|---|
| `LastPaymentAmount` | `Invoice.total` (latest invoice) |
| `LastPaymentDate` | `Invoice.invoiceDate` (latest invoice) |
| `RenewalReceiptNumber` | Should be on Invoice, not Member |

Every member admission/renewal/re-admission writes to BOTH `Member` AND `Invoice`, doubling the write load. The code already has `# WA-02 Phase 1: Stopped writes to Member.LastPayment*` comments but **the columns still exist** and the lateral join in `get_members()` re-derives them anyway.

**Fix**: DROP the columns. The lateral join already handles it.

### 3.2 ProteinStock.Quantity — Denormalized from ProteinLot

`ProteinStock.Quantity` is documented as "synced from sum of ProteinLot.quantity (DB trigger)" but there is **no trigger in the codebase**. This means `Quantity` can drift from reality.

**Fix**: Either create the trigger or drop the column and always compute `SUM(ProteinLot.quantity)`.

### 3.3 Invoice.paidAmount vs SUM(PaymentEvent.amount)

`Invoice.paidAmount` is supposed to equal `SUM(PaymentEvent.amount)`, but they're maintained independently. The `reconcile-payments` endpoint exists specifically because they drift.

**Fix**: Make `paidAmount` a generated column: `GENERATED ALWAYS AS (SELECT SUM(amount) FROM "PaymentEvent" WHERE "invoiceId" = id)`. Or use a trigger to keep them in sync atomically.

### 3.4 UserBranchAccess.gymId — Denormalized

The `gymId` on `UserBranchAccess` is redundant. It can be derived from `User.gymId` or `Branch.gymId`. Every write to this table writes `gymId` unnecessarily.

**Impact**: Minor at current scale, but it's an inconsistency vector. If someone changes `Branch.gymId` (which shouldn't happen but there's no constraint preventing it), the denormalized `gymId` on `UserBranchAccess` becomes stale.

---

## 4. Security Vulnerabilities & Mitigations

### 4.1 Authentication Bypass Risks

| # | Vulnerability | Severity | Location | Mitigation |
|---|---|---|---|---|
| **AUTH-01** ✅ | **Signup OTP verification is COMMENTED OUT**. The entire OTP check block in `/signup` is wrapped in `# try: ... # except:`. Anyone can register without email verification. | 🔴 **CRITICAL** | `routers/auth.py:358-367` | Uncomment the OTP verification block. This was disabled for development and never re-enabled. |
| **AUTH-02** ✅ | **ProtectedRoute only checks token existence, not validity**. It checks `localStorage.getItem("token")` but never decodes or validates expiry. An expired token passes the guard and shows the dashboard before the first API call fails. | 🟡 MEDIUM | `components/ProtectedRoute.jsx:12` | Decode the JWT client-side and check `exp` claim before rendering. |
| **AUTH-03** ✅ | **Refresh token not checked for `isActive` on user deletion**. When a staff member is deleted (`isActive=false`), their existing refresh tokens remain valid until natural expiry (7 days). | 🟡 MEDIUM | `routers/auth.py:280-295` | In refresh endpoint, check `User.isActive == True` before issuing new access token. Currently only `get_caller_role()` checks this — the refresh flow bypasses it. |
| **AUTH-04** ✅ | **No password complexity enforcement**. `Gym.password` and `User.password` accept any string. A gym owner can set password "1". | 🟡 MEDIUM | `routers/auth.py`, `schemas/auth.py` | Add Pydantic validator: `min_length=8`, require 1 uppercase + 1 digit. |

### 4.2 Improper Role Enforcement

| # | Vulnerability | Severity | Location | Mitigation |
|---|---|---|---|---|
| **RBAC-01** | **`GET /api/members` has NO role gate**. Any STAFF user can list all members including `Address`, `Mobile` columns. Only CREATE/UPDATE/DELETE require MANAGER+. | 🟡 MEDIUM | `routers/members.py:148-260` | Add `_rbac=Depends(require_owner_or_manager)` or implement field-level filtering: STAFF sees Name + ID only. |
| **RBAC-02** ✅ | **`/me` endpoint hardcodes `"role": "OWNER"`**. Even if this is only meant for gym owner tokens, there is no assertion that the token actually belongs to an owner. | 🟢 LOW | `routers/auth.py:511` | Use `get_caller_role()` to dynamically return the actual role. |
| **RBAC-03** ✅ | **Branch-level access NOT enforced**. `UserBranchAccess` table exists but no router checks it. A STAFF user with access to Branch A can query members in Branch B. | 🔴 **CRITICAL** | All routers | Add a `require_branch_access(branch_id)` dependency. Check `UserBranchAccess` before serving branch-scoped data. |
| **RBAC-04** ✅ | **`bulk-update` and `bulk-delete` accept raw `dict` body**. The `data: dict` parameter bypasses Pydantic validation. A malicious payload can include `gymId`, `isDeleted`, `createdAt`. | 🟡 MEDIUM | `routers/members.py:579-611` | Create typed Pydantic schemas: `BulkDeleteRequest(ids: List[str])`, `BulkUpdateRequest(members: List[MemberUpdate])`. |
| **RBAC-05** ✅ | **`GET /api/settings` has no role gate**. Any authenticated STAFF can read full gym settings including GSTIN, invoice prefix, admission fees. | 🟡 MEDIUM | `routers/settings.py:19-34` | Gate behind `require_owner_or_manager`. STAFF should not see financial configurations. |

### 4.3 Rate Abuse

| # | Vulnerability | Severity | Location | Mitigation |
|---|---|---|---|---|
| **RATE-01** ✅ | **Dashboard stats endpoint has NO rate limit**. Polled every 60s by design, but there is no limit. A malicious actor can poll 1000/sec and trigger DB-heavy 4-CTE queries. | 🟡 MEDIUM | `routers/dashboard.py:171` | Add `@rate_limit("60/minute")`. |
| **RATE-02** ✅ | **`GET /api/invoices` allows `page_size=5000`**. The code says `max page_size=500` in the comment but the actual enforcement is `min(page_size, 5000)`. | 🟡 MEDIUM | `routers/invoices.py:95` | Change to `min(page_size, 500)` to match the intended limit. |
| **RATE-03** ✅ | **`/reset_password` does not check if gym is soft-deleted**. A deleted gym can still reset its password. | 🟢 LOW | `routers/auth.py:484` | Add `.where(Gym.isDeleted == False)` to the query. |
| **RATE-04** | **Login counter for token cleanup is a global variable**, not per-worker. In a multi-worker deployment, cleanup frequency is unpredictable. | 🟢 LOW | `routers/auth.py:88-89` | Replace with a DB-level cleanup (pg_cron or background task). |

### 4.4 Injection Attacks

| # | Vulnerability | Severity | Location | Mitigation |
|---|---|---|---|---|
| **INJ-01** ✅ | **PostgreSQL NOTIFY payload is f-string interpolated**: `f"NOTIFY gym_settings_changed, '{gym_id}'"`. If `gym_id` contains a single quote (`'`), this breaks SQL syntax. UUID format mitigates this, but it's still unsafe construction. | 🟡 MEDIUM | `core/cache.py:228` | Use parameterized query: `NOTIFY gym_settings_changed, :payload`. |
| **INJ-02** | **AuditLog partition names use f-strings**: `f'CREATE TABLE IF NOT EXISTS "{partition_name}"'`. Partition names derive from dates (safe), but the pattern is dangerous. | 🟢 LOW | `core/audit_utils.py:227-230` | Use `sql.Identifier()` from psycopg2 for safe quoting, or validate date format strictly. |
| **INJ-03** ✅ | **`search` parameter in `get_members()` uses ILIKE with `%{search}%`**. No sanitization of `%` or `_` wildcards. A search for `%` matches everything. | 🟢 LOW | `routers/members.py:195-201` | Escape `%` and `_` in search input: `search_term = search.replace('%', '\\%').replace('_', '\\_')`. |

### 4.5 Data Exposure Risks

| # | Vulnerability | Severity | Location | Mitigation |
|---|---|---|---|---|
| **DATA-01** | **Refresh token is returned in JSON response body**. Both login endpoints return `refresh_token` in the HTTP response body. If any logging middleware or browser extension captures the response, the refresh token is leaked. | 🟡 MEDIUM | `routers/auth.py:152-157` | Move refresh token to a `Set-Cookie` with `HttpOnly`, `Secure`, `SameSite=Strict` flags. |
| **DATA-02** ✅ | **`map_member_response()` leaks internal fields**. The `member.__dict__.copy()` call includes SQLAlchemy internal attributes, `gymId`, `branchId`, and other fields that should not be in a client response. | 🟡 MEDIUM | `routers/members.py:67` | Use an explicit allowlist of response fields instead of copying `__dict__`. |
| **DATA-03** | **`whatsapp-link` endpoint exposes full phone numbers**. The raw phone number is returned in the response body (`"phone": "91XXXXXXXXXX"`). | 🟢 LOW | `routers/invoices.py:687-709` | Only return the WhatsApp link, not the raw phone number. |
| **DATA-04** ✅ | **JWT payload contains `username` in plain text**. The JWT is base64-encoded (not encrypted). Anyone can decode it and read the gym owner's username. | 🟢 LOW | `routers/auth.py:142`, `core/security.py:47` | Use `sub` claim with gym ID only. Remove `username` from JWT payload. |
| **DATA-05** ✅ | **Token stored in `localStorage`**. XSS attacks can steal the JWT. | 🟡 MEDIUM | `frontend/src/lib/api.js:7` | Move JWT to `HttpOnly` cookie. Use CSRF tokens for state-changing requests. |
| **DATA-06** ✅ | **`X-Database-Name` header sends `gymId` in plaintext**. This leaks the internal gym UUID on every request. | 🟢 LOW | `frontend/src/lib/api.js:8-9` | Remove this header. The `gymId` is already in the JWT. The backend extracts it from `payload.get("gymId")`. |

### 4.6 Client-Side Trust Issues

| # | Vulnerability | Severity | Location | Mitigation |
|---|---|---|---|---|
| **CLIENT-01** ✅ | **Invoice `total` is computed client-side**. The frontend sends `total`, `subTotal`, `tax`, `discount` in the request body. The backend trusts these values. A tampered request can set `total: 0` on a ₹50,000 invoice. | 🔴 **CRITICAL** | `routers/invoices.py:128-171`, `services/invoice_service.py` | Backend MUST recompute: `total = SUM(item.rate * item.quantity) + tax - discount`. Never trust client-side totals. |
| **CLIENT-02** | **Member `NextDuedate` is sent from frontend**. The frontend computes the expiry date based on plan period and sends it. A tampered request can set `NextDuedate: 2099-12-31`. | 🟡 MEDIUM | `services/member_service.py` | Backend should compute `NextDuedate = DateOfJoining + plan_period_delta`. Validate that it's within a reasonable range. |
| **CLIENT-03** | **`FetchInterceptor.jsx` modifies global `window.fetch`**. This monkey-patches the global fetch for ALL requests, including third-party libraries. If a library uses fetch for non-API calls, the interceptor will redirect them to the backend. | 🟡 MEDIUM | `components/FetchInterceptor.jsx:21` | Scope the interceptor to only `/api/` prefixed paths (already partially done, but lacks URL validation). |

---

## 5. Files to Remove or Merge

### 5.1 Files to REMOVE

| File | Reason | Action |
|---|---|---|
| `backend/Dockerfile` | You stated "don't use Docker". If not deploying with Docker, this file is dead config that will confuse new developers. | DELETE or move to `how-to/` |
| `backend/vercel.json` | Contains Vercel-specific config. If deploying on Render (per `render.yaml`), this creates conflicting deployment configs. | Keep ONE deployment target. DELETE the one you don't use. |
| `backend/render.yaml` | Same as above — pick Render OR Vercel. | Keep ONE. |
| `backend/.dockerignore` | Useless without `Dockerfile`. | DELETE with Dockerfile |
| `backend/tests/test_migration.py` | Single 4KB test file that tests nothing actionable for the current schema. | Review or DELETE |
| `backend/scripts/archive_soft_deletes.py` | Standalone script with no connection to any cron or scheduler. Dead code. | Integrate into a background job or DELETE |
| `FUTURE_MIGRATION_PLAN.md` | If outdated, it causes confusion. If current, merge into README. | Review and either update or DELETE |
| `DEPLOYMENT_GUIDE.md` + `PRODUCTION_GUIDE.md` | Two separate docs for the same purpose = conflicting information. | MERGE into single `DEPLOYMENT.md` |

### 5.2 Files to MERGE

| Current Files | Merge Into | Reason |
|---|---|---|
| `core/alert_utils.py` (4.3KB) | `core/dashboard_utils.py` | Only used by `routers/dashboard.py`. Too small to justify standalone. |
| `core/date_utils.py` (1.5KB) + `core/phone_utils.py` (1KB) + `frontend/src/lib/utils.js` (137 bytes) | `core/format_utils.py` | Three tiny utility files that do formatting. Consolidate. |
| `core/email_utils.py` (1.2KB) | `core/notification_utils.py` | When WhatsApp integration is added, email becomes one of N notification channels. |
| `core/job_utils.py` (4.4KB) | `core/background.py` | Jobs + audit worker are both async background concerns. Group them. |
| `schemas/contact.py` (1.1KB) + `schemas/terms.py` (665B) + `schemas/whatsapp.py` (627B) | `schemas/misc.py` | Three <1KB schema files. Consolidate into a single file until they grow. |
| `webapp/webappFooter.jsx` (188 bytes) | `webapp/webappSidebar.jsx` or inline in layout | A 188-byte file that probably returns `<footer />`. Not worth its own module. |

---

## 6. Schema Improvement Roadmap

### Priority 0 — Must Fix Before 10K DAU

| # | Task | Impact |
|---|---|---|
| **P0-1** ✅ | Implement actual RLS policies (not just `set_config`) | Prevents cross-tenant data leaks |
| **P0-2** ✅ | Server-side invoice total computation (`CLIENT-01`) | Prevents financial fraud |
| **P0-3** ✅ | Fix `page_size=5000` → `500` in invoices (`RATE-02`) | Prevents OOM on list endpoints |
| **P0-4** ✅ | Add branch-level access checks (`RBAC-03`) | Multi-branch security |

### Priority 1 — Within 2 Sprints

| # | Task | Impact |
|---|---|---|
| **P1-1** ✅ | Split `all_models.py` into per-domain files | Developer velocity |
| **P1-2** ✅ | Remove duplicate indexes (`ix_member_status_expired`) | Reduces index maintenance overhead |
| **P1-3** ✅ | Cache dashboard stats (60s TTL via existing `LRUTTLCache`) | Reduces DB load by 95% |
| **P1-4** ✅ | Move refresh token to `HttpOnly` cookie | Prevents XSS token theft |
| **P1-5** ✅ | Create typed Pydantic schemas for bulk endpoints (`RBAC-04`) | Prevents mass assignment |
| **P1-6** ✅ | Parameterize NOTIFY payload (`INJ-01`) | Prevents SQL injection in cache invalidation |

### Priority 2 — Next Quarter

| # | Task | Impact |
|---|---|---|
| **P2-1** ✅ | Extract `InvoiceLineItem` table from `Invoice.items` JSON | Queryable line items, referential integrity |
| **P2-2** ✅ | Split `PricingConfig` into per-type tables | Clean constraints, simpler queries |
| **P2-3** ✅ | Batch S3 signed URL generation | Eliminates N+1 latency on member list |
| **P2-4** ✅ | Reduce connection pool to 10+20, use PgBouncer | Prevents connection exhaustion |
| **P2-5** ✅ | Create `ProteinStock.Quantity` sync trigger | Prevents inventory drift |
| **P2-6** ✅ | Add persistent audit queue (replace in-process asyncio.Queue) | Prevents audit log loss under load |

---

## 7. Frontend Impact Analysis

> Most changes are **backend-only** and invisible to the frontend. This section clarifies which items require coordinated frontend work.

### 7.1 No Frontend Impact (Backend-Only — Safe to Deploy Independently)

| Change | Why it's safe |
|---|---|
| Remove duplicate indexes (P1-2) | Indexes are invisible to application code |
| Implement RLS policies (P0-1) | Enforced at DB level, transparent to API |
| Cache dashboard stats (P1-3) | Same API response, just faster |
| Reduce connection pool (P2-4) | Infrastructure tuning, no API change |
| Parameterize NOTIFY payload (P1-6) | Internal cache mechanism |
| Create `ProteinStock.Quantity` trigger (P2-5) | DB trigger, same API behavior |
| Split `all_models.py` (P1-1) | Code reorganization, zero API impact |
| Add persistent audit queue (P2-6) | Internal logging, no API change |
| Fix `page_size` cap 5000→500 (P0-3) | Frontend already sends `page_size=30`, no impact unless manually bypassed |
| Typed Pydantic schemas for bulk endpoints (P1-5) | If frontend already sends correct fields, no change needed |
| Add branch-level access checks (P0-4) | Stricter enforcement only; may return 403 for unauthorized branch access (correct behavior) |
| Batch S3 signed URLs (P2-3) | Same `imageUrl` in response, just computed faster |

### 7.2 Frontend Changes Required

| Change | What Breaks | Frontend Fix Needed |
|---|---|---|
| **Server-side invoice total (P0-2)** | Backend will ignore `total`, `subTotal` from request body and recompute them | **Minimal** — frontend can keep sending them (backend ignores). Optionally remove client-side total computation to avoid confusion. |
| **Move refresh token to HttpOnly cookie (P1-4)** | Frontend currently reads `refresh_token` from JSON response and stores in `localStorage` | Remove `localStorage` refresh token logic in `api.js`. Add `credentials: 'include'` to all fetch calls. Browser handles cookies automatically. |
| **Move JWT to HttpOnly cookie (DATA-05)** | `api.js` reads token from `localStorage` and sets `Authorization` header manually | Remove manual `Authorization` header from `getAuthHeaders()`. Add `credentials: 'include'` to fetch. Add CSRF token handling for POST/PUT/DELETE. |
| **Remove `X-Database-Name` header (DATA-06)** | `api.js` line 8-9 sends this header on every request | Delete those 2 lines from `getAuthHeaders()`. Backend already gets `gymId` from JWT payload. |
| **Extract `InvoiceLineItem` table (P2-1)** | Invoice response shape changes — `items` moves from inline JSON to a nested array from a related table | Update frontend invoice rendering to handle new response format (shape stays similar, minimal effort). |
| **Split `PricingConfig` (P2-2)** | API endpoint paths and response shapes for pricing may change | Frontend pricing pages (`AdminSettings.jsx`) need updated API calls and response handling. |

### 7.3 Summary by Priority

| Priority | Total Items | Backend-Only | Frontend Change Required |
|---|---|---|---|
| **P0** (Before scaling) | 4 | 3 | 1 (invoice total — minimal) |
| **P1** (2 sprints) | 6 | 4 | 2 (cookie auth migration) |
| **P2** (Next quarter) | 6 | 4 | 2 (invoice line items, pricing split) |
| **Total** | **16** | **11 (69%)** | **5 (31%)** |

> **Key takeaway**: All P0 items and most P1 items can be deployed without any frontend changes. The biggest frontend effort is the **cookie-based auth migration** (P1-4 + DATA-05), which requires updating `api.js` and `ProtectedRoute.jsx`. Plan this as a coordinated backend + frontend release.

---

## Summary Table

| Category | Critical | Medium | Low | Total |
|---|---|---|---|---|
| Schema Weaknesses | 2 | 4 | 1 | 7 |
| Bottlenecks | 2 | 3 | 1 | 6 |
| Write Amplification | 1 | 2 | 1 | 4 |
| Auth Bypass | 1 | 3 | 0 | 4 |
| RBAC Enforcement | 1 | 3 | 1 | 5 |
| Rate Abuse | 0 | 2 | 2 | 4 |
| Injection | 0 | 1 | 2 | 3 |
| Data Exposure | 0 | 3 | 3 | 6 |
| Client-Side Trust | 1 | 2 | 0 | 3 |
| **Total** | **8** | **23** | **11** | **42** |

> **Bottom line**: The codebase has been built with genuine security awareness (JWT rotation, Aadhaar encryption, signed URLs, rate limiting, timing-safe login). But it has accumulated architectural debt that will become production incidents at 10K DAU. The 8 critical items must be addressed before scaling.
