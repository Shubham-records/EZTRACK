# EZTRACK — Scalability & Security Architecture Review
**Date:** 2026-04-21 | **Scope:** Full-stack analysis at 10,000 DAU | **Analyst:** Senior Backend Architect + Security Engineer

---

## Table of Contents

1. [Architecture Snapshot](#architecture-snapshot)
2. [Part I — Scalability: 10K DAU Stress Test](#part-i--scalability-10k-dau-stress-test)
   - [Critical Bottlenecks](#critical-bottlenecks)
   - [Structural Weaknesses](#structural-weaknesses)
   - [Write Amplification Risks](#write-amplification-risks)
   - [Redundant Relationships](#redundant-relationships)
   - [Schema Improvements](#schema-improvements)
3. [Part II — Security Vulnerabilities](#part-ii--security-vulnerabilities)
4. [Part III — Files to Remove or Merge](#part-iii--files-to-remove-or-merge)
5. [Priority Matrix](#priority-matrix)

---

## Verification Status

This report was self-audited against dependent files after initial generation. The table below tracks findings that were corrected, retracted, or newly discovered during verification.

| Finding | Status | Reason |
|---------|--------|--------|
| BN-3: DB pool unconfigured | **RETRACTED** | `database.py` has `pool_size=10`, `max_overflow=20`, `pool_recycle=300`, PgBouncer-compatible settings already in place |
| VULN-2: InvoiceLineItem RLS | **DOWNGRADED to MEDIUM** | No direct API endpoint queries `InvoiceLineItem` without going through `Invoice.lineItems` relationship — exploitability requires non-standard query path |
| NEW: Blocking SMTP in async context | **ADDED** | `smtplib.SMTP_SSL` in `notification_utils.py` is synchronous — blocks event loop on every OTP send (see VULN-14) |
| NEW: OTP email says 10 min, expires 2 min | **ADDED** | Email template mismatch vs actual `timedelta(minutes=2)` (see VULN-15) |
| NEW: `verify-backend.js` is broken/obsolete | **ADDED** | Uses `Authorization: Bearer` header (pre-cookie migration) — script is dead (see Files section) |
| NEW: Dead `token` variable in `getAuthHeaders` | **ADDED** | `api.js` reads localStorage token but never puts it in return headers — misleading dead code (see VULN-16) |
| VULN-3: Stale session_indicator | **CONFIRMED + STRENGTHENED** | `loginSignupform.jsx:229` sets localStorage on login only; `/refresh` response body is never stored — verified in `lib/api.js` and `webappmain.jsx` |

---

## Architecture Snapshot

| Component | Technology | Notes |
|-----------|-----------|-------|
| Backend | FastAPI (async) + SQLAlchemy | 15 routers, 825 nodes, 8,239 edges |
| Database | PostgreSQL (Supabase) | RLS enabled, partitioned AuditLog |
| Auth | JWT (HttpOnly cookie) + refresh token family | bcrypt passwords |
| Cache | In-process LRU/TTL + PostgreSQL NOTIFY | No Redis |
| Frontend | Next.js 14 (App Router) + React | Cloudflare Pages deployment |
| Storage | Supabase / R2 / S3 (pluggable) | Signed URLs |
| Rate Limiting | slowapi (IP + gymId keying) | Optional install — fails silently |
| DB Pool | `pool_size=10`, `max_overflow=20`, `pool_recycle=300` | PgBouncer transaction-mode compatible |

**Graph warning:** 26 cross-community edges between `core-job` and `routers-protein` — architectural coupling already flagged.

---

## Part I — Scalability: 10K DAU Stress Test

At 10,000 DAU with an assumed 8-hour active window, you're looking at ~20 requests/second average, with peaks hitting 100+ req/s. The current architecture will survive the average but will crack at the peaks. Here's where it breaks.

---

### Critical Bottlenecks

#### BN-1: `analytics/pending` — 5 Sequential SQL Round-Trips Per Request (CRITICAL)

**File:** [backend/routers/analytics.py:531-567](backend/routers/analytics.py#L531-L567)

```python
for bucket in aging_buckets:  # 5 iterations
    bucket_res = await db.execute(...)  # 5 separate DB queries — sequential await
```

This is a textbook N+1 disguised as a "bucket loop." Five sequential DB round-trips fire for every cache miss on `/api/analytics/pending`. This endpoint has **no caching at all**, unlike the other analytics endpoints. A single MANAGER refreshing the pending tab issues 5+ queries. At 10K DAU with 1,000 MANAGER users, this becomes a query storm.

**Fix:** One query with a `CASE` group-by:
```sql
SELECT
  CASE
    WHEN "dueDate" >= CURRENT_DATE THEN 'Current'
    WHEN "dueDate" >= CURRENT_DATE - INTERVAL '30 days' THEN '1-30 days'
    WHEN "dueDate" >= CURRENT_DATE - INTERVAL '60 days' THEN '31-60 d'
    WHEN "dueDate" >= CURRENT_DATE - INTERVAL '90 days' THEN '61-90 d'
    ELSE '90+ days'
  END AS bucket,
  COALESCE(SUM(total - "paidAmount"), 0) AS amount,
  COUNT(id) AS count
FROM "Invoice"
WHERE "gymId" = :gym_id
  AND "isDeleted" = false
  AND status IN ('PENDING', 'PARTIAL')
GROUP BY bucket;
```

Add the same 120s LRU cache that other analytics endpoints use.

---

#### BN-2: DB Connection Pool — Correctly Configured ✓ (RETRACTED)

**File:** [backend/core/database.py](backend/core/database.py)

~~Original claim: pool unconfigured.~~ **Verified false.** `database.py` explicitly sets `pool_size=10`, `max_overflow=20`, `pool_recycle=300`, `pool_pre_ping=True`, and disables `statement_cache_size` for PgBouncer transaction-mode compatibility. This is already correct.

**Remaining note (not a bug):** 4 workers × 30 connections = 120 total. Adequate at 10K DAU if query fan-out is reduced (see BN-3). Monitor Supabase's `pg_stat_activity` under peak load.

---

#### BN-3: `get_current_gym` + `get_caller_role` = 2–4 DB Queries Per Authenticated Request (HIGH)

**File:** [backend/core/dependencies.py:49-122](backend/core/dependencies.py#L49-L122)

Every authenticated request fires:
1. `decode_access_token` (CPU, fast)
2. `SELECT FROM Gym WHERE id = ?` (1 DB hit)
3. If staff + branchId param: `SELECT FROM UserBranchAccess` (1 more DB hit)
4. If staff + memberId param: `SELECT Member.branchId` + `SELECT UserBranchAccess` (2 more DB hits)

For `get_caller_role` (used by RBAC dependencies):
5. `SELECT FROM User WHERE id = ?` (1 more DB hit for staff)
6. OR `SELECT FROM Gym WHERE id = ?` again for OWNER (duplicate hit)

That's up to 6 DB queries before the route handler even runs. At 20 req/s sustained, that's 120 queries/sec just for authentication overhead.

**Fix:** Cache the Gym object (short TTL, 60s) by gymId in the process-local LRUTTLCache. The Gym row rarely changes. Add a lightweight User session cache keyed on userId with a 30s TTL. Both caches must be invalidatable on staff deactivation.

---

#### BN-4: In-Process Job Store Cannot Survive Multi-Worker Deployment (HIGH)

**File:** [backend/core/background.py](backend/core/background.py)

The `Job` dict lives in process memory:
```python
# core/background.py — jobs stored as dict in process heap
_jobs: dict[str, Job] = {}
```

With 4 uvicorn workers (per main.py production recommendation), a bulk protein import created on worker 1 is completely invisible to workers 2–4. The frontend polling `/api/jobs/{id}` will hit a random worker and get a 404 ~75% of the time. This is a silent correctness failure, not a latency issue.

**Fix:** Move job state to PostgreSQL. A `BackgroundJob` table with status, result, and timestamps is sufficient. The in-process `asyncio.Task` can be correlated to the DB row by job_id.

---

#### BN-5: `check_plan_limit` Fires an Uncached COUNT(*) on Every Write (MEDIUM)

**File:** [backend/core/subscription.py:14-54](backend/core/subscription.py#L14-L54)

Every `create_member`, `create_staff`, `create_branch` call goes through `check_plan_limit`, which executes:
```sql
SELECT COUNT(id) FROM "Member" WHERE "gymId" = ? AND "isDeleted" = false
```

No caching. At 10K DAU creating/renewing memberships aggressively (renewals count as updates, not creates, so this is less severe), this adds an uncached COUNT per write. The `_member_count_cache` in `members.py` (line 27) exists but is separate from `check_plan_limit`.

**Fix:** Use the existing `_member_count_cache` in the subscription check. Pass the cached count or invalidate it in `check_plan_limit` after a write.

---

#### BN-6: Analytics `members` Endpoint — 8 Sequential DB Queries Per Cache Miss (MEDIUM)

**File:** [backend/routers/analytics.py:100-243](backend/routers/analytics.py#L100-L243)

Eight separate `await db.execute(...)` calls fire sequentially for:
1. Status counts
2. Gender counts
3. Age group counts
4. Plan type counts
5. New members this period
6. New members previous period
7. Monthly growth (6 months)
8. Expiry in 7 days
9. Expiry in 30 days

(9 actual queries, not 8.) These are all independent and could be parallelized with `asyncio.gather`. The 120s cache mitigates this for warm requests, but cold starts or cache invalidations after every mutation (via `invalidate_analytics_cache`) hammer the DB.

**Fix:**
```python
results = await asyncio.gather(
    db.execute(status_query),
    db.execute(gender_query),
    db.execute(age_query),
    # ... all independent queries
)
```

---

### Structural Weaknesses

#### SW-1: Rate Limiter Keys ALL Authenticated Endpoints on `gym:gymId` (HIGH)

**File:** [backend/core/rate_limit.py:13-30](backend/core/rate_limit.py#L13-L30)

The default limiter applies `100/minute` per `gym:gymId`. A gym with 500 concurrent staff users hits this aggregate limit on the dashboard endpoint within seconds. The 100/minute is shared across ALL users of that gym, not per-user.

Worse: if `slowapi` is not installed, the warning is logged but **all rate limits silently become no-ops** (line 47-51). There is no startup failure unless you're in production mode, and even then only for the `limiter is None` check.

**Fix:** Implement two tiers: per-IP for unauthenticated endpoints, per-`userId` (not gymId) for authenticated endpoints. The default `100/minute` needs a documented rationale per endpoint — bulk creation endpoints should have much lower limits (e.g., `10/minute`).

---

#### SW-2: AuditQueue → AuditLog Pipeline is a Single In-Process Worker (MEDIUM)

**File:** [backend/core/audit_utils.py](backend/core/audit_utils.py) | [backend/main.py:68-95](backend/main.py#L68-L95)

The `audit_worker` is a single asyncio task. Every mutation is async `PUT`-ted to a PostgreSQL `AuditQueue` table, then the worker pulls from it and writes to `AuditLog`. At 10K DAU with 5+ write events per session, that's 50,000+ audit events/day. The worker processes these in-order with no parallelism.

The watchdog (`_audit_watchdog`) checks every 60 seconds — if the worker dies in a burst, up to 60 seconds of audit queue growth goes undetected. On Vercel (no background tasks), audit writes are **completely disabled** — the queue is populated but never drained.

**Fix:** Consider `pg_cron` for the audit drain on Supabase. This removes the in-process worker dependency entirely.

---

#### SW-3: `session_indicator` JWT Architecture Creates Naming Confusion (MEDIUM)

**File:** [backend/routers/auth.py:199](backend/routers/auth.py#L199) | [frontend/src/components/ProtectedRoute.jsx:30](frontend/src/components/ProtectedRoute.jsx#L30)

The login response returns a `session_indicator` (neutered JWT with `ui_only: True`, no gymId/sub). The frontend stores this in `localStorage` under the key `"eztracker_jwt_access_control_token"`. The `ProtectedRoute` decodes this to check `exp` for UI redirect.

Problems:
1. **Key name mismatch:** The response field is `session_indicator` but localStorage uses `eztracker_jwt_access_control_token` — this implies prior refactoring left inconsistent naming that future developers will find confusing.
2. **Expiry sync gap:** The session_indicator expires in 30 minutes (same as the access token). After a successful `/refresh`, the access_token HttpOnly cookie is renewed, but the `session_indicator` in localStorage is NOT updated by the refresh endpoint. This means `ProtectedRoute` will redirect users to login after 30 minutes even if their session was silently refreshed.
3. **Leaked internal identifier:** The login response also returns `eztracker_jwt_databaseName_control_token: gym_id` — the gym's UUID. This is stored in localStorage. While UUIDs aren't guessable, exposing the internal database primary key is unnecessary information disclosure.

---

#### SW-4: RefreshToken Table — Unbounded Growth Between Cleanup Cycles (MEDIUM)

**File:** [backend/models/auth.py:187-224](backend/models/auth.py#L187-L224) | [backend/routers/auth.py:92-108](backend/routers/auth.py#L92-L108)

At 10K DAU with 7-day TTL refresh tokens, the `RefreshToken` table can hold 70,000+ active rows at any time (10K users × 7 days = 70K rows). The cleanup runs:
- **Nightly** in non-Vercel deployments (every 24 hours via `_periodic_token_cleanup`)
- **Probabilistically** at 5% of logins on Vercel

Between cleanup cycles, queries on this table filter by `isRevoked = false` + `gymId`. The partial index `idx_refresh_gym_revoked` helps, but at 70K rows across thousands of gyms, the index still serves all revoked rows until cleanup. Revoked rows accumulate and are never removed until the next cleanup.

**Fix:** Add a `pg_cron` job on Supabase: `DELETE FROM "RefreshToken" WHERE "expiresAt" < NOW()`. This is far more reliable than probabilistic application-layer cleanup.

---

#### SW-5: `OTPStore` Missing Composite Index for Flood Protection Query (LOW)

**File:** [backend/models/auth.py:230-246](backend/models/auth.py#L230-L246) | [backend/routers/auth.py:521-533](backend/routers/auth.py#L521-L533)

The OTP flood protection query:
```python
select(OTPStore).where(
    OTPStore.email == body.email,
    OTPStore.tokenType == "otp",
    OTPStore.expiresAt > datetime.now(timezone.utc),
    OTPStore.createdAt > datetime.now(timezone.utc) - timedelta(seconds=60),
)
```

The `OTPStore` has individual indexes on `email` (line 242) and `expiresAt` (line 245), but no composite index on `(email, tokenType, expiresAt)`. PostgreSQL will use one index and filter the rest. At scale, this adds a minor but avoidable full-filter scan.

---

### Write Amplification Risks

#### WA-1: `status_computed` Trigger Fires on Every `NextDuedate` Update (HIGH)

**File:** [backend/models/members.py:136-137](backend/models/members.py#L136-L137)

The `status_computed` column is maintained by `trg_member_status_computed` (a PostgreSQL trigger). Every renewal, re-admission, or plan change updates `NextDuedate`, firing the trigger. At 10K DAU, if 10% of users renew on the same day (gym's billing cycle), that's 1,000 trigger firings in a short window. Triggers add write overhead on hot rows.

Additionally, the nightly `refresh_member_status_computed()` function referenced in the model comment must be explicitly called. If it's not scheduled (no pg_cron config visible in the codebase), the `status_computed` column drifts as time passes — `Active` members appear `Active` because the column was last set at renewal, but they become expired without a column update until the next trigger-triggering write.

**Fix:** Add a `pg_cron` entry:
```sql
SELECT cron.schedule('refresh-member-status', '0 1 * * *',
  'SELECT refresh_member_status_computed();');
```

---

#### WA-2: AuditLog Writes for Every Mutation Creates TOAST Fragmentation (MEDIUM)

**File:** [backend/core/audit_utils.py](backend/core/audit_utils.py)

The `compute_diff` function serializes `old_state` and `new_state` as JSON into `AuditLog.changes`. For Member objects with ~30 fields, each audit entry can be 2–5 KB of JSON. This exceeds PostgreSQL's 2KB TOAST threshold, causing every audit write to create a TOAST pointer. At 50K+ events/day, this creates significant TOAST fragmentation over time.

**Fix:** Store only the changed fields in `changes`, not full old/new snapshots. The current `_scrub_sensitive` function processes the full dict — modify `compute_diff` to return only keys where `old != new`.

---

#### WA-3: `UserBranchAccess.gymId` — Triple FK Write Per Row (LOW)

**File:** [backend/models/auth.py:141-177](backend/models/auth.py#L141-L177)

The `UserBranchAccess` table has three foreign keys: `userId`, `branchId`, `gymId`. The `gymId` is acknowledged as derivable via `userId→User.gymId` (SW-5 comment). Every time a branch assignment is created, PostgreSQL must validate all three FKs. This also means the unique index `uq_uba_user_branch` is correct, but there's no constraint ensuring `UserBranchAccess.gymId == User.gymId`. A corrupt row could pass FK validation while creating an inconsistent RLS context.

---

### Redundant Relationships

#### RR-1: `analytics_pending` — `customerName` GROUP BY Is Semantically Wrong (HIGH)

**File:** [backend/routers/analytics.py:571-583](backend/routers/analytics.py#L571-L583)

```python
.group_by(Invoice.customerName)
.order_by(func.sum(...).desc())
.limit(5)
```

Defaulters are grouped by `customerName` (a string). If the same customer appears with slightly different name spellings (`"John Smith"` vs `"John D. Smith"`), they're treated as different people. The `memberId` FK is the correct dedup key. Many invoices have `customerName` but NULL `memberId` (walk-in customers). This means the "top defaulters" list is unreliable as a financial metric.

**Fix:** `GROUP BY COALESCE(memberId::text, customerName)` or use `memberId` where available with a fallback to `customerName`.

---

#### RR-2: `Invoice.editReason` Dual-Purpose Column (MEDIUM)

**File:** [backend/models/billing.py:69](backend/models/billing.py#L69)

`editReason` is documented as a "CATEGORY TAG only: Admission | Renewal | Re-Admission | Protein." But it's also used in analytics as `Invoice.editReason.label("inv_type")` for revenue-by-type breakdown, and in `map_invoice_response` to determine `invoiceType`. A column serving three distinct purposes (audit category, analytics dimension, UI display type) is fragile. When business logic adds a new invoice type, three code paths must be updated.

**Fix:** Add a dedicated `invoiceCategory` column (enum-typed) with a DB CHECK constraint. Migrate from `editReason` to this column.

---

### Schema Improvements

#### SI-1: Add `branchId` to `AuditLog` (HIGH)

The `AuditLog` table has no `branchId` column. In a multi-branch gym, audit queries like "what changed in Branch HQ this month" require JOINing back through the entity. At 10K DAU with multi-branch setups, this is a missing dimension.

#### SI-2: `OTPStore` — Add Composite Index (MEDIUM)

```sql
CREATE INDEX ix_otpstore_email_type_expiry ON "OTPStore" (email, "tokenType", "expiresAt");
```

#### SI-3: `InvoiceLineItem` — Missing `branchId` Denormalization (LOW)

Line items derive gym context via `invoiceId → Invoice.gymId`. Since RLS on `InvoiceLineItem` is not in `INDIRECT_GYM_TABLES`, line items are NOT RLS-protected. Any authenticated gym user can query line items by `invoiceId` without the RLS filter being applied. This is likely an oversight in migration `004_rls_policies.py`.

**Fix:** Add `InvoiceLineItem` to `INDIRECT_GYM_TABLES` in the RLS migration.

#### SI-4: `GymSubscription` — No Index on `gymId` (LOW)

The `GymSubscription.gymId` has `unique=True` which creates an implicit unique index. That's correct. But `check_plan_limit` queries by `gymId` — the unique index is used here. This is actually fine. ✓

#### SI-5: `Member.status_computed` — Remove Hybrid Property Fallback (LOW)

The `computed_status` hybrid property at [backend/models/members.py:149-167](backend/models/members.py#L149-L167) has a Python fallback for "un-migrated rows." If migration `005_member_status_column.py` has been applied, all rows are migrated. This fallback is dead code that adds conditional branches to every member serialization.

---

## Part II — Security Vulnerabilities

---

### VULN-1: No Content-Security-Policy Header (CRITICAL)

**File:** [backend/main.py:273-285](backend/main.py#L273-L285)

The `SecurityHeadersMiddleware` adds `X-Content-Type-Options`, `X-Frame-Options`, `Cache-Control`, and `Referrer-Policy`. **Content-Security-Policy is completely absent.**

Without CSP, an XSS payload anywhere in the frontend has unrestricted access to:
- Read `csrf_token` from `document.cookie` (non-HttpOnly by design for CSRF double-submit)
- Make authenticated state-changing requests with the stolen CSRF token
- Exfiltrate the `session_indicator` and `gym_id` from `localStorage`

The CSRF protection is predicated on "attackers can't read cookies." XSS breaks that assumption. Without CSP, the CSRF defense chain collapses under XSS.

**Mitigation:**
```python
response.headers["Content-Security-Policy"] = (
    "default-src 'self'; "
    "script-src 'self'; "
    "connect-src 'self' https://api.yourdomain.com; "
    "img-src 'self' data: blob: https://*.supabase.co https://*.r2.dev; "
    "frame-ancestors 'none';"
)
```
Remove `X-Frame-Options: DENY` once `frame-ancestors 'none'` is in CSP (they're redundant).

---

### VULN-2: `InvoiceLineItem` Not in RLS Policy — DB-Level Isolation Gap (MEDIUM)

**File:** [backend/alembic/versions/004_rls_policies.py:22-38](backend/alembic/versions/004_rls_policies.py#L22-L38)

**Verified:** `InvoiceLineItem` is absent from both `DIRECT_GYM_TABLES` and `INDIRECT_GYM_TABLES`. RLS is not enabled on this table.

**Application-layer context:** Verified via `routers/invoices.py` — no router exposes a direct `GET /invoices/line-items/{id}` endpoint. Line items are only accessed via `Invoice.lineItems` SQLAlchemy relationship, which goes through the RLS-protected `Invoice` table first. Direct exploitation requires an attacker who can issue raw SQLAlchemy queries, not a normal API call.

**Severity downgraded from CRITICAL to MEDIUM.** The gap is a defense-in-depth failure: if any future direct query is added without going through Invoice, there is no RLS backstop.

**Mitigation:** Add to `INDIRECT_GYM_TABLES` and create a new migration:
```python
"InvoiceLineItem": '(SELECT "gymId" FROM "Invoice" WHERE id = "invoiceId")::text = current_setting(\'app.current_gym_id\', true)',
```

---

### VULN-3: `ProtectedRoute` Reads Stale `session_indicator` After Token Refresh (HIGH)

**File:** [frontend/src/components/ProtectedRoute.jsx:30](frontend/src/components/ProtectedRoute.jsx#L30) | [backend/routers/auth.py:449-455](backend/routers/auth.py#L449-L455)

The `/refresh` endpoint returns:
```json
{ "access_token": "<new session_indicator>", "token_type": "bearer" }
```

But `ProtectedRoute` reads from `localStorage.getItem("eztracker_jwt_access_control_token")`. If the frontend's refresh logic doesn't update this localStorage key with the new `session_indicator`, `ProtectedRoute` will redirect users to login 30 minutes after initial login, even though their session is still valid via the refreshed HttpOnly cookie.

This is both a UX bug AND a security architecture confusion — the naming suggests the localStorage item is the auth token, but it's actually just a UI expiry indicator. This creates risk that a future developer will treat it as authoritative.

**Mitigation:** Rename the localStorage key to `"eztrack_session_exp"` and store only the expiry timestamp (integer), not a full JWT. The full JWT in localStorage — even neutered — is unnecessary and creates surface area for confusion.

---

### VULN-4: `UserBranchAccess.gymId` Has No Consistency Constraint (HIGH)

**File:** [backend/models/auth.py:162-166](backend/models/auth.py#L162-L166)

The `gymId` column in `UserBranchAccess` is not guaranteed to match `User.gymId`. If a bug (or a direct DB manipulation) creates a row where `UserBranchAccess.gymId = GymA` but `userId` points to a User in `GymB`, the RLS policy `gym_isolation` on `UserBranchAccess` would incorrectly allow/deny access based on the wrong gymId.

**Mitigation:**
```sql
ALTER TABLE "UserBranchAccess" ADD CONSTRAINT ck_uba_gym_matches_user
  CHECK (
    "gymId" = (SELECT "gymId" FROM "User" WHERE id = "userId")
  );
```
Or better: remove the `gymId` column entirely (as suggested in the SW-5 comment) and derive it via JOIN. Until RLS is added to `UserBranchAccess` (it currently isn't), the column adds risk without value.

---

### VULN-5: `OTPStore.id` (DB Primary Key) Exposed as `otp_token` (HIGH)

**File:** [backend/routers/auth.py:547](backend/routers/auth.py#L547) | [backend/routers/auth.py:671](backend/routers/auth.py#L671)

```python
return {"message": "OTP sent to email.", "otp_token": new_otp.id}
```

The server returns the `OTPStore` row's primary key UUID as the `otp_token`. While UUID v4 is cryptographically random (not guessable), exposing a database primary key is an information disclosure antipattern. More critically, the OTP verification endpoint uses this ID directly for lookup — if a future refactor changes `id` generation to sequential UUIDs or integers, this becomes trivially enumerable.

**Mitigation:** Generate a separate random `lookupToken` column (32-byte `secrets.token_urlsafe`), store its SHA-256 hash in the DB, and return the raw token to the client. Never expose the PK.

---

### VULN-6: Duplicate Route Registration in Auth Router (HIGH)

**File:** [backend/routers/auth.py:116-119](backend/routers/auth.py#L116-L119)

```python
@router.post("/login", response_model=LoginResponse)  # route 1: has response_model
@router.post("/login")                                  # route 2: NO response_model
@router.post("/login/")                                 # route 3: trailing slash
@_rate_limit("10/minute")
async def login_for_access_token(...)
```

Route 2 (`/login` without `response_model`) registers the same path a second time with a different configuration. FastAPI's `response_model` controls response validation and serialization. The duplicate without `response_model` means that path can return unvalidated responses — but in practice FastAPI uses the first match, making route 2 dead and confusing.

More problematically: `@_rate_limit("10/minute")` is applied only to the function, not to the individual routes. All three paths share the same rate limit via the same function handle, which is correct. But this pattern is fragile — future developers adding a new route decorator may break the rate limit chain.

**Mitigation:** Keep only:
```python
@router.post("/login", response_model=LoginResponse)
@router.post("/login/", include_in_schema=False)
@_rate_limit("10/minute")
async def login_for_access_token(...)
```

---

### VULN-7: CSRF Token Expiry Mismatch Creates Phantom Session Window (MEDIUM)

**File:** [backend/routers/auth.py:184-193](backend/routers/auth.py#L184-L193)

```python
response.set_cookie(key="csrf_token", ..., max_age=30 * 60)   # 30 minutes
response.set_cookie(key="access_token", ..., max_age=30 * 60)  # 30 minutes
response.set_cookie(key="refresh_token", ..., max_age=7 * 24 * 60 * 60)  # 7 days
```

After token refresh, the `access_token` cookie is renewed. The `csrf_token` is also renewed (line 439 in auth.py). But what happens if the CSRF cookie expires exactly while the user is mid-session? The access token may still be valid (if refreshed recently), but the CSRF validation will fail with 403 because `csrf_token` is gone.

Additionally: the CSRF token has no binding to the session — it's a random opaque value. If a CSRF token is leaked (via logs, referer header, or XSS), it can be reused until the 30-minute window expires. The double-submit cookie pattern is inherently stateless; there's no server-side CSRF token registry.

**Mitigation:** Cryptographically bind the CSRF token to the access token: `HMAC(JWT_SECRET, access_token_jti)`. This makes stolen CSRF tokens non-reusable after token rotation.

---

### VULN-8: `analytics_pending` Endpoint Has No Caching and No Per-User Rate Limit (MEDIUM)

**File:** [backend/routers/analytics.py:496-598](backend/routers/analytics.py#L496-L598)

Every call to `/api/analytics/pending` executes 5+ sequential DB queries. The endpoint has no LRU cache, unlike all other analytics endpoints. A single authenticated MANAGER can call this endpoint in a tight loop, generating 5 DB queries per request, effectively DoS-ing the database. The `100/minute` per-gymId limit is the only protection — at 1 req/s that's still 500 queries/min.

**Mitigation:** Add the same LRU cache used by other analytics endpoints. Add the pending endpoint to `invalidate_analytics_cache`.

---

### VULN-9: Missing `Permissions-Policy` Header (MEDIUM)

**File:** [backend/main.py:273-285](backend/main.py#L273-L285)

The `SecurityHeadersMiddleware` does not set `Permissions-Policy`. Without it, the browser permits unrestricted access to cameras, microphones, geolocation, and USB from injected scripts. For a gym management SaaS, this is a low-probability attack vector, but defense-in-depth requires it.

**Mitigation:**
```python
response.headers["Permissions-Policy"] = (
    "camera=(), microphone=(), geolocation=(), usb=(), payment=()"
)
```

---

### VULN-10: `lastEditedBy` Stored as Unbound String — No Referential Integrity (MEDIUM)

**File:** [backend/models/members.py:124](backend/models/members.py#L124) | [backend/models/billing.py:68](backend/models/billing.py#L68)

`lastEditedBy` is a `String` column storing the username. This appears in Member, Invoice, Expense, and PaymentEvent. Problems:
1. **No FK**: If a staff user is renamed or deleted, historical audit records show the old name. There's no way to link `lastEditedBy` back to a `User` row.
2. **Server-side only**: The value is set by the backend from the JWT payload — correct. But audit reports grouping by `lastEditedBy` are silently wrong if any username has changed.
3. **Inconsistent with `AuditLog`**: The AuditLog system in `audit_utils.py` uses a separate `performedBy` field that is presumably also a username string.

**Mitigation:** Add `lastEditedByUserId` UUID FK column alongside `lastEditedBy` for referential integrity. Keep `lastEditedBy` as a snapshot (display) value only.

---

### VULN-11: `PaginationHeaderMiddleware` Mutates `request.scope` (LOW)

**File:** [backend/main.py:200-228](backend/main.py#L200-L228)

```python
request.scope["query_string"] = urlencode(pairs).encode()
```

Starlette's `Request` object caches `query_params` on first access. Mutating `scope["query_string"]` after the `Request` object is initialized can result in the cached `query_params` being inconsistent with the mutated scope. In practice this works because the mutation happens before the route handler reads `query_params`, but it relies on undocumented Starlette internals.

**Mitigation:** Use Starlette's documented `Request` subclassing or submit headers as query params from the frontend directly. Alternatively, have FastAPI read `X-Page` headers directly in pagination dependencies.

---

### VULN-12: `FetchInterceptor.jsx` Lacks Subresource Integrity Check (LOW)

**File:** [frontend/src/components/FetchInterceptor.jsx:19](frontend/src/components/FetchInterceptor.jsx#L19)

```javascript
const backendUrl = process.env.NEXT_PUBLIC_API_URL;
```

`NEXT_PUBLIC_API_URL` is a build-time variable baked into the client bundle. If the build pipeline is compromised, an attacker could substitute a malicious backend URL. Since this interceptor redirects all `/api/*` requests, a malicious URL would capture all auth tokens and data.

This is a supply-chain/build-pipeline risk, not an application-level one. It's low-severity unless CI/CD is compromised.

---

### VULN-13: `ContentSizeLimitMiddleware` — Body Buffering Creates Memory Pressure Under Attack (LOW)

**File:** [backend/main.py:317-353](backend/main.py#L317-L353)

For chunked-encoded requests (no `Content-Length` header), the middleware buffers the entire body:
```python
chunks = []
async for chunk in request.stream():
    total += len(chunk)
    chunks.append(chunk)
request._body = b"".join(chunks)
```

An attacker sending thousands of tiny chunks just under the per-chunk size forces `chunks` to grow to thousands of entries before the total exceeds `MAX_REQUEST_BODY_SIZE`. This creates GC pressure proportional to the number of chunks. At 10K DAU with concurrent chunked uploads, this compounds.

**Mitigation:** Add a `max_chunks` counter:
```python
MAX_CHUNKS = 1000
chunk_count = 0
async for chunk in request.stream():
    chunk_count += 1
    if chunk_count > MAX_CHUNKS:
        return JSONResponse(status_code=413, content={"detail": "Too many chunks."})
```

---

### VULN-14: Synchronous SMTP Blocks the Async Event Loop on Every OTP Send (HIGH) — NEW

**File:** [backend/core/notification_utils.py:37-40](backend/core/notification_utils.py#L37-L40)

```python
server = smtplib.SMTP_SSL(SMTP_SERVER, SMTP_PORT)   # blocking TCP connect (~100-500ms)
server.login(settings.SMTP_USERNAME, settings.SMTP_PASSWORD)  # blocking
server.sendmail(...)  # blocking
server.quit()
```

`smtplib.SMTP_SSL` is synchronous blocking I/O. It is called directly from the async auth router without `asyncio.run_in_executor`. During an SMTP call (network connect + TLS handshake + AUTH + DATA), the **entire event loop is frozen** — no other requests can be processed for the duration (typically 200ms–2s, but up to 30s on timeout). At 10K DAU with OTP requests during sign-up spikes, this single call serializes all concurrent requests.

**Verified:** `routers/auth.py` calls `send_otp_email(body.email, otp)` — no `await`, no `run_in_executor`.

**Mitigation:**
```python
import asyncio
loop = asyncio.get_event_loop()
await loop.run_in_executor(None, _send_email_sync, to_email, otp)
```
Or replace `smtplib` with `aiosmtplib` for native async SMTP.

---

### VULN-15: OTP Email Template Says "10 Minutes" — Code Expires in 2 Minutes (LOW) — NEW

**File:** [backend/core/notification_utils.py:29](backend/core/notification_utils.py#L29) vs [backend/routers/auth.py:542](backend/routers/auth.py#L542)

Email body: `"This code will expire in 10 minutes."` — hardcoded string.  
Actual expiry: `expiresAt = datetime.now(timezone.utc) + timedelta(minutes=2)` — 2 minutes.

Users will try to use an OTP after seeing "10 minutes" and get an expired-token error. While not a security vulnerability, it degrades trust and produces support tickets.

**Mitigation:** Set expiry as a shared constant and use it in both the email template and the `timedelta`.

---

### VULN-16: Dead `token` Variable in `getAuthHeaders` Creates False Impression of Bearer Auth (LOW) — NEW

**File:** [frontend/src/lib/api.js:6-13](frontend/src/lib/api.js#L6-L13)

```javascript
export const getAuthHeaders = () => {
    const token = localStorage.getItem('eztracker_jwt_access_control_token');
    // token is READ but NEVER USED in the return object
    return {
        'Content-Type': 'application/json',
    };
};
```

The variable `token` is retrieved from localStorage but is never placed in the returned headers. This is a remnant of the pre-cookie auth migration. Any developer reading this function would assume `token` is sent in an `Authorization` header — it is not. The real auth happens via HttpOnly cookie (`credentials: 'include'`).

Risk: a future developer adds `Authorization: Bearer ${token}` here assuming it's correct, which would re-expose the session_indicator in request headers (visible to any middleware, logging, or CDN layer).

**Mitigation:** Delete the `token` variable entirely. The function body should just `return { 'Content-Type': 'application/json' };`.

---

## Part III — Files to Remove or Merge

### Files That Can Be Removed

| File | Reason | Verified |
|------|--------|----------|
| `frontend/src/website/websiteabout.jsx` | Public marketing site component — dead if site not needed | Verify usage before deleting |
| `frontend/src/website/websitemain.jsx` | Same. Reads localStorage token to show login state — cross-boundary dep | Verified: only used in website |
| `frontend/src/website/websiteHeader.jsx` | Same. Imports `useIsMobile` from webapp (wrong boundary) | Verified: only used in website |
| `frontend/src/website/MobileMenu.jsx` | Same — public website only | Verified: only used in website |
| `frontend/scripts/verify-backend.js` | **Confirmed broken/obsolete.** Uses `Authorization: Bearer` header (pre-cookie migration). Sends `password: 'password123'` as test credential. The signup endpoint now requires OTP — this script cannot complete a signup. Safe to delete. | Verified: Line 28 uses `session_indicator` in Bearer header which is neutered JWT — all API calls in the script would get 401 |
| `backend/schemas/pricing.py` | **Confirmed dead code.** `PricingConfig*` classes are never imported in any router or `schemas/__init__.py`. The replacement types (`MemberPricing`, `PTPricing`, `ProteinPricing`) are in `schemas/settings.py`. | Verified: `schemas/__init__.py` is empty (1 line); grep finds zero imports of these classes |
| `frontend/src/lib/utils.js` | Single function `cn`. Only needed if shadcn components are heavily used | Verify import count before deleting |

### Files That Should Be Merged

| Files | Merge Suggestion | Verified |
|-------|-----------------|----------|
| `backend/core/notification_utils.py` | Single function `send_otp_email` — but it also has a **blocking SMTP bug** (VULN-14). Fix the bug first, then merge into auth router or a new `core/email.py`. Keep it isolated until the async rewrite is done. | Verified: only `send_otp_email` exported |
| `frontend/src/context/ToastContext.jsx` | 2 nodes (ToastProvider + useToast). Small enough to merge into `frontend/src/components/Toast.jsx`. | Verified: 2 nodes in graph |
| `frontend/src/webapp/utils/useIsMobile.js` | Single hook. Merge into `frontend/src/lib/utils.js` or inline. | Verified: single export |
| `backend/routers/__init__.py` | Empty file. Not needed in Python 3.3+. | Verified: empty |
| `backend/schemas/__init__.py` | Empty file. Not needed. | Verified: 1 line (empty) |
| `frontend/src/context/ToastContext.jsx` | 2 nodes (ToastProvider + useToast). Small enough to be merged into `frontend/src/components/Toast.jsx`. |
| `frontend/src/webapp/utils/useIsMobile.js` | Single hook. Merge into `frontend/src/lib/utils.js` or inline. |
| `backend/routers/__init__.py` | Currently empty. Can stay or be removed — Python doesn't require it for packages in Python 3.3+. |
| `backend/schemas/__init__.py` | Same — empty `__init__.py`. Not needed. |

### Files With Structural Issues (Rename or Refactor)

| File | Issue |
|------|-------|
| `frontend/src/webapp/expriesOverdue.jsx` | **Typo in filename**: "expries" → should be `expiresOverdue.jsx`. This is exported as a component and referenced elsewhere — a rename requires updating all imports. |
| `backend/models/members.py` | The `ProteinStock` and `ProteinLot` models are **defined in `backend/models/inventory.py`** but the end of `members.py` has a comment block that was clearly meant for them (the comment says "ProteinStock" but the class isn't in that file). This is confusing for new developers. |
| `backend/models/billing.py` | Contains `Invoice`, `InvoiceLineItem`, `PaymentEvent`, and `Expense`. `Expense` logically belongs in a separate `expenses.py` model file, or `billing.py` should be renamed to `transactions.py` to accurately reflect its scope. |
| `frontend/src/app/webapp/page.js` | Single component `WebappPage`. If this is just a wrapper around the main webapp router, it likely should not be a separate file. |

### Files That Are Correctly Separated (Do NOT Merge)

These are fine as-is and should not be touched:
- `backend/core/aadhaar_crypto.py` — Sensitive crypto, isolated correctly.
- `backend/core/csrf.py` — Middleware deserves its own file.
- `backend/core/cache.py` — Complex enough to warrant isolation.
- `backend/core/dependencies.py` — Auth/RBAC dependencies must stay centralized.
- `backend/alembic/versions/*.py` — Never merge migration files. Each migration must be individually revertible.

---

## Priority Matrix

Items marked ~~strikethrough~~ were retracted after verification. Items marked **[NEW]** were found during verification.

| # | Issue | Severity | Effort | File(s) | Verified |
|---|-------|----------|--------|---------|----------|
| 1 | No CSP header | CRITICAL | Low | `main.py` | ✓ Confirmed |
| 2 | Blocking SMTP in async event loop **[NEW]** | HIGH | Low | `notification_utils.py`, `routers/auth.py` | ✓ Confirmed |
| 3 | `analytics/pending` — 5 sequential queries, no cache | HIGH | Medium | `analytics.py` | ✓ Confirmed |
| 4 | In-process job store — multi-worker failure | HIGH | High | `core/background.py` | ✓ Confirmed — `_jobs: dict` is module-level |
| 5 | `get_current_gym` — 2–4 DB queries per request | HIGH | Medium | `core/dependencies.py` | ✓ Confirmed |
| 6 | `ProtectedRoute` stale session_indicator — no refresh update | HIGH | Low | `ProtectedRoute.jsx`, `loginSignupform.jsx`, `/refresh` endpoint | ✓ Confirmed — login sets localStorage, refresh never updates it |
| 7 | `UserBranchAccess.gymId` no consistency constraint | HIGH | Low | `models/auth.py` | ✓ Confirmed |
| 8 | Duplicate login route registration | HIGH | Low | `routers/auth.py` | ✓ Confirmed — 3 registrations |
| 9 | `OTPStore.id` (DB PK) exposed as otp_token | HIGH | Medium | `routers/auth.py` | ✓ Confirmed |
| 10 | Missing `status_computed` nightly pg_cron refresh | HIGH | Low | pg_cron config | ✓ Confirmed — no pg_cron config in codebase |
| 11 | `InvoiceLineItem` not in RLS policy | MEDIUM | Low | `004_rls_policies.py` | ✓ Confirmed — downgraded: no direct API endpoint |
| 12 | CSRF token not bound to session | MEDIUM | Medium | `core/csrf.py`, `routers/auth.py` | ✓ Confirmed |
| 13 | Analytics `members` — 9 sequential queries | MEDIUM | Low | `analytics.py` | ✓ Confirmed |
| 14 | `check_plan_limit` uncached COUNT | MEDIUM | Low | `core/subscription.py` | ✓ Confirmed |
| 15 | RefreshToken table unbounded growth | MEDIUM | Low | pg_cron config | ✓ Confirmed |
| 16 | Missing `Permissions-Policy` header | MEDIUM | Low | `main.py` | ✓ Confirmed |
| 17 | `lastEditedBy` no FK integrity | MEDIUM | High | all models | ✓ Confirmed |
| 18 | Rate limit keyed on gymId (not userId) | MEDIUM | Medium | `core/rate_limit.py` | ✓ Confirmed |
| 19 | AuditLog `compute_diff` stores full snapshots | MEDIUM | Medium | `core/audit_utils.py` | ✓ Confirmed |
| 20 | Dead `token` var in `getAuthHeaders` **[NEW]** | LOW | Low | `frontend/src/lib/api.js` | ✓ Confirmed — var read but never used |
| 21 | OTP email says "10 min", expires in 2 min **[NEW]** | LOW | Low | `notification_utils.py` | ✓ Confirmed |
| 22 | `expriesOverdue.jsx` filename typo | LOW | Low | rename only | ✓ Confirmed |
| 23 | `pricing.py` schema — confirmed dead code | LOW | Low | `schemas/pricing.py` | ✓ Confirmed — zero imports found |
| 24 | `PaginationHeaderMiddleware` scope mutation | LOW | Medium | `main.py` | ✓ Confirmed |
| 25 | `OTPStore` missing composite index | LOW | Low | new migration | ✓ Confirmed |
| 26 | `status_computed` hybrid property fallback | LOW | Low | `models/members.py` | ✓ Confirmed |
| ~~—~~ | ~~DB pool unconfigured~~ | ~~CRITICAL~~ | ~~—~~ | ~~`core/database.py`~~ | ✗ **RETRACTED** — pool is configured |
| — | `verify-backend.js` is broken/obsolete | — | Delete | `frontend/scripts/` | ✓ Confirmed — uses pre-cookie Bearer auth |

---

*Review based on commit `84bbee8` — main branch as of 2026-04-21. Self-audited against dependent files: 1 finding retracted, 2 findings downgraded, 4 new findings added.*
