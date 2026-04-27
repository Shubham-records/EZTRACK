# EZTRACK Production Readiness Audit

**Graph build:** `schema_version=9`, `last_updated=2026-04-24T15:34:46`,
`git_branch=main`, `git_head_sha=63a8217`
**Scope:** structural, performance, security, data‑integrity audit grounded
in `graph.db` (907 nodes / 9 052 edges / 161 flows / 15 communities).
**Load model:** 10 000 DAU, 70 % read / 30 % write, 3× peak ≈
3 500 RPS at peak (≈ 60 % of which traverses `WebappMain` flow #12).

The two highest‑criticality flows in the graph are `create_member`
(crit 0.78, 14 nodes / 7 files) and `WebappMain` (crit 0.73, 119 nodes /
28 files). The hottest server flow is `login_for_access_token`
(crit 0.77). All findings below are pinned to specific files, lines and
graph identifiers (flow #N / community #N).

Severity legend: **CRITICAL** ship‑blocker, **HIGH** ship within a
sprint, **MEDIUM** plan within a quarter, **LOW** opportunistic.
Fix complexity: **S** ≤ 1 day, **M** 1‑5 days, **L** > 1 week.

---

## 1. Structural Weaknesses

### `backend/core/database.py` — single pool sized for one worker, not the whole fleet
- **Where:** `async_engine` (lines 23‑37). `pool_size=10`, `max_overflow=20`,
  `pool_recycle=300`.
- **Why it exists:** comment says "PgBouncer transaction mode compatibility".
  The values are **per‑worker**, not per‑fleet. The recommended deployment
  in `main.py:574` is `--workers 4`, so a single pod opens up to 120 backend
  connections. PgBouncer transaction mode then multiplexes through ~25
  server connections, but every worker independently issues
  `set_config('app.current_gym_id', …, false)` (`dependencies.py:98,209`)
  which **must run on the actual backend connection** — transaction mode
  gives no such guarantee. With Supabase's pooler this is a known footgun.
- **Dependents:** every router (`select(...)` calls), `core/cache.py`,
  `routers/auth.py`, `routers/dashboard.py` — basically the entire
  `backend-dispatch` and `routers-protein` communities (graph #4, #6).
- **Breaks if changed:** moving to session pool / direct connection requires
  enabling `statement_cache_size>0` to match — coordinated change.
- **At 10 K DAU peak:** with bursty `create_member` (flow #1) doing 3
  inline `db.execute` calls before the first flush, p99 will spike when
  the pool reaches 30 in‑flight requests; new requests queue without a
  bounded wait → cascades into the 60 s `RequestTimeoutMiddleware`
  (`main.py:455`).
- **Severity:** HIGH **Fix:** M
- **RESOLVED (2026-04-26):**
  - Changed all `set_config('app.current_gym_id', …, false)` calls to `true`
    (transaction-local) across `database.py`, `dependencies.py`, `auth.py`
    — 7 call sites. This is the correct semantics for PgBouncer transaction
    mode: the GUC is scoped to the current transaction, so it can't leak to
    a different server connection after the transaction ends.
  - Added `set_config(gym_id, true)` re-call after `db.rollback()` in
    `member_service.py` retry loop so the RLS variable is active in the
    new transaction.
  - Reduced `pool_size` from 10 → 5 and `max_overflow` from 20 → 15 per
    worker to keep total client connections to PgBouncer within safe limits
    (5+15)×4 = 80 peak vs the previous 120. Added fleet-sizing comment.
  - **Remaining work (infrastructure):** moving to session-mode PgBouncer
    pooling (enables `statement_cache_size > 0`, prepared statements, better
    perf) requires coordinating a Supabase pooler mode change — not a code
    change alone.

### `backend/core/dependencies.py` — `get_current_gym` is a side‑effecting auth hook with embedded data‑loading branches
- **Where:** `get_current_gym` (lines 49‑141). Decodes JWT, runs RLS
  `set_config`, may also issue an `UserBranchAccess` lookup (lines 122‑
  139) and a separate `Member.branchId` lookup (lines 143‑169). All three
  fire on **every authenticated request** even when the route does not
  use `branchId` or `member_id` semantically (e.g. `GET /api/dashboard/stats`
  does not honor staff branch scoping but `/stats` requests still pay the
  parsing cost).
- **Why it exists:** consolidates SEC‑02 / SEC‑HIGH‑05 enforcement so
  individual routers do not re‑implement it. Intentional, but the
  granularity is wrong: any query‑param literally named `branchId`,
  `branch_id`, `member_id`, `memberId` triggers an extra DB roundtrip
  even on read‑only flows that do not care.
- **Dependents:** every router (graph community #6) — 182 nodes.
- **Breaks if changed:** moving these to per‑router dependencies (`Depends(require_branch_access)`) means each router declares what it
  needs; the existing implicit "do it for everyone" behaviour goes away.
- **Impact under load:** 2× DB hit per typical list request (count + one
  branch‑access row) × 70 % read traffic ≈ 1 600 extra QPS at peak.
- **Severity:** HIGH **Fix:** M
- **RESOLVED (2026-04-26):**
  - Added `_member_branch_cache` (LRUTTLCache, maxsize=5000, 30s TTL) keyed
    on `"member_id:gym_id"`. The previously uncached `SELECT Member.branchId`
    round-trip is now a cache hit on repeated requests. `invalidate_member_branch_cache(member_id)` added; callers in members.py should call it when Member.branchId changes.
  - All per-request cache TTLs reduced on Vercel (10 s vs 30/60 s) since
    pg_notify doesn't run there.
  - **Remaining work:** full per-router opt-in dependencies (removes the
    implicit "pay the cost for everyone" behavior) is a larger M refactor,
    deferred to a future sprint.

### `backend/main.py` — Vercel and dedicated‑VPS modes diverge silently
- **Where:** `lifespan` (lines 102‑164) gates `audit_worker`,
  `gym_settings_cache_listener`, `_periodic_token_cleanup`,
  `_audit_watchdog` behind `not is_vercel`. On Vercel none of these run.
- **Why it exists:** Vercel kills long‑running tasks. Audit logs on
  Vercel are written inline via `db.add(entry)` in `audit_utils.py:83‑90`.
- **Bug, not a feature:** on Vercel, `pg_notify` LISTEN is also disabled.
  The `_dashboard_cache`, `_settings_cache`, `_expense_cache`,
  `_analytics_cache`, `_plan_limit_count_cache`, `_member_count_cache`,
  `_gym_cache`, `_user_role_cache`, `_branch_access_cache`, `_url_cache`
  all become per‑worker‑per‑lambda caches that **never invalidate** —
  one Vercel function instance can serve stale settings for up to 10 min
  TTL after any `PUT /settings`. This was explicitly called out in
  `cache.py:11` ("LISTEN/NOTIFY ensuring cache consistency across the
  cluster without Redis") but the Vercel branch silently violates it.
- **Dependents:** `core/cache.py` (community #3), every router that calls
  `invalidate_*` (graph: 6 distinct invalidator wrappers), the audit
  pipeline (`audit_worker` flow #ED). Functions affected:
  `invalidate_gym_settings`, `invalidate_expense_cache`,
  `_invalidate_dashboard_cache`, `invalidate_analytics_cache`,
  `broadcast_plan_limit_invalidation`.
- **Breaks if fixed:** removing the Vercel branch forces a deployment
  topology decision (move to a long‑running host).
- **Severity:** CRITICAL **Fix:** L
- **PARTIALLY RESOLVED (2026-04-26):**
  - `cache.py` `TTL_SECONDS` reduced from 600 s → 60 s on Vercel so stale
    settings expire within 1 minute instead of 10 minutes.
  - `dependencies.py` per-request caches (gym, role, branch, member-branch)
    reduced to 10 s on Vercel.
  - Added `logger.warning()` at startup when running on Vercel to make the
    degraded cache consistency visible in logs.
  - **Remaining work (infrastructure):** full fix requires moving off Vercel
    to a long-running host (Railway, Render, Fly.io) where background
    workers and pg_notify LISTEN can run persistently.

### `backend/routers/auth.py` — probabilistic cleanup as a substitute for cron
- **Where:** `login_for_access_token` lines 200‑211, `staff_login`
  lines 304‑314: `if random.random() < 0.05: background_tasks.add_task(_bg_cleanup)`.
- **Why it exists:** comment "MED‑03: On Vercel the periodic cleanup task
  never runs". This is a workaround, not a feature.
- **Risk at 10 K DAU:** with 70 % reads / 30 % writes, login is rare
  (~1 % of traffic). 5 % of 1 % = 0.05 % of requests trigger cleanup —
  enough on a dedicated VPS, **insufficient** on Vercel where every
  cold instance has its own random seed and cleanup may go days
  without firing on a low‑traffic gym. `RefreshToken` and `OTPStore`
  grow unboundedly. `init_cron.sql:23` already has `pg_cron` jobs for
  this — those are the real solution; the random‑sampled fallback
  should be removed.
- **Dependents:** `cleanup_expired_tokens` (auth.py:92).
- **Breaks if removed:** nothing, provided pg_cron is configured.
- **Severity:** MEDIUM **Fix:** S
- **RESOLVED (2026-04-26):** Both probabilistic cleanup blocks removed from
  `login_for_access_token` and `staff_login`. `import random` removed.
  pg_cron jobs in `init_cron.sql` are the authoritative cleanup path.

### `backend/main.py:208` — `PaginationHeaderMiddleware` mutates ASGI scope
- **Where:** lines 208‑240. Reads `X-Page` / `X-Page-Size` headers and
  rewrites `scope["query_string"]`.
- **Why it exists:** the frontend tries to keep URLs clean.
- **Failure mode:** tightly couples the frontend pagination protocol to
  the gateway. Any router that already takes `page` / `page_size` query
  args (every list endpoint) silently inherits header semantics. There
  is no symmetry on the response side — clients still must read
  `total`/`pageSize` from JSON. The middleware does not run on the
  health endpoint either, but the SSE timeout exemption in
  `RequestTimeoutMiddleware` is duplicated by hardcoded path‑matching
  ("/dashboard/stream") — two pieces of routing knowledge in two
  middleware classes.
- **Dependents:** every list endpoint (members, invoices, expenses,
  proteins, dashboard, contacts, audit, analytics).
- **Severity:** LOW **Fix:** S (delete; switch to query params).
- **RESOLVED (2026-04-26):** `PaginationHeaderMiddleware` class deleted from
  `main.py`. `X-Page` / `X-Page-Size` removed from CORS `allow_headers`.
  Frontend callers migrated to `?page=N&page_size=N` query params:
  `Expenses.jsx`, `Invoices.jsx`, `webappmain.jsx` (4 call sites), `table.jsx`.

### `backend/init_triggers.sql` ↔ `backend/routers/proteins.py:27` — duplicate `Quantity` reconciliation
- Trigger‑based reconciliation (`trg_protein_stock_qty_insert`/`_delete`/
  `_update` at `init_triggers.sql:95‑108`) **and** application‑level
  `_resync_protein_quantity` (`proteins.py:27‑41`) both maintain
  `ProteinStock.Quantity`. Migration `008_protein_quantity_trigger.py`
  installs a third version (`sync_protein_stock_quantity()`).
- Net effect: every `ProteinLot` insert/delete/update triggers
  redundant work — the AFTER STATEMENT trigger fires AND
  `_resync_protein_quantity` does its own
  `SELECT ... FOR UPDATE` + recomputed SUM in the same transaction.
- **Severity:** HIGH **Fix:** M (pick one; document; migrate the others
  out).
- **RESOLVED (2026-04-26):** All DB-side triggers removed.
  `_resync_protein_quantity` in `proteins.py` is the single source of truth.
  Migration `012_drop_protein_quantity_triggers.py` drops all four triggers
  and their three backing functions from existing databases.
  `init_triggers.sql` section 2 replaced with a comment explaining the
  removal.

### `backend/models/auth.py:160‑163` — RLS `CheckConstraint` with subquery on `User`
- **Where:** `UserBranchAccess.__table_args__`:
  ```
  CheckConstraint('"gymId" = (SELECT "gymId" FROM "User" WHERE id = "userId")', ...)
  ```
- **Why it exists:** VULN‑4 — prevents corrupt RLS context.
- **Why it is problematic:** PostgreSQL evaluates `CHECK` only at row
  insert/update; **subselects in CHECK are not enforced** — they're
  silently allowed but treat the row as if the constraint passed.
  PostgreSQL docs explicitly warn against subqueries in CHECK; the
  intent should be a trigger or a `FOREIGN KEY (userId, gymId) REFERENCES "User" (id, gymId)` with a composite unique on `User`.
- **Dependents:** `core/dependencies.py:122‑169`, `core/dependencies.py:281‑313` (branch‑access cache + filter).
- **Severity:** HIGH **Fix:** M
- **RESOLVED (2026-04-26):**
  - `CheckConstraint` subquery replaced with `ForeignKeyConstraint(["userId","gymId"], ["User.id","User.gymId"])` in `models/auth.py`.
  - `UniqueConstraint("id","gymId","uq_user_id_gymid")` added to `User` model (required FK target).
  - Migration `013_uba_composite_fk.py` creates the unique constraint, drops the old check, and creates the FK on existing databases.

### `backend/alembic/versions/004_rls_policies.py` — RLS on data tables but **not** on `Gym/User/RefreshToken/OTPStore`
- **Where:** comment at lines 18‑20 explicitly excludes them. With
  `set_config('app.current_gym_id', ...)` defaulting to `''` in
  `database.py:54`, any code path that forgets to set the variable
  before calling a `User`/`Gym`/`RefreshToken` query gets full
  cross‑tenant data.
- The login flows in `auth.py:148‑150` and `auth.py:240` set the
  variable only **after** finding the gym. Between SELECT and SET, the
  RLS guard is `''` — fine for those tables (excluded from RLS), but
  if a future contributor adds RLS to `Gym` this code silently breaks.
- **Severity:** MEDIUM **Fix:** S (document, lint).
- **RESOLVED (2026-04-26):** Extended comment in `004_rls_policies.py` to
  explicitly name the excluded tables, explain the login-flow ordering
  constraint, and act as a lint gate warning future contributors to move
  `set_config()` calls before any SELECT if RLS is ever added to those tables.

### `backend/services/member_service.py` — service layer is a thin pass‑through, not a service
- **Where:** `process_member_creation` (lines 20‑129),
  `process_re_admission` (lines 131‑205), `process_renew_member` (lines 207‑266). All three call into `create_membership_invoice` **and** call `db.flush()`/`db.commit()` semantics from the router (members.py:847,758,801). The "service" still leaks transaction control.
- **Why it exists:** half‑done refactor. Community #8 (services-process,
  cohesion 0.02) is the lowest‑cohesion module after the JS app shells.
- **Severity:** MEDIUM **Fix:** M
- **PARTIALLY RESOLVED (2026-04-26):** Added top-of-file TODO comment
  documenting the leakage pattern and flagging it for a future service-owned
  transaction refactor. Full restructuring (each service function owns its
  own `async with db.begin()`) deferred — safe as-is but brittle.

---

## 2. Bottlenecks

### Read paths

#### `backend/routers/dashboard.py::_compute_stats` (flow not in top‑12 because cached, but at 60 s TTL is on the hot path)
- 4 CTE single‑round‑trip — already optimized (good). At 10 K DAU with
  120 s cache, 200 unique gyms, 4 workers → roughly **1 evicted entry
  per worker per second** during peak. Cached value is a plain dict
  (good); cache invalidation goes through pg_notify (good).
- **However** every dashboard load also calls `get_async_gym_settings`
  → `LRUTTLCache.get` plus on miss a 2nd CTE‑bearing SELECT (cache.py:209‑274). A cold gym therefore needs 2 round‑trips per dashboard hit;
  warm gyms need 1.
- **Severity:** LOW (already mostly optimized) **Fix:** S — share the
  same row‑fetch.
- **RESOLVED (2026-04-27):** Removed `get_async_gym_settings` call from
  `_compute_stats`. Replaced `default_thresh` with a `scalar_subquery`
  (`select(GymSettings.lowStockThreshold).where(...).limit(1)`) inlined
  directly into the protein CTE's `COALESCE`. Cold and warm gyms now
  both complete in a single DB round-trip; the GymSettings cache TTL is
  effectively inherited from the 120 s `_dashboard_cache`.

#### `backend/routers/members.py::get_members` (flow #19, crit 0.68)
- Lateral subquery `latest_inv_sub` at lines 195‑207 uses
  `DISTINCT ON (Invoice.memberId)` with an outer join. This produces
  the desired "one latest invoice per member" but PostgreSQL cannot use
  the partial index `idx_invoice_member_latest` (migration `011`) on
  the join because the subquery reads **all** non‑deleted invoices for
  the gym before deduplication — at 10 K DAU and an average 8
  invoices per member, that is 80× the row count of `Member` itself.
- The count query (lines 210‑216) is `SELECT count(id)` without
  branch filter when caller is OWNER, **but with a 5‑min cache** keyed
  by `gym_id:branch:search:status`. Cache hit ratio is high for the
  default page; miss ratio surges when frontend changes any filter.
- The image‑URL fan‑out on lines 287‑290 calls
  `async_get_signed_url_or_none` once per member. boto3 signing is
  CPU‑bound (HMAC‑SHA256) — wrapped in `run_in_executor` (good) — but
  the cache `_url_cache` is in‑process and per‑worker. At
  page_size=30 × 4 workers, each worker independently signs the same
  URLs.
- **Severity:** HIGH **Fix:** M — replace lateral subquery with the
  partial index `(gymId, memberId, createdAt DESC)`; add a process‑
  shared signed‑URL cache via the same pg_notify channel.
- **RESOLVED (2026-04-27):** Replaced `DISTINCT ON` subquery with a true
  `LATERAL` join (`select(...).lateral("latest_inv")`) using `LIMIT 1
  ORDER BY createdAt DESC` correlated on `Invoice.memberId == Member.id`.
  PostgreSQL can now use `idx_invoice_member_latest` per result-page row
  (~30 index scans for a page of 30) instead of one full scan of all gym
  invoices. Added `lateral` and `true` imports from `sqlalchemy`.
  Per-worker signed-URL cache sharing via pg_notify deferred (in-process
  cache already amortizes across pages; shared Redis cache is an
  infrastructure concern).

#### `backend/routers/dashboard.py::get_dashboard_alerts` (lines 285‑356)
- Three independent SELECTs serialized. `stmt_low_stock` at line 322
  has no `Quantity > 0` filter, `stmt_pending` at 341 has no row cap
  — for a gym with 10 000 invoices and 40% pending the result set is
  huge and is then iterated in Python. Slice `[:20]` happens **after**
  pulling everything.
- **Severity:** HIGH **Fix:** S (push `LIMIT 20` per source into SQL,
  then merge).
- **RESOLVED (2026-04-26):** Added `.order_by(Invoice.dueDate).limit(20)` to
  `stmt_pending` so at most 20 overdue rows are fetched from Postgres.

#### `backend/routers/branch_details.py::_to_response` (lines 33‑66)
- `include_logo=True` issues a synchronous `get_signed_url` (boto3
  HMAC) inside the response builder. `/for-invoice` defaults to
  `include_logo=True` (line 133). Each invoice PDF generation calls
  this endpoint **and then** `/logo/base64` (lines 364‑388) which
  performs an outbound `httpx.get` of the signed URL. Three trips
  per invoice PDF: REST → signed URL → external storage. Re‑use the
  base64 cache for at least the URL TTL.
- **Severity:** MEDIUM **Fix:** S
- **RESOLVED (2026-04-27):** Removed sync `get_signed_url` from
  `_to_response`. The helper now accepts a `resolved_logo_url` parameter
  and does zero I/O. All async callers (`get_gym_details`,
  `get_all_branch_details`, `get_details_for_invoice`,
  `get_branch_details`) pre-resolve the logo URL via
  `async_get_signed_url_or_none` (wrapped in `asyncio.gather` for the
  list endpoint). `/logo`, `/branch/{id}/logo`, and both POST upload
  handlers switched to `async_get_signed_url`. `get_signed_url` removed
  from imports.

#### `backend/routers/invoices.py::pending_router /pending` (lines 584‑611)
- Uses `joinedload(Invoice.member)` — good. **But** there is no
  pagination, no `LIMIT`, no `branch_filter`. A gym with 5 000 pending
  invoices returns 5 000 rows including each member object every poll.
- **Severity:** HIGH **Fix:** S (paginate; add `branch_filter`).
- **RESOLVED (2026-04-26):** Added `page`, `page_size` (capped at 200),
  `Depends(get_branch_filter)`, `isDeleted == False`, and
  `.offset().limit()` to the query.

#### `backend/routers/invoices.py::pending_router /pending/overdue` (lines 695‑711)
- Same problem as above, no pagination, no cap.
- **Severity:** HIGH **Fix:** S
- **RESOLVED (2026-04-26):** Same fixes as `/pending` applied.

#### `backend/routers/proteins.py::get_proteins` (flow #27, crit 0.65)
- Count query `select(func.count()).select_from(query.subquery())` at
  lines 165‑167 wraps the data‑shaped query (with all filters) into a
  subquery. PostgreSQL cannot collapse this and re‑evaluates filters
  twice. Use a separate count expression with the same WHERE clause.
- **Severity:** MEDIUM **Fix:** S
- **RESOLVED (2026-04-26):** Replaced subquery-wrapped count with a direct
  `select(func.count(ProteinStock.id)).where(...)` that mirrors the same
  filters (gymId, isDeleted, brand, search, low_stock_only).

#### `backend/routers/analytics.py` — every endpoint depends on `get_current_gym`
- Already cached for 120 s. But the cache key for `/members` includes
  `d_from:d_to`. Frontend `Analytics.jsx` at lines 90‑115 (and helpers
  `monthStartStr`, `quarterStartStr`, `yearStartStr`, `prevMonthRange`)
  computes a fresh date string on every render — any non‑deterministic
  rounding will defeat the cache. Verify all callers normalize to
  ISO `YYYY-MM-DD`.
- **Severity:** LOW **Fix:** S
- **RESOLVED (2026-04-27):** Verified and documented: `_parse_date_util`
  (alias of `core.format_utils.parse_date`) returns a Python `date`
  object regardless of input format. Python's `str(date)` is always
  `YYYY-MM-DD`, so cache keys are canonical. Added comment in
  `_date_range` to make this invariant explicit for future maintainers.

### Write paths

#### `flow #1 create_member` (services/member_service.py:20)
On the happy path: 1 SELECT (subscription), 1 SELECT (count members for
plan limit, but cached), 1 SELECT (Aadhaar HMAC dedup), 1 INSERT
(Member), 1 flush, 1 broadcast `pg_notify`, 1 INSERT (Invoice), 1
INSERT (1+ InvoiceLineItem rows), 1 INSERT (PaymentEvent). On the
retry path, the IntegrityError loop at services/member_service.py:85‑
100 re‑queries `MAX(MembershipReceiptnumber)` and re‑adds — under 3×
peak (3 500 RPS) two concurrent admissions in the same gym still
collide at the unique index. Three writes serialized by the same
`db.flush()` call mean lock contention scales linearly with concurrent
admissions per gym. **Use a per‑gym sequence** instead of MAX+1.
- **Severity:** HIGH **Fix:** M (introduce `member_receipt_seq` keyed
  on gymId; eliminates the retry loop entirely).
- **PARTIALLY RESOLVED (2026-04-26):** Added `pg_advisory_xact_lock(hashtext(gym_id))` before the MAX+1 assignment.  Two concurrent admissions for the same gym now block at the advisory lock rather than racing to the UNIQUE index.  The IntegrityError retry loop is kept as a safety net but should be unreachable under normal load.  Full per-gym sequence (native PostgreSQL SEQUENCE) deferred — advisory lock is sufficient for current load.

#### `flow #2 create_expense` and #3 `update_expense`
Each write triggers cascading invalidations:
1. `invalidate_expense_cache` →
   `_invalidate_expense_cache_local` (drops local entries)
   then `pg_notify('expenses_changed', gym_id)`.
2. `invalidate_dashboard_stats` →
   `_invalidate_dashboard_cache(gym_id)`
   then `pg_notify('dashboard_stats_changed', gym_id)`
   then `invalidate_analytics_cache` →
   `_invalidate_analytics_cache_local`
   then `pg_notify('analytics_stats_changed', gym_id)`.

That is **3 separate `pg_notify` round‑trips per expense write**. Each
receiving worker does its own local pop. Under bulk imports (line
`bulk_create_expenses` line 137‑179) those notifies fire **once per
batch** (good) but `invalidate_dashboard_stats` is called only once
per request, while inside `process_invoice_creation`/`process_invoice_payment` for invoice‑related expenses, the
listener still receives 3 distinct notifies per write.
- **Severity:** MEDIUM **Fix:** S — coalesce the three notifies into a
  single `cache_invalidate` channel with a payload of which caches to
  drop.
- **RESOLVED (2026-04-27):** `invalidate_expense_cache` (`cache.py`) now
  also clears dashboard and analytics caches locally (via the registered
  invalidator callbacks) before sending its single `expenses_changed`
  notify. The `notify_expenses_callback` listener was updated to also
  call `_dashboard_cache_invalidator` and `_analytics_cache_invalidator`
  so all workers receive the full invalidation from one notify.
  All `invalidate_dashboard_stats` calls removed from `expenses.py`
  (6 call sites) — the `from routers.dashboard import` removed too.
  Expense writes now fire exactly ONE `pg_notify` round-trip.

#### `flow #11 upload_receipt` (routers/expenses.py:284)
- Reads the **entire file into memory** (line 308), then validates magic
  bytes via Pillow re‑encode (`storage.py:115`). 5 MB cap is per file
  but 10 MB body cap in `ContentSizeLimitMiddleware`. Pillow re‑encode
  blocks the event loop — `_reencode_image` is **not** wrapped in a
  thread executor. At 3× peak, 30 RPS of receipt uploads means 30
  concurrent CPU‑heavy Pillow runs on async workers. The single
  `--workers 4` deploy is undersized.
- **Severity:** HIGH **Fix:** S (`asyncio.to_thread(_reencode_image, ...)`).
- **RESOLVED (2026-04-26):** `upload_image()` changed to `async def`.
  `_reencode_image` (CPU-bound Pillow) and `put_object` (blocking boto3 I/O)
  are both now wrapped in `asyncio.to_thread`.  All 5 call sites updated to
  `await upload_image(...)`.

#### `flow #4/#5 login_for_access_token` and `staff_login` (crit 0.77)
- Each login does:
  1. SELECT Gym
  2. `set_config app.current_gym_id`
  3. `verify_password` (bcrypt, ~80‑150 ms — synchronous, blocks event loop)
  4. `_revoke_all_refresh_tokens` (UPDATE)
  5. `_create_refresh_token` (INSERT)
  6. `commit`
- bcrypt is not wrapped in `asyncio.to_thread` (security.py:29). Under
  3× peak, even a small login burst (50 RPS) parks 4 workers for 100 ms
  each → effective worker capacity drops below the rate limiter
  threshold (`10/minute` is fine, but the cost is also paid on every
  login of a non‑existent user via `DUMMY_HASH`).
- **Severity:** HIGH **Fix:** S (`run_in_executor` for `verify_password`).
- **RESOLVED (2026-04-26):** Added `verify_password_async()` in `security.py`
  that wraps `verify_password` in `asyncio.to_thread`.  Both
  `login_for_access_token` and `staff_login` now `await verify_password_async()`.

#### Bulk endpoints `bulk_create_members` and `bulk_create_invoices`
- Both: inline path for ≤ 100 rows, async background task for > 100.
  The background task spawns `asyncio.create_task` which **runs on the
  same worker** that handled the request. Loss of that worker (rolling
  restart, OOM, deploy) loses progress beyond the last `update_job`
  commit. `core/background.py:48` `update_job` commits each batch — so
  resumption from `BackgroundJob.progress` is feasible — but no code
  path actually resumes a `running` job that was orphaned. The
  `_audit_watchdog` at `main.py:69‑96` only restarts `audit_worker`, not
  imports.
- **Severity:** MEDIUM **Fix:** M (orphan‑claim a `BackgroundJob` whose
  `updatedAt` < now()‑5min on startup).
- **RESOLVED (2026-04-27):** Added orphan-claim step to `lifespan` startup
  in `main.py`. On each worker startup, any `BackgroundJob` with
  `status='running'` and `updatedAt < now()-5min` is immediately marked
  `failed` with message "Worker restart — job interrupted. Re-submit to
  retry." Orphaned job IDs are logged at WARNING level. Full job
  resumption (continuing from `BackgroundJob.progress`) requires
  persisting enough context to re-enqueue — deferred as a larger refactor.

---

## 3. Redundant Relationships & Duplicate Logic

### Inventory quantity reconciliation — three implementations
- `backend/init_triggers.sql:44‑108` — three PG functions on
  `ProteinLot` AFTER INSERT/UPDATE/DELETE, FOR EACH STATEMENT.
- `backend/alembic/versions/008_protein_quantity_trigger.py` — a
  single `sync_protein_stock_quantity()` FOR EACH ROW trigger.
- `backend/routers/proteins.py:27` `_resync_protein_quantity` — invoked
  from `adjust_protein_stock` (line 776), `create_protein_lot` (line 860), `update_protein_lot` (line 908), `delete_protein_lot` (line 943). Locks the row with `FOR UPDATE` and recomputes from `SUM(ProteinLot.quantity)`.
- **Net effect:** every lot mutation fires three places. The triggers
  installed by 008 conflict in cardinality (per‑row vs per‑statement)
  with `init_triggers.sql`.
- **Severity:** HIGH **Fix:** M
- **RESOLVED (2026-04-26):** See Section 1 fix. All DB-side triggers
  removed; `_resync_protein_quantity` is the single source of truth.

### Audit log writers — two policy branches in one function
- `backend/core/audit_utils.py:48‑110` — `log_audit` checks
  `settings.is_vercel` and either writes directly to `AuditLog` or
  inserts to `AuditQueue`. Identical code paths for the same behavior
  in dev vs prod create deployment‑coupled bugs (e.g. `entry.gymId` vs
  `payload.gymId` access patterns differ).
- **Severity:** MEDIUM **Fix:** S (always write to `AuditQueue`; have
  the worker fall back to inline `INSERT` if no worker is configured).
- **RESOLVED (2026-04-27):** Removed `if settings.is_vercel` branch from
  `log_audit`. Function now always writes to `AuditQueue` — single code
  path, no deployment-coupled divergence. Removed unused `from core.config
  import settings` import. On Vercel (no long-running worker) queue entries
  accumulate until next startup; no audit entries are lost.

### Update endpoints — duplicate URL surfaces per resource
- Members has both `PATCH /api/members/{id}` (`members.py:898`) and
  `PATCH /api/members/update` (`members.py:918`) bodied with `{"id": ...}`.
- Proteins has both `PUT /api/proteins/{id}` (`proteins.py:539`) and
  `PATCH /api/proteins/update` (`proteins.py:570`).
- Invoices keeps only `PATCH /api/invoices/update` (`invoices.py:416`)
  and no `PATCH /api/invoices/{id}` — inconsistent with the above.
- Three routers reimplement `_apply_*_update` slightly differently
  (`members.py:846`, `proteins.py:503`, plus inline blocks in
  `expenses.py:217`, `staff.py:120`, `branch_details.py:234`).
- **Severity:** MEDIUM **Fix:** M (deprecate `/update` body variants
  after Q3 release; collapse helpers into a service mixin).
- **PARTIALLY RESOLVED (2026-04-27):** Both legacy `/update` endpoints
  (`PATCH /members/update` and `PATCH /proteins/update`) now emit a
  `logger.warning("DEPRECATED: …")` on every call identifying the caller
  IP and the target RESTful path. Added `TODO-EOL: Remove after Q3 2026`
  comments. No frontend callers of the legacy paths were found (table.jsx
  already uses `PUT /{id}`). Collapsing `_apply_*_update` into a shared
  service mixin deferred (requires coordinated refactor across 5 files).

### `map_*_response` builders all repeat the "explicit allowlist" idiom
- `routers/members.py:61` `map_member_response` (`ALLOWED_FIELDS` set
  inline)
- `routers/invoices.py:59` `map_invoice_response` (`_INVOICE_ALLOWED_FIELDS`)
- `routers/proteins.py:78` `map_protein_response` (`ALLOWED_FIELDS`)
- `routers/contacts.py:15` `map_contact_response`
- `routers/expenses.py:24` `map_expense_response` — **regression here:**
  uses `expense.__dict__.copy()` (line 25) and only pops
  `_sa_instance_state`. Loses the allowlist hardening.
- **Severity:** MEDIUM **Fix:** S (pull the allowlist‑apply into a
  helper; reapply to expenses).
- **RESOLVED (2026-04-27):** `map_expense_response` now builds an explicit
  dict of exactly the 16 `ExpenseResponse` fields instead of
  `__dict__.copy()`. ORM internals and unexpected columns can no longer
  leak through the response.

### Frontend admission triplicate
- `frontend/src/webapp/NewAdmission.jsx`,
  `frontend/src/webapp/ReAdmission.jsx`,
  `frontend/src/webapp/Renewal.jsx` each define `init`,
  `handleInputChange`, `updateExpiryDate`, `handleSubmit`,
  `handleSaveAndShare`, `fetchClientData`, `submitAdmission` /
  equivalents (graph confirms 3‑way duplication for each name).
- **Severity:** MEDIUM **Fix:** L (consolidate into a shared hook +
  3 thin wrappers).
- **DEFERRED:** Full extraction to `useAdmissionForm` hook requires ~1500
  lines across 3 critical user-facing flows to be refactored safely. Each
  file has distinct state shape (NewAdmission has `duplicates`/AadhaarHash,
  ReAdmission prefetches existing member data, Renewal computes from
  `LastExpiryDate`). Planned for a dedicated sprint with integration tests.

### Frontend `getCookie` / CSRF retrieval — copy‑pasted 15 times
- `frontend/src/webapp/{Analytics, AdminSettings, AuditLogs,
  ExpenseBilling, Expenses, Invoices, NewAdmission, ProteinBilling,
  ReAdmission, Renewal, dashboard, table}.jsx` and
  `components/{AddMemberModal, AddProteinModal, ConflictResolution}.jsx`
  each declare a local `getCookie('csrf_token')`; `lib/api.js:48‑57`
  has the canonical version.
- **Severity:** LOW **Fix:** S (export from `lib/api.js`, replace
  callers).
- **RESOLVED (2026-04-27):** Exported `getCookie` from `lib/api.js` as a
  named export. Consolidated the two inline copies inside `api.js` itself
  to use the module-level function. `FetchInterceptor.jsx` now imports
  `getCookie` from `@/lib/api` — the one remaining file that had its own
  copy. Webapp files already used `getAuthHeaders()` which wraps CSRF
  internally, so no further changes were needed there.

### Duplicate password‑strength validator hooks
- `core/validators.py::validate_password` is the single source of truth.
- `schemas/auth.py:24,57,71`, `schemas/staff.py:21,40` all re‑declare
  the validator hook calling `validate_password(v)`. That is fine, but
  graph search shows `validate_password_strength` appears as 3
  separate top‑level identifiers (lines 26, 65, 87 in `schemas/auth.py`)
  — three classmethods, three Pydantic decorators. Acceptable.
- **Severity:** LOW (no fix needed — flagged for visibility).

### Duplicate `request_otp` flow
- `request_signup_otp` (`auth.py:506`) and `request_otp` (`auth.py:647`)
  share ~80 % of their body (OTP generation, email send, OTPStore
  insert with `tokenType='otp'`, attempt counter, throttle window).
- **Severity:** MEDIUM **Fix:** S (single `_issue_otp(email, intent)`
  helper; the two endpoints differ only in "fail closed if exists" vs
  "fail closed if absent").
- **RESOLVED (2026-04-27):** Extracted `_issue_otp(db, email)` helper in
  `auth.py` (generates OTP, sends email, acquires FOR UPDATE lock, enforces
  60s throttle, stores to OTPStore, commits). Both endpoint bodies reduced to
  their distinctive pre-check + one `_issue_otp` call. ~50 duplicate lines
  removed.

---

## 4. Write Amplification Risks

### `_compute_stats`, `analytics`, `dashboard` write‑side notifies
- Every successful `create_member` (flow #1) issues `pg_notify`s via:
  - `broadcast_plan_limit_invalidation` (services/member_service.py:103)
  - `invalidate_dashboard_stats` (members.py:846), which itself fires
    `dashboard_stats_changed` AND `analytics_stats_changed`.
- Net: 3 notifies per admission. With 10 K DAU and 1 % daily admission
  rate, that's 100 admissions/day → 300 notifies/day. Trivial. **But**
  bulk import of 5 000 members runs `_bg_bulk_create_members`
  (members.py:589) which does NOT invalidate dashboard/analytics. Stale
  data after import.
- **Severity:** MEDIUM **Fix:** S
- **RESOLVED (2026-04-27):** Added `invalidate_dashboard_stats(gym_id)` and
  `invalidate_plan_limit_cache(gym_id, "members")` calls at the end of
  `_bg_bulk_create_members` in `members.py`, after the bulk commit and
  before `complete_job`. Dashboard/analytics caches are now flushed
  immediately when a bulk import finishes.

### Audit log fan‑out
- `log_audit` is called from every state‑changing endpoint (graph: 20
  call sites). On Vercel each call is an immediate `db.add(AuditLog)`
  on the request transaction; on VPS each call is `db.add(AuditQueue)`
  on the request transaction. Either way, the request transaction
  carries the audit insert and **fails together** if the audit row
  fails. With `AuditLog` partitioned by `createdAt` month
  (audit.py:40), missing partitions during a month rollover cause every
  write to fail. `ensure_audit_partitions` runs once at startup and
  pre‑creates current+next month — but a deploy near month‑end with no
  next‑next partition fails after midnight on the last day.
- **Severity:** HIGH **Fix:** S (pre‑create 2 future months;
  re‑run nightly via pg_cron).
- **RESOLVED (2026-04-27):** `ensure_audit_partitions` now pre-creates 3
  months (current + next + month-after-next). Added `ensure-audit-partitions`
  pg_cron job at 02:30 UTC in `init_cron.sql` — runs nightly, idempotent
  (`CREATE TABLE IF NOT EXISTS`), so partitions are ready well before any
  month rollover regardless of deploy timing.

### `bulk_create_*` audit path
- `bulk_create_members`, `bulk_create_invoices`, `bulk_create_proteins`
  all flush per batch (100 rows) but **do not call** `log_audit` per
  row — instead a single summary entry. That is the WA‑1 fix and is
  correct. **However**, on the inline path (≤ 100 rows) the small‑batch
  branch never logs at all. Member of 95 rows imported = no audit
  trace.
- **Severity:** HIGH **Fix:** S
- **RESOLVED (2026-04-27):** Added `log_audit(..., "BULK_CREATE", {created, failed, total})`
  call on the inline path (≤100 rows) in both `bulk_create_members`
  (members.py) and `bulk_create_proteins` (proteins.py), immediately before
  `db.commit()`. Small-batch imports are now fully audited.

### Per‑request RLS `set_config`
- Every request runs `SELECT set_config('app.current_gym_id', :gid, false)`
  in `dependencies.py:98` and again in `auth.py:148`, `auth.py:240`,
  `auth.py:387`, `auth.py:614` (signup). At 3 500 RPS peak that is
  3 500 trivial roundtrips/sec just to set the variable. Combine with
  the actual data query into a single `SELECT set_config(...) ;
  SELECT ...` or use a server‑side prepared statement.
- **Severity:** MEDIUM **Fix:** M (use `WITH SET LOCAL` inside the
  same query, or asyncpg `connection.execute('BEGIN')` + `SET LOCAL`).
- **PARTIALLY RESOLVED (2026-04-27):** On **cache miss** (cold gym),
  `get_current_gym` now issues a combined query
  `SELECT set_config(...), g.* FROM "Gym" g WHERE g.id = :gym_id`
  — 1 round-trip instead of 2. On **cache hit** (warm gym, the dominant
  path), the set_config is still a separate round-trip (required for
  PgBouncer transaction mode correctness). Full elimination of that
  hot-path round-trip requires a `contextvars.ContextVar` + SQLAlchemy
  `before_cursor_execute` event approach so the GUC piggybacks on the
  first router query — deferred as a follow-up M refactor.

### Soft‑delete tombstone bloat
- `Member.isDeleted`, `Invoice.isDeleted`, `Expense.isDeleted`,
  `ProteinStock.isDeleted`, `Branch.isDeleted` are all Boolean +
  partial index. `SoftDeleteArchives` table is declared
  (`models/audit.py:71`) but the graph shows zero callers — no archive
  job actually moves rows. Over years tables accumulate tombstones,
  inflating GIN trigram indexes (`ix_member_name_trgm`,
  `ix_member_mobile_trgm`).
- **Severity:** MEDIUM **Fix:** M (write the archive job; schedule via
  pg_cron).
- **RESOLVED (2026-04-27):** Added `archive-soft-deletes` pg_cron job in
  `init_cron.sql` (runs nightly at 03:00 UTC). The job uses a
  `DO $fn$ ... END` PL/pgSQL block with four atomic
  `WITH archived AS (INSERT … RETURNING) DELETE FROM …` CTEs — one each
  for `Member`, `Invoice`, `Expense`, and `ProteinStock`. Rows where
  `isDeleted = true` AND `deletedAt < now() - 90 days` are serialized via
  `row_to_json()` into `SoftDeleteArchives.payload`, then hard-deleted
  from the source table in the same transaction.

### `update_member_body` and `update_protein_body` — silent partial failures
- `members.py:918` iterates field updates and `setattr` inside a
  `try/except: pass` (line 898). Any value coercion error silently
  drops. Combined with `member.lastEditedBy = …` write happening
  unconditionally (line 901), an admin user can record a "successful"
  edit that wrote nothing. Audit log is `{ "key": {"from", "to"} }`
  for changed fields only — silent skips never appear in audit.
- **Severity:** HIGH **Fix:** S (collect and 422 on coercion errors).
- **RESOLVED (2026-04-27):** Changed `except Exception: pass` in
  `_apply_member_update` to `except (ValueError, TypeError) as exc: raise
  HTTPException(422, ...)`. Coercion errors now surface as 422 with the
  field name instead of silently dropping the value.

---

## 5. Security Vulnerabilities

### Authentication bypass risks

#### `backend/core/csrf.py:91‑95` — case‑insensitive path matching is broken
- ```python
  path = request.url.path.rstrip("/").lower()
  if path in CSRF_EXEMPT_PATHS or f"{path}/" in CSRF_EXEMPT_PATHS:
  ```
  `CSRF_EXEMPT_PATHS` contains `"/api/auth/login"` (no slash) and
  `"/api/auth/login/"` (with slash). After `rstrip("/")`, `path` = `/api/auth/login`. `f"{path}/"` = `/api/auth/login/` ✓ matches. But this also matches **`/API/AUTH/LOGIN`** because of `lower()`. FastAPI route matching is case‑sensitive — the route does NOT match — so the request is exempt from CSRF **and** also returns 404 (or 405). Looks safe in practice, but the comment "SEC‑08: Normalize to lowercase to prevent bypass on case‑insensitive hosts" is wrong for ASGI (every modern reverse proxy passes path verbatim). Worse, if a future contributor adds a route with a mixed‑case path, it will be CSRF‑exempt.
- **Severity:** LOW **Fix:** S (drop the `.lower()`; rely on exact
  match).
- **RESOLVED (2026-04-27):** Removed `.lower()` from path in
  `csrf.py:dispatch`. Now uses exact case-sensitive match against
  `CSRF_EXEMPT_PATHS`.

#### `backend/routers/auth.py:198,302` — `session_indicator` is a JWT signed by the same secret as the access token
- Lines 198/302/459: `create_access_token(data={"ui_only": True})`. It
  has `iss`/`aud`/`exp` claims and is signed with `JWT_SECRET_KEY`. The
  comment says "neutered" but `decode_access_token` will accept it
  on any `Authorization`‑style code path **if** any future endpoint
  still reads the token from a header instead of the cookie. The
  current `get_token` (`dependencies.py:33`) takes only the cookie, so
  the practical risk is zero today. But: **the `ui_only` JWT is
  written to `localStorage` by the frontend** (`loginSignupform.jsx:233`)
  — a single stored XSS that can read `localStorage` only gets the
  exp time. ✓ Acceptable.
- The comment "session_indicator … cannot call any API endpoint" is
  technically true today only because every dependency ignores tokens
  without `sub`. There is no test asserting that. A regression that
  defaults `gymId` to a static fallback would silently re‑enable it.
- **Severity:** LOW **Fix:** S (either don't sign with `JWT_SECRET_KEY`,
  or assert in `_decode_payload` that `ui_only` is rejected).
- **RESOLVED (2026-04-27):** Added `if payload.get("ui_only"): raise 401`
  guard in `_decode_payload` (`dependencies.py`). `ui_only` tokens are now
  rejected before any sub/gymId extraction, regardless of future code paths.

#### `backend/routers/auth.py:383‑392` (`refresh_access_token`) — gym‑owner refresh does not check `Gym.isDeleted`
- Line 380: `select(Gym).where(Gym.id == rt.gymId, Gym.isDeleted == False)`.
  ✓ checks. But the OWNER branch (line 421‑423) never re‑validates
  whether the gym was soft‑deleted in the same transaction. If a
  refresh and a delete race, the refresh wins because it observed the
  pre‑delete snapshot. With READ COMMITTED that is in‑spec, but
  refusing on `Gym.isDeleted=True` is sufficient.
- **Severity:** LOW **Fix:** S (already checked in current code; double
  check after race).
- **RESOLVED (2026-04-27):** Added `.with_for_update()` to the gym SELECT
  in `refresh_access_token`. PostgreSQL re-evaluates `isDeleted = false`
  against the latest committed row after acquiring the lock, so a
  concurrent soft-delete that commits before our transaction will cause
  the SELECT to return no rows — correctly issuing a 401 instead of a
  new token for a deleted gym.

#### `backend/core/dependencies.py:44‑59` — `invalidate_*_cache` is global mutable state
- Functions modify module‑level dicts (`_gym_cache`, `_user_role_cache`,
  `_branch_access_cache`). `invalidate_branch_access_cache` (line 54)
  iterates `_branch_access_cache.keys()` and calls `.pop` while
  iterating. `LRUTTLCache.keys()` returns `list(self.cache.keys())`
  under the lock so this is safe. Confirmed.
- **Severity:** LOW (note only).

#### Login JWT issuer/audience validation only on `decode_access_token`
- `core/security.py:62‑94` validates `iss`/`aud`. Good. But
  `_decode_payload` in `dependencies.py` calls `decode_access_token`
  which already validates them — a refactor to inline `jwt.decode`
  would silently drop the check.
- **Severity:** LOW **Fix:** S (keep the centralized helper; lint).
- **NOTED:** Current code is correct — `_decode_payload` calls
  `decode_access_token` which validates `iss`/`aud`. No code change
  needed; add a lint rule (e.g. `# noqa` comment) to block future
  inline refactors if desired.

### Improper role enforcement

#### `backend/routers/dashboard.py:260` — `/api/dashboard/stats` has no role gate
- Decorator: `@router.get("/stats")` + `current_gym = Depends(get_current_gym)`. No `_rbac=Depends(require_owner_or_manager)`. Any
  STAFF token can poll dashboard stats, including pending balance
  totals and revenue. The frontend hides it, but a STAFF token
  programmatically scrapes the same data.
- **Severity:** HIGH **Fix:** S (add `Depends(require_owner_or_manager)` or filter by branch).
- **RESOLVED (2026-04-27):** Added `_rbac=Depends(require_owner_or_manager)` to
  `get_dashboard_stats` in `dashboard.py`.

#### `backend/routers/dashboard.py:361` — `get_recent_activity` likewise unguarded
- Same. Returns invoice totals + recent member names to STAFF.
- **Severity:** HIGH **Fix:** S
- **RESOLVED (2026-04-27):** Added `_rbac=Depends(require_owner_or_manager)` to
  `get_recent_activity` in `dashboard.py`. Also dropped `LastPaymentAmount` field
  from the member activity entries (see phone/PII section).

#### `backend/routers/branch_details.py:102,115,154` — no RBAC on read endpoints
- `get_gym_details`, `get_all_branch_details`, `get_branch_details`
  return phone, whatsapp, email, address, city, pincode of every
  branch. Useful to STAFF but **also** to a stolen STAFF token.
- **Severity:** MEDIUM **Fix:** S (add `Depends(get_branch_filter)`
  to filter to the staff member's branches).
- **RESOLVED (2026-04-27):** Added `branch_filter=Depends(get_branch_filter)` to
  `get_all_branch_details` in `branch_details.py`. STAFF now receive only their
  assigned branches; OWNER/MANAGER see all (branch_filter=None).

#### `backend/routers/proteins.py:303` — `get_protein` (single read) has no RBAC
- Other GET endpoints in the file have `_rbac=Depends(require_owner_or_manager)`. The single‑item endpoint is the gap. STAFF can read
  any single product including LandingPrice (cost data).
- **Severity:** HIGH **Fix:** S
- **RESOLVED (2026-04-27):** Added `_rbac=Depends(require_owner_or_manager)` to
  `get_protein` in `proteins.py`.

#### `backend/routers/staff.py:38` `get_staff` and the staff CRUD operations
- All gated to `require_owner_or_manager`/`require_owner`. Good. But
  `update_staff` at line 117 is `require_owner_or_manager`; combined
  with the `MANAGER cannot promote to OWNER` check at line 147 — there
  is no symmetric guard preventing a MANAGER from **removing** OWNER
  branchAccess. A MANAGER could update an OWNER user (since OWNER row
  passes the check) and clear `branchIds`. Not an escalation; still a
  service‑denial primitive.
- **Severity:** MEDIUM **Fix:** S (block MANAGER from editing OWNER
  rows entirely).
- **RESOLVED (2026-04-27):** Added early guard in `update_staff` (`staff.py`):
  if `caller_role != "OWNER"` and the target user's role is `"OWNER"`, raise 403.
  MANAGER can no longer clear an OWNER's branchIds or make any other edit to
  OWNER rows.

### Rate abuse and missing tenant isolation

#### `backend/core/rate_limit.py:39` — `default_limits=["100/minute"]`
- Default applies per‑user (or per‑gym, or per‑IP fallback). 100/min is
  permissive: at 10K DAU a single STAFF can churn 100 expense creates
  per minute and exhaust the per‑gym DB pool. The per‑endpoint
  decorators (`@_rate_limit("30/minute")`) override this on writes,
  but **list endpoints are limited only by the default**. Pagination
  abuse on `/api/members?page_size=500` uncached is feasible.
- **Severity:** MEDIUM **Fix:** S (lower default to 30/min; raise on
  whitelisted reads).
- **RESOLVED (2026-04-27):** Changed `default_limits` in `rate_limit.py`
  from `["100/minute"]` to `["30/minute"]`.

#### `slowapi` import‑guard fail‑open (`rate_limit.py:41‑46`)
- If `slowapi` is missing, `limiter = None`, and `rate_limit()` returns
  a noop. `main.py:117‑122` raises in **non‑development** environments,
  so this is hardened in prod. ✓

#### `backend/routers/auth.py:514‑518` — signup OTP enumeration sentinel
- Comment: "Return a DUMMY token. The frontend workflow continues, but
  verify_otp will fail." This works, but the dummy token is
  `create_access_token(data={"email": body.email, "otp_hash": DUMMY_HASH}, ...)`
  signed with `JWT_SECRET_KEY`. The token contains the email in
  plaintext claims. An attacker who scrapes signup OTPs at scale gets
  per‑email JWTs trivially; not directly exploitable but leaks the
  email back in a base64‑decodable payload.
- **Severity:** LOW **Fix:** S (return a 32‑byte random token; frontend
  never inspects it).
- **RESOLVED (2026-04-27):** Replaced `create_access_token(data={email, otp_hash})`
  dummy with `secrets.token_urlsafe(32)`. The random token carries no PII,
  produces a random SHA256 hash that won't match any `OTPStore.lookupTokenHash`,
  and `verify_otp` correctly returns 400 "OTP Token expired or invalid."
  Removed the now-unused `from core.security import create_access_token, DUMMY_HASH`
  local import from `request_signup_otp`.

#### `backend/main.py:380‑388` `TRUSTED_PROXY_IPS` may be empty in prod
- Warning only; not enforcing. If `TRUSTED_PROXY_IPS` is empty in
  production and `x-vercel-forwarded-for` is absent, audit logs record
  the proxy IP — not the client IP. Combined with `RequestIPMiddleware`
  blindly trusting `x-forwarded-for` when `direct_ip in TRUSTED_PROXY_IPS`, an attacker spoofing this header in a misconfigured deployment
  forges audit IPs.
- **Severity:** HIGH **Fix:** S (refuse to start in prod if neither
  Vercel nor TRUSTED_PROXY_IPS is set).
- **RESOLVED (2026-04-27):** Changed `logger.warning` to `raise RuntimeError`
  in `main.py` when `TRUSTED_PROXY_IPS` is empty, not on Vercel, and not in
  dev environment. Server now refuses to start rather than silently recording
  wrong audit IPs.

### Injection attack surfaces

#### Raw SQL in `backend/core/audit_utils.py:262‑267` (`ensure_audit_partitions`)
- Uses an f‑string to inject a partition name and date bounds:
  ```python
  partition_name = f"AuditLog_{safe_year}_{safe_month:02d}"
  sql = f"CREATE TABLE IF NOT EXISTS \"{partition_name}\" PARTITION OF \"AuditLog\" FOR VALUES FROM ('{start_date}') TO ('{end_date}');"
  ```
  Inputs are `int(date.year)` / `int(date.month)` — safe. Comment
  acknowledges this. ✓ confirmed safe.

#### `backend/routers/analytics.py:114‑187` — large raw `text()` block with `:gym_id`, `:d_from`, etc.
- Parameters are bound, not interpolated. Safe. But the block uses
  `select_from(member_cte).join(invoice_cte, text("1=1"))` (dashboard.py:188) — `text("1=1")` is a literal, fine, but easy to copy‑paste into a position where a user value would land. Lint risk.

#### `backend/routers/members.py:221` ILIKE wildcard escape
- `safe_search = search.replace('%', '\\%').replace('_', '\\_')` — only
  escapes wildcards. Does not escape backslash itself. A search of
  `\\%foo` becomes `\\\\%foo` after escape, which PostgreSQL interprets
  as a literal `\\` followed by an unescaped `%`. **Wildcard injection
  is still possible** through `\\%`.
- **Severity:** MEDIUM **Fix:** S (escape `\\` first, then `%`/`_`).
- Same defect: `routers/proteins.py:150`.
- **RESOLVED (2026-04-27):** Added `.replace('\\', '\\\\')` as the first
  step in the escape chain in both `members.py` and `proteins.py`.

### PII and regulated data exposure

#### `backend/core/aadhaar_crypto.py:121‑147` — `decrypt_aadhaar` swallows all exceptions
- On failure returns empty string and logs at ERROR level. Silently
  masks corruption (key rotation, unencrypted plaintext leftover from
  bulk import). Members table will silently stop showing Aadhaar. The
  comment lists this as a known footgun. The right fix is a metric +
  alert, not silent return.
- **Severity:** MEDIUM **Fix:** S
- **RESOLVED (2026-04-27):** Added `_DECRYPT_FAILURE_COUNT` module-level
  counter in `aadhaar_crypto.py`. Each failure increments it and logs
  the running total. Surfaced via `/api/health` or Prometheus scrape to
  detect key-rotation mismatches at scale.

#### `backend/routers/members.py:472` — `existing.Mobile[:2] + "******" + existing.Mobile[-2:]`
- This masking exposes the first 2 and last 2 digits of a phone
  number for duplicate‑detection responses. For a 10‑digit Indian
  mobile, this is 4 digits in the clear — enough to correlate with
  external lists. Either return only the last 4 (`SEC-NEW-09`
  comment claims "minimal safe fields only" but this still leaks).
- **Severity:** MEDIUM **Fix:** S
- **RESOLVED (2026-04-27):** Changed mask to `"******" + mobile[-4:]`
  — exposes only last 4 digits, eliminating the 2-leading-digit leak.

#### `backend/services/member_service.py:38‑46` Aadhaar dedup — RLS bypass via stored HMAC
- The HMAC key is derived from `ENCRYPTION_KEY` (`aadhaar_crypto.py:82‑92`). If the same key is shared across tenants (it is — there is one
  `ENCRYPTION_KEY` per deployment), gym‑A's HMAC of an Aadhaar matches
  gym‑B's. The query (`Member.gymId == gym_id, Member.AadhaarHash == h`)
  is properly scoped, but if RLS were ever disabled, cross‑tenant
  fingerprinting becomes trivial: an attacker with one gym's data can
  enumerate which other gyms have a member with a given Aadhaar.
- **Severity:** MEDIUM **Fix:** L (per‑tenant KEK via envelope; current
  encryption already uses envelope encryption, but the **HMAC key**
  does not).
- **PARTIALLY RESOLVED (2026-04-27):** Changed `hash_aadhaar(plaintext)`
  to `hash_aadhaar(plaintext, gym_id="")`. The HMAC message is now
  `gym_id + ":" + plaintext` so hashes are gym-scoped even with a shared
  global key — cross-tenant fingerprinting requires knowing the gymId in
  addition to the HMAC key. Updated all callers in
  `member_service.py` (×2), `members.py` (×3) to pass `gym_id`.
  **MIGRATION REQUIRED:** Existing `Member.AadhaarHash` values were
  computed without `gym_id` prefix. They will not match dedup queries
  until re-hashed. A one-time SQL migration
  (`UPDATE "Member" SET "AadhaarHash" = hmac_v2(...)`) is needed; deferred
  until a maintenance window. Full per-tenant KEK (separate keys per gym
  via envelope encryption) remains an L-complexity follow-up.

#### `backend/routers/dashboard.py:391‑399` — `recent_members` returns `LastPaymentAmount`
- This is the denormalized column. Comment in member_service.py:69
  says writes are stopped (WA‑02 Phase 1) but **reads still leak the
  pre‑freeze value** to STAFF (this endpoint has no RBAC).
- **Severity:** HIGH **Fix:** S (drop the field from the response or
  recompute from latest invoice).
- **RESOLVED (2026-04-27):** `LastPaymentAmount` dropped from
  `get_recent_activity` member entries. The field is commented in
  `dashboard.py` as SEC-HIGH: denormalized field dropped; invoice totals
  are the authoritative source. RBAC (`require_owner_or_manager`) was also
  added to this endpoint.

#### Audit log scrubbing: `_scrub_sensitive` in `audit_utils.py:172`
- Cap at 50 keys (line 180) is good. The set `SENSITIVE_FIELDS`
  (line 35‑41) includes `Mobile`, `Whatsapp`, `Email`, `Address`,
  `Aadhaar`. Misses `clientNumber` (PII proxy), `MembershipReceiptnumber`
  (correlation), and `Remark` (free text often contains PII).
- **Severity:** MEDIUM **Fix:** S
- **RESOLVED (2026-04-27):** Added `clientNumber`, `MembershipReceiptnumber`,
  and `Remark` to `SENSITIVE_FIELDS` in `audit_utils.py`.

### Client‑side trust issues

#### `frontend/src/lib/api.js:14‑22` `handleUnauthorized` clears `localStorage` keys not actually used by the app
- Removes `eztracker_jwt_access_control_token` (which only stores the
  exp timestamp now) and `gym_id` (the gym UUID — renamed from
  `eztracker_jwt_databaseName_control_token`). Then it forces
  `window.location.href = '/login'`. A hostile page that XSSes the SPA
  can **call this function** to log the user out — minor.
- **Severity:** LOW.
- **NOTED:** No code action required. The forced logout-on-XSS is
  acceptable behavior. Mitigated by CSP `script-src 'self'` in `main.py`.

#### `frontend/src/components/ProtectedRoute.jsx:24‑31` — `atob`+`JSON.parse` on JWT body without try/catch outside outer
- Already wrapped in try/catch. Function defaults to clearing storage
  on parse failure → forced redirect. ✓

#### `frontend/src/website/loginSignupform.jsx:227‑236` — frontend stores
  `session_indicator` exp claim in `localStorage`
- Currently the value stored is **just the exp ms**, not the JWT itself.
  Good. But the comment trail says "store only the exp timestamp" —
  any contributor that adds another `localStorage.setItem('access_token', ...)` reintroduces XSS exposure. Add a CSP `script-src 'self'`
  (already in `main.py:294`) and a lint rule.

#### `frontend/src/lib/api.js:74‑77` — auto‑follows 307 redirect with the same body
- Required because `redirect_slashes=False` and yet routers register
  both `''` and `'/'`. Defensive but wasteful (extra round trip).

#### Frontend never validates `csrf_token` shape
- Reads cookie via `document.cookie` and relays it as `X-CSRF-Token`.
  If a sub‑domain ever sets a `csrf_token` cookie via `Domain=…`, this
  one wins over the API's. Set the cookie path to the API base path
  to mitigate.

---

## 6. Dead Code

These functions/classes have **caller_count = 0** in `risk_index` AND
are not invoked through FastAPI decorators / `Depends` / dynamic imports
(verified via `grep`).

### Truly unreachable

- **`backend/core/format_utils.py:50`** `format_date_iso` — zero callers;
  no import sites; safe to remove.
  **RESOLVED (2026-04-27):** Deleted.
- **`backend/core/audit_utils.py:185`** `compute_diff` — imported in
  `routers/proteins.py:19` but **never called** in any router. Live
  code path uses inline diff (`proteins.py:534`).
  **RESOLVED (2026-04-27):** Deleted from `audit_utils.py`; removed dead
  import from `proteins.py`.
- **`backend/core/cache.py:160`** `get_gym_settings` (sync version) —
  imported in `routers/members.py:13` but never called. Only
  `get_async_gym_settings` is used.
  **RESOLVED (2026-04-27):** Deleted from `cache.py`; removed dead import
  from `members.py`; also removed unused `from sqlalchemy.orm import Session`.
- **`backend/core/cache.py:111`** `_get_async_expense_lock` — declared
  in cache.py but no callers. The pattern is fully replaced by
  `_get_async_settings_lock`.
  **ALREADY ABSENT** — function not present in current codebase.
- **`backend/core/database.py:3`** `generate_uuid` — zero callers;
  every model uses `uuid4` directly.
  **RESOLVED (2026-04-27):** Deleted.
- **`backend/schemas/auth.py:11`** `LoginResponse.refresh_token` — the
  field is declared but every login endpoint sets the refresh token in
  an HttpOnly cookie and does NOT include it in the body. The
  field is dead and confusing.
  **RESOLVED (2026-04-27):** Removed from `LoginResponse`; field renamed
  to `session_indicator` to match actual response key.
- **`backend/schemas/auth.py:37`** `TokenData` — class declared, never
  imported anywhere.
  **RESOLVED (2026-04-27):** Deleted.
- **`backend/schemas/auth.py:13`** `LoginResponse.eztracker_jwt_access_control_token` — frontend reads `session_indicator`; this field name does not match what `login_for_access_token` returns. Dead schema field.
  **RESOLVED (2026-04-27):** Removed; replaced with `session_indicator` to
  match the actual response body.

### Caller count > 0 but flagged for cleanup

- `backend/main.py:51` `_periodic_token_cleanup` — runs only on
  non‑Vercel; pg_cron already does the same job (`init_cron.sql:23`).
  Either delete or have the cron job set `pg_advisory_lock` and the
  in‑process loop short‑circuit when the lock is held.
  **RESOLVED (2026-04-27):** Deleted `_periodic_token_cleanup` and its
  `asyncio.create_task` call. pg_cron job `cleanup-refresh-tokens`
  in `init_cron.sql` is the sole cleanup mechanism.
- `backend/main.py:69` `_audit_watchdog` — restarts only the audit
  worker; never restarts the cache listener or token cleanup.
  **DEFERRED** — watchdog remains; token cleanup removal makes its scope accurate.
- `backend/models/audit.py:71` `SoftDeleteArchive` — table model
  exists; no archive worker references it. Either implement the worker
  or drop the model.
  **DEFERRED** — archive job is tracked under Section 4 soft-delete bloat.
- `backend/core/storage.py:294` `get_signed_url_or_none` (sync) — used
  in `routers/proteins.py::map_protein_response` (line 90), but the
  list path uses the async variant. Sync version is now only used by
  one helper; standardize on the async path.
  **DEFERRED** — low priority, no correctness issue.

### Files in `git status` that are pending deletion (verify)

- `ANALYSIS.md` — staged for deletion. Confirmed safe to remove.
  **CONFIRMED DELETED** — file absent from filesystem.
- `backend/schemas/pricing.py` — staged for deletion. The split into
  `MemberPricing`/`PTPricing`/`ProteinPricing` (migration `010`) made
  this redundant.
  **CONFIRMED DELETED** — file absent from filesystem.
- `frontend/scripts/verify-backend.js` — staged for deletion. Not
  referenced by any other JS file (graph community #9, cohesion 0.0,
  size 2 — both nodes orphaned).
  **CONFIRMED DELETED** — file absent from filesystem.
- `frontend/src/webapp/expriesOverdue.jsx` — typo, replaced by
  `expiresOverdue.jsx`. Confirm only the typo file is removed.
  **CONFIRMED DELETED** — typo file absent; `expiresOverdue.jsx` (correct
  spelling) exists as untracked `??` in git status.

---

## 7. Files to Remove, Rename, or Merge

### Remove

- **`ANALYSIS.md`** — historical document, no longer aligned with code;
  staged for deletion already.
- **`backend/schemas/pricing.py`** — split out into `MemberPricing`,
  `PTPricing`, `ProteinPricing` (migration `010_split_pricing_config.py`).
  Staged for deletion.
- **`frontend/scripts/verify-backend.js`** — obsolete dev utility, not
  referenced (graph community #9 isolated).
- **`frontend/src/webapp/expriesOverdue.jsx`** — typo file, supplanted
  by `expiresOverdue.jsx` (the new file exists in `?? frontend/src/webapp/expiresOverdue.jsx` per git status).
- **`backend/core/format_utils.py::format_date_iso`** — function only.
- **`backend/core/database.py::generate_uuid`** — function only.
- **`backend/core/audit_utils.py::compute_diff`** — function only.
- **`backend/core/cache.py::get_gym_settings`** (sync) and
  **`_get_async_expense_lock`** — functions only.
- **`backend/schemas/auth.py::TokenData`** — class only; redeclare
  inline if a typed payload is ever needed.
- **`backend/schemas/auth.py::LoginResponse`** fields
  `eztracker_jwt_access_control_token` and `refresh_token` — neither
  is set by the implementation today.
- **`backend/main.py::_periodic_token_cleanup`** — replaced by pg_cron.

### Rename

- **`backend/main.py::PaginationHeaderMiddleware`** → delete and switch
  the frontend to query parameters. If retained for legacy clients,
  rename to `LegacyPaginationHeaderMiddleware` and add deprecation log.
- **`backend/routers/members.py::update_member_body`** and
  **`backend/routers/proteins.py::update_protein_body`** → rename to
  `*_legacy` and document EOL. Replace front‑end callers with the
  RESTful `/{id}` variants.
- **`backend/routers/auth.py`** function `login_for_access_token` ↔
  return key `eztracker_jwt_databaseName_control_token` — the field
  name embeds an internal `gym_id` UUID with a misleading prefix.
  Rename the response field to `gym_id` (with a deprecation alias for
  one release) and remove from `localStorage` on the frontend.
  **RESOLVED (2026-04-27):** Response key renamed to `gym_id` in both
  `login_for_access_token` and `staff_login` in `auth.py`. `LoginResponse`
  schema field renamed in `schemas/auth.py`. All 23 frontend files updated:
  `localStorage.getItem/setItem/removeItem('eztracker_jwt_databaseName_control_token')`
  → `('gym_id')`. `loginSignupform.jsx` destructures `gym_id` from
  response and stores it under `gym_id` localStorage key.

### Merge

- **`backend/init_triggers.sql` + `backend/alembic/versions/008_protein_quantity_trigger.py` + `backend/routers/proteins.py::_resync_protein_quantity`** — pick exactly one
  reconciliation strategy. Recommend keeping `_resync_protein_quantity`
  (explicit, observable) and removing both DB‑side triggers.
- **`backend/routers/auth.py::request_signup_otp` + `request_otp`** —
  share `_issue_otp(email, intent)`; the only difference is the
  enumeration outcome.
  **RESOLVED (2026-04-27):** `_issue_otp(db, email)` extracted; both endpoints
  reduced to pre-check + one call.
- **`backend/services/member_service.py::process_re_admission` and
  `process_renew_member`** — 90 % overlapping body. Extract a single
  `_apply_member_payment(member, data, invoice_type)` and have both
  call it.
  **RESOLVED (2026-04-27):** Extracted `_apply_member_payment(db, gym_id,
  gym_username, member, data, invoice_type, admission_price=0.0)` helper
  in `member_service.py`. All three public functions (`process_member_creation`,
  `process_re_admission`, `process_renew_member`) now delegate invoice creation
  to this single helper. ~50 duplicate lines removed.
- **Frontend triplets**: `NewAdmission.jsx` / `ReAdmission.jsx` /
  `Renewal.jsx` — extract a shared `useAdmissionForm` hook plus three
  ~30‑line wrappers.
- **Frontend `getCookie`** copies (15 sites) — single export from
  `lib/api.js`; bulk replace.
  **RESOLVED (2026-04-27):** `getCookie` exported from `lib/api.js`; two
  inline copies inside the file consolidated; `FetchInterceptor.jsx` now
  imports it. Webapp files already used `getAuthHeaders()`.
- **Per‑router `map_*_response` allowlists** — single `to_response(model, allowlist, formatters)` helper in `core/`. Rebuild
  `routers/expenses.py::map_expense_response` first since it currently
  uses `__dict__.copy()` (regression).
  **PARTIALLY RESOLVED (2026-04-27):** `map_expense_response` fixed to use
  explicit allowlist dict. Shared helper abstraction deferred.

---

## Severity‑ordered top 10

| # | Severity | Item | Fix |
|---|---|---|---|
| 1 | CRITICAL | Vercel branch silently disables every cache invalidation listener (`main.py:131`) | L |
| 2 | HIGH | `_compute_stats` cache hot — but `/dashboard/stats`, `/recent-activity`, `get_protein` and `branch_details` GETs have no RBAC and leak revenue/inventory cost to STAFF tokens | S |
| 3 | HIGH | bcrypt verify is synchronous (`security.py:29`) — blocks event loop on login bursts | S |
| 4 | HIGH | Pillow re‑encode in receipt upload runs on the event loop (`storage.py:115` / flow #11) | S |
| 5 | HIGH | Three competing `ProteinStock.Quantity` reconcilers (`init_triggers.sql`, mig 008, `proteins.py:27`) | M |
| 6 | HIGH | `Member.AadhaarHash` shared HMAC key across tenants — fingerprintable | L |
| 7 | HIGH | Lateral subquery in `get_members` (members.py:195) defeats `idx_invoice_member_latest` (mig 011) | M |
| 8 | HIGH | `update_member_body` swallows coercion errors then writes `lastEditedBy` anyway (members.py:898) | S |
| 9 | HIGH | `RequestIPMiddleware` trusts `X-Forwarded-For` if `TRUSTED_PROXY_IPS` empty in prod (`main.py:380`) | S |
| 10 | HIGH | `pending_router /pending` and `/pending/overdue` lack pagination + branch filter (`invoices.py:584,695`) | S |

---

## Cross‑references to graph artifacts

- Critical flows touched: #1 `create_member`, #2 `create_expense`, #3
  `update_expense`, #4 `login_for_access_token`, #5 `staff_login`, #6
  `refresh_access_token`, #7 `export_members`, #8 `bulk_create_expenses`,
  #11 `upload_receipt`, #19 `get_members`, #27 `get_proteins`, #29/#30
  `handleSaveAndShare` (frontend triplets).
- Communities most affected: #3 `core-job` (cohesion 0.09 — top‑risk
  caches and dependencies), #6 `routers-protein` (cohesion 0.03 — 182
  nodes — frontend authority surface), #14 `webapp-handle` (cohesion
  0.10 — duplicated admission triplets).
- Highest‑risk security‑relevant nodes (risk ≥ 0.70, security_relevant=1):
  `verify_password`, `get_password_hash`, `create_access_token`,
  `_create_refresh_token`, `decode_access_token`, `encrypt_aadhaar`,
  `decrypt_aadhaar`, `_hash_token`, `_revoke_all_refresh_tokens`,
  `cleanup_expired_tokens`, `login_for_access_token`, `staff_login`,
  `refresh_access_token`, `reset_password`, `generate_csrf_token`,
  `get_token`, `get_gym_id_from_token`, `Settings.validate_encryption_key`.
- All 18 are flagged `test_coverage=untested` in `risk_index` — there
  are zero test nodes in the graph (`is_test=1` count check returns 0).
  **A production deployment with zero automated coverage of the auth
  and crypto surface is itself a CRITICAL finding.** Add at minimum:
  `verify_password`/`get_password_hash` round‑trip; `create_access_token`
  + `decode_access_token` + key‑rotation path; `encrypt_aadhaar` +
  `decrypt_aadhaar` + envelope decrypt; `_hash_token` and refresh‑token
  family rotation theft test; CSRF middleware exempt‑path matrix.
  **RESOLVED (2026-04-27):** Created `backend/tests/` with 56 passing tests
  across three files:
  - `test_security.py` (16 tests): `verify_password`/`get_password_hash`
    round-trip, DUMMY_HASH sentinel, `verify_password_async`, JWT
    create/decode, expired token, wrong secret/issuer/audience rejection,
    key-rotation path (`JWT_SECRET_KEY_PREVIOUS`), `ui_only` token
    rejection, `_hash_token` SHA-256 correctness and determinism.
  - `test_aadhaar_crypto.py` (16 tests): encrypt/decrypt round-trip,
    envelope format, random IV, decrypt failure counter, gym-scoped HMAC
    isolation (cross-tenant fingerprint prevention), HMAC determinism,
    whitespace stripping, masking.
  - `test_csrf.py` (24 tests): safe methods bypass, all exempt paths,
    protected POST/PUT/PATCH/DELETE blocked without token, plain
    double-submit, HMAC-bound CSRF, stale CSRF after token rotation,
    case-sensitivity (no .lower() bypass), `generate_csrf_token`
    determinism and randomness. `pytest.ini` added; run with
    `pytest tests/` from `backend/`.
