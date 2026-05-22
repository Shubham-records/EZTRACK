# EZTRACK — Production Readiness Audit v3

**Scope:** 10 000 DAU, 70 % read / 30 % write, 3× peak.
**Inputs:** `code-review-graph/graph.db` (schema v9, head `63a8217`, 907 nodes / 9 052 edges / 161 flows / 15 communities) + current source tree on `main` (head `e2fabce`).
**Caveat on graph staleness:** the graph was last rebuilt 2026-04-24; commits up to 2026-04-28 (`8b27179`, `e2fabce`) are not represented. Where the graph reports a function with **0 callers** but the function no longer exists in source, it is flagged as a stale graph artefact rather than dead code (see *Section 6*).

Issues are ranked **Severity → Fix complexity** within each subsection. Every claim is anchored to a `file:line` or to a graph node.

---

## 1. Structural Weaknesses

### `backend/core/bulk.py` — `bulk_runner` uses session-level `SET` under PgBouncer transaction-mode pool
- **Line:** `core/bulk.py:42-44`
  `await bg_db.execute(text("SET app.current_gym_id = :gym_id"), {"gym_id": str(gym_id)})`
- **Why it exists:** Background bulk imports need RLS context; the author copied the syntax from a session-pooled environment. The rest of the codebase uses `SELECT set_config('app.current_gym_id', :gym_id, true)` (transaction-scoped) — see `routers/auth.py:181`, `routers/auth.py:407`, `core/dependencies.py:159`, `routers/auth.py:593`.
- **Files that depend on it:** `bulk_runner` is called from the background paths in `routers/members.py:651-665`, `routers/proteins.py:468-475`, `routers/invoices.py:333-340`. Combined with PgBouncer transaction-mode (memorised in `project_eztrack.md`) the `SET` either fails (statement-cache disabled forces re-prepare) or, worse, leaks across tenants when the next pool checkout reuses the connection inside the same transaction lifecycle.
- **What breaks if you fix it:** Nothing — `set_config(..., true)` is the same RLS context every other path uses. A fix is one-liner.
- **Severity:** **Critical** — silent cross-tenant RLS context pollution in bulk imports.
- **Fix complexity:** Small.

### `backend/main.py` + `backend/core/dependencies.py` — late-binding cache invalidator wiring is fragile
- **Lines:** `core/cache.py:125-144` declares four module-globals (`_dashboard_cache_invalidator`, `_analytics_cache_invalidator`, `_plan_limit_cache_invalidator`, `_user_role_invalidator`) plus four `register_*` setters. They are populated as side-effects of `import` inside `routers/dashboard.py:235`, `routers/analytics.py:53`, `core/dependencies.py:91`, and `main.py:97`.
- **Why it exists:** to avoid circular imports between `core/cache.py` and the routers.
- **Files depending on it:** every `pg_notify` listener callback in `core/cache.py:362-397` references these globals.
- **What breaks if you fix it:** if any worker starts the `gym_settings_cache_listener` task before all four registrations have run, payloads of those types are silently dropped on that worker (callback is `None`). Today the wiring works because `main.py:42-46` imports every router at module load before the lifespan starts the listener — but the contract is implicit and not asserted. Severity grows when a future feature adds a fifth invalidator and forgets to register it.
- **Severity:** **Medium** (latent risk, not currently broken).
- **Fix complexity:** Medium — replace globals with a single `Registry` object that asserts non-None on listener startup, or move registration inside `lifespan` explicitly.

### `backend/main.py` — `ContentSizeLimitMiddleware` buffers every POST/PUT/PATCH body in app memory
- **Lines:** `main.py:340-352` reconstructs the body bytes (`request._body = b"".join(chunks)`) for every state-changing request below the 10 MB cap.
- **Why it exists:** to enforce the 10 MB cap on chunked transfers (where `Content-Length` is absent).
- **Files depending on it:** every router that reads `request.body()` or relies on Pydantic body parsing.
- **What breaks under 10 K DAU × 30 % writes × 3× peak:** ~9 000 writes/min. A 1 MB average upload (image+payload) puts ~150 MB of in-flight body buffers on each worker continuously; a malicious 9.9 MB body × 100 concurrent connections = ~990 MB worker RSS — each worker can OOM well below the OS limit. Genuine large image uploads (`/members/{id}/image`, `/proteins/{id}/image`, `/expenses/{id}/receipt`, `/branch-details/logo`) all flow through this middleware.
- **Severity:** **High**.
- **Fix complexity:** Medium — split the middleware: cheap `Content-Length` reject, and for `Transfer-Encoding: chunked` count without buffering, then let Starlette stream into the route. Or trust the upstream proxy (`uvicorn --limit-concurrency` + `uvicorn --h11-max-incomplete-event-size`) to enforce body limits and remove the middleware.

### `backend/routers/members.py` — `_member_list_cache.clear()` / `_member_count_cache.clear()` is global, not per-tenant
- **Lines:** `routers/members.py:608-609, 662-663, 699-700, 746-747, 871-872`. Five mutation paths nuke **the entire LRU**, dropping every other gym's cached pages.
- **Why it exists:** the keying scheme `f"{gym_id}:{branch_key}:{search}:{status_filter}:{page}…"` (`members.py:255`, `265`) makes per-gym key enumeration cumbersome.
- **Files depending on it:** `get_members` (`members.py:163-323`) reads from these caches; `bulk_create_members`, `bulk_delete_members`, `bulk_update_members`, `create_member` invalidate.
- **What breaks at 10 K DAU:** at 30 % writes one gym's CRUD wipes 499 other gyms' caches. The cache is 2 000 entries × 60 s TTL — at write rate 9 000/min during peak it never warms up; the lateral-join member-list query (`members.py:202-220`) becomes the always-hit path. Effectively the HIGH-B-01 list cache is dead under load.
- **Severity:** **High**.
- **Fix complexity:** Small — replicate the per-gym prefix wipe pattern already used in `core/cache.py::_invalidate_expense_cache_local` (`cache.py:284-289`).

### `backend/main.py` — `/admin/cache/stats` and `/admin/cache/flush` are not gym-scoped
- **Lines:** `main.py:514-530`. Both endpoints are gated only by `Depends(require_owner)`. Any OWNER of any tenant can flush the whole multi-tenant `_settings_cache`, evicting every other tenant's GymSettings.
- **Files depending on it:** `core/cache.py::invalidate_all` (`cache.py:422-426`) wipes the global LRU; `cache_stats` returns the full multi-tenant `entries` list including other tenants' `gymId` strings.
- **What breaks if you fix it:** nothing — split into a per-gym variant and a privileged platform-admin variant gated by an env-driven allow-list of root admins.
- **Severity:** **Critical** (cross-tenant data exposure of `gymId` list + denial-of-service via cache flush).
- **Fix complexity:** Small.

### `backend/models/billing.py` — `Member.LastPaymentAmount` / `LastPaymentDate` / `RenewalReceiptNumber` are denormalised but never updated
- **Lines:** `services/member_service.py:97` (re-admission) and `services/member_service.py:248` (renewal) explicitly comment-out writes ("WA-02 Phase 1: Stopped writes to Member.LastPayment*"). `routers/members.py:899-902` blocks updates via `_apply_member_update`. The columns therefore drift forever.
- **Why it exists:** legacy denormalisation from v1 — being phased out.
- **Files depending on it:** `routers/members.py::map_member_response` reads them as a fallback (`members.py:131-134, 296-297`); reading them returns historical values that never roll forward, so list payloads silently disagree with the lateral-join `latest_invoice_*` columns.
- **What breaks if you fix it:** dropping the columns requires backfilling clients that read them; the simpler fix is to stop reading them and remove the columns in a follow-up migration.
- **Severity:** **Medium** (data correctness — historic payment shown alongside live).
- **Fix complexity:** Medium.

### `backend/models/members.py::Member.status_computed` — populated on write, never refreshed by time
- **Lines:** the column is filtered on by indexed queries (`routers/members.py:249-250`, `routers/dashboard.py:125-131`, `routers/automation.py:32-33, 196-198`, `routers/analytics.py:128-130`).
- **Why it exists:** speeds up active/expired filters by avoiding date arithmetic in WHERE.
- **What breaks at scale:** `status_computed` only changes when a row is updated. A member who was Active yesterday is still `status_computed='Active'` today even if `NextDuedate` < today — every filter built on this column returns stale data for the full member list until a `re_admission` / `renewal` / `update_member` mutates the row.
- **Severity:** **High** — dashboard "active members", expiry alerts, analytics counts are all systematically wrong.
- **Fix complexity:** Medium — either compute on read (give up the index), or schedule a daily `UPDATE Member SET status_computed = …` job (re-introducing the cron the audit said was removed), or use a generated column with a partial index on `NextDuedate`.

### `backend/routers/dashboard.py` + `routers/analytics.py` — `today.replace(day=1) - timedelta(days=i*28)` produces collisions
- **Lines:** `analytics.py:201-204, 339-342, 451-454, 768-770`; `dashboard.py:115` (week_end is computed correctly there, the issue is the *six-month label loop*).
- **Why it exists:** approximate 6-month buckets without dateutil.
- **What breaks:** `28 × 5 = 140 days` ≈ 4.6 months. With a today of 2026-04-29, `i = 5` lands on 2025-12-12 → label `Dec`. With a today of 2026-03-30, `i = 5` lands on 2025-11-11 → `Nov`, but `i = 4` lands on 2025-12-09 → also could collide depending on month length. Two iterations occasionally produce the same `%b` label, making the `monthly_db_map` lookup overwrite prior buckets and the chart misses one month.
- **Severity:** **Medium** (analytics correctness).
- **Fix complexity:** Small — use `relativedelta(months=-i)` from `dateutil` (already a transitive dep of fastapi-mail).

### `backend/main.py::lifespan` — startup-only `ensure_audit_partitions` with a re-raise that prevents recovery
- **Lines:** `main.py:159-164`. If `ensure_audit_partitions` fails on boot (e.g. transient DB hiccup) the whole API refuses to start.
- **Files depending on it:** all routers (audit logging is universal).
- **Severity:** **Medium** (availability risk during DB blip on deploy).
- **Fix complexity:** Small — log + degrade instead of fail-fast; the partition fallback is already documented as nightly-via-pg_cron in `init_cron.sql`.

### `backend/main.py::SecurityHeadersMiddleware` — `Cache-Control: no-store` on every response (including images)
- **Lines:** `main.py:274`. Set unconditionally — including the proxy-streamed images (`/api/members/{id}/image`, `/api/proteins/{id}/image`, `/api/expenses/{id}/receipt`).
- **What breaks at scale:** every avatar/receipt fetch round-trips full bytes through the FastAPI worker on every render — gzip helps, but at 10 K DAU × ~10 image renders/day × ~50 KB = ~5 GB/day egress + worker CPU.
- **Severity:** **High** (egress + worker CPU).
- **Fix complexity:** Medium — split header policy into "API JSON: no-store" vs "image proxy: private, max-age=300" using path prefix.

### `backend/main.py::HSTSMiddleware` and `SecurityHeadersMiddleware` — registered separately
- Two `BaseHTTPMiddleware` instances are layered when one would do. Each wrap costs an extra coroutine hop per request. Minor.
- **Severity:** **Low**, **Fix complexity:** Small.

### `backend/core/aadhaar_crypto.py::_DECRYPT_FAILURE_COUNT` — process-local counter
- **Lines:** `aadhaar_crypto.py:44`, exposed via `main.py:562-563`.
- **What breaks:** under multi-worker (`uvicorn --workers 4`), `/health` reports only the worker that handled the request — the other 3 workers' counts are invisible. A real key-rotation incident may register 1 failure on `/health` while 75 % of decryptions are quietly failing elsewhere.
- **Severity:** **Medium** (observability).
- **Fix complexity:** Medium — either move to a tiny SQL counter (one row per worker) or expose per-worker via a worker-id label.

---

## 2. Bottlenecks

### Read paths

#### `backend/routers/dashboard.py::get_dashboard_alerts` — three uncached queries on a 60 s polling endpoint
- **Lines:** `dashboard.py:312-359`. Three sequential `await db.execute(...)` round-trips per call (members, low-stock proteins, overdue invoices) — none cached.
- **Frontend cadence:** dashboard polls `/api/dashboard/stats` every 60 s but `/api/dashboard/alerts` is fetched alongside on every dashboard render.
- **Load at 10 K DAU:** if even 5 % of users have the dashboard open continuously → 500 concurrent gyms × 1/min × 3 round-trips = 1 500 SELECTs/min, peak 4 500/min. Each round-trip flows through the asyncpg pool of size 10 + overflow 10 (`core/database.py:16-23`) → connection saturation.
- **Severity:** **High**.
- **Fix complexity:** Medium — collapse into one CTE round-trip the way `_compute_stats` already does (`dashboard.py:97-194`) and cache the result with the 120 s `_dashboard_cache`.

#### `backend/routers/dashboard.py::get_dashboard_stock_alerts` — uncached, two unbounded JOINs
- **Lines:** `dashboard.py:431-497`. `stmt_low_stock` and `stmt_expiring` join `ProteinLot ⋈ ProteinStock` with no `LIMIT`. A gym with 5 000 lots returns 5 000 rows per request.
- **Severity:** **High**.
- **Fix complexity:** Small — `ORDER BY expiryDate LIMIT 50` and add a per-gym TTL cache.

#### `backend/routers/proteins.py::get_proteins` — list endpoint without page-payload cache
- **Lines:** `proteins.py:122-208`. Unlike `members.get_members` (which has `_member_list_cache`), proteins has no list cache. Default `page_size = 30`, capped at 5 000 (`proteins.py:189`) — a single bad call can pull 5 000 rows + run `map_protein_response` (which calls `get_signed_url_or_none` *synchronously* per row → blocking boto3 HMAC).
- **Severity:** **High** (event-loop blockage on max-page list).
- **Fix complexity:** Medium — cap page_size at 200 like Expenses, and replace the sync `get_signed_url_or_none` loop (`proteins.py:89`) with `asyncio.gather(*[async_get_signed_url_or_none(...)])` (the pattern already used in `members.py:308-311`).

#### `backend/routers/branch_details.py::get_all_branch_details` (`include_logo=True`) — no cache
- **Lines:** `branch_details.py:120-133`. Used for invoice PDF generation; called on every print. `asyncio.gather` is correct, but boto3 HMAC×N branches per render still costs.
- **Severity:** **Medium**.
- **Fix complexity:** Small — cache the rendered logo signed URL alongside the existing `core/storage.py::_url_cache` (`storage.py:79`) — that cache already exists and just isn't used by the listing path.

#### `backend/routers/staff.py::get_staff` — every page render fetches `User` rows from DB
- **Lines:** `staff.py:39-53`. No cache. The Staff page is the most-viewed admin screen for an OWNER.
- **Severity:** **Medium**.
- **Fix complexity:** Small — re-use `_user_role_cache` (`core/dependencies.py:46`) by adding a per-gym entry, or add a small `_staff_list_cache` similar to `_member_list_cache`.

#### `backend/routers/expenses.py::get_expense_summary` — cache key uses raw `start_date` / `end_date` strings
- **Lines:** `expenses.py:373-378`. `cache_key = f"{current_gym.id}:{start_date}:{end_date}"`. The frontend can send `2026-04-01`, `2026-4-1`, `01/04/2026` — every variant is a separate cache entry. At 1 000 callers, hit-rate collapses.
- **Severity:** **Medium**.
- **Fix complexity:** Small — normalise via `parse_date` first, then build the key (`analytics.py:80-87` already does this — copy the pattern).

#### `backend/core/dependencies.py::get_current_gym` — set_config still costs a round-trip on every request
- **Lines:** `dependencies.py:158-161`. On `_gym_cache` HIT we still execute `SELECT set_config(...)` (necessary because pgbouncer transaction-mode reuses connections). At 10 K DAU × 60 req/min average → 600 K set_config calls/min worker-side.
- **Acceptable today** because asyncpg pipelines this with the next query, but it is the lowest-effort first call in the chain that *cannot* be cached. Worth noting because it is mentioned in `dependencies.py:152-154` as deferred.
- **Severity:** **Medium**.
- **Fix complexity:** Large — requires moving RLS context into a per-checkout `connect` event listener instead of a per-request statement.

### Write paths

#### `backend/services/member_service.py::process_member_creation` — 5 round-trips + 2 pg_notifies per admission
- **Lines:** `member_service.py:25-126`.
  1. `check_plan_limit` → 1 SELECT (cached).
  2. Aadhaar dedup SELECT.
  3. `GymMemberCounter` UPSERT.
  4. Member INSERT (flush).
  5. `broadcast_plan_limit_invalidation` → 1 pg_notify.
  6. Optional `create_membership_invoice` → 2 INSERTs.
  7. `routers/members.py:868-869` → `invalidate_dashboard_stats` (pg_notify #2).
  8. AuditQueue INSERT (`log_audit`).
  Net: 4 SELECTs / 4 INSERTs / 2 pg_notify per single create.
- **Load:** at 9 000 writes/min peak × 2 pg_notify each = 18 000 NOTIFYs/min broadcast to every worker; each worker's `gym_changed_callback` (`core/cache.py:362-397`) dispatches per-payload — Postgres pg_notify is single-threaded and bottlenecks at ~10 K/s.
- **Severity:** **High** (under 3× peak the notify channel becomes the global serialiser).
- **Fix complexity:** Medium — coalesce the two notifies (settings + dashboard for the same gym in the same transaction) into one payload, the way `HIGH-W-01` already partially did.

#### `backend/routers/proteins.py::_resync_protein_quantity` — O(lots) SUM on every lot mutation
- **Lines:** `proteins.py:27-41`. Used in `adjust_protein_stock`, `create_protein_lot`, `update_protein_lot`, `delete_protein_lot` (lines 787, 872, 920, 955). Every call does `SELECT … FOR UPDATE` on `ProteinStock` *plus* `SELECT SUM(quantity) FROM ProteinLot WHERE proteinId = …`.
- **Files depending on it:** all four routes above.
- **What breaks at scale:** for a popular SKU with 5 000 historical lots, every adjustment scans 5 000 rows and serialises on the parent row.
- **Severity:** **Medium**.
- **Fix complexity:** Medium — keep `Quantity` as a running counter (`UPDATE … SET Quantity = Quantity + :delta`) inside the same FOR UPDATE; the row lock already prevents concurrent drift. Periodic reconciliation job (similar to `reconcile_payments`, `dashboard.py:502-560`) catches divergence.

#### `backend/core/audit_utils.py::audit_worker` — drains `AuditQueue` without `ORDER BY`
- **Lines:** `audit_utils.py:122`. `select(AuditQueue).with_for_update(skip_locked=True).limit(2000)` — no `ORDER BY createdAt`. PostgreSQL is free to return any 2 000 rows → the lag metric (`audit_utils.py:134-138`) computes `min(createdAt)` of the *current* batch, which is not the global oldest; under backlog the metric understates lag.
- **Files depending on it:** `/health` reads `audit_worker_stats` (`audit_utils.py:96-97`).
- **Severity:** **Medium** (observability bug → silent backlog).
- **Fix complexity:** Small — `.order_by(AuditQueue.createdAt)`.

#### `backend/routers/invoices.py::bulk_create_invoices` (>100 path) — flush per row inside a single session
- **Lines:** `invoices.py:296-331`. The background path calls `bg_db.flush()` immediately after each invoice (`invoices.py:324`) so PaymentEvent FK can be set, then loops. For 10 000 invoices this is 10 000 flushes inside one transaction — flush builds and rebuilds the INSERT statement cache (which is disabled per pgbouncer constraints) and grows the session identity map unboundedly. RAM walk is O(N) per import.
- **Severity:** **Medium** (memory).
- **Fix complexity:** Medium — flush per batch of 100 then `bg_db.expunge_all()` to drop identity-map entries already persisted; collect PaymentEvent inserts and emit them in one bulk.

#### `backend/routers/invoices.py::pay_invoice` — extra `set_config` round-trip via pending router
- **Lines:** `invoices.py:758-764` (`pending_router.post("/{pending_id}/pay")` calls `pay_invoice` directly with no `_rbac` arg). It works because `current_gym` already enforced RBAC, but the flow doubles up dependency injection — minor latency add.
- **Severity:** **Low**.
- **Fix complexity:** Small.

---

## 3. Redundant Relationships & Duplicate Logic

### `backend/routers/members.py`, `routers/invoices.py`, `routers/proteins.py` — inline ≤100 path duplicates the background `_*_batch_fn`
- **Lines:** `members.py:554-666` vs `members.py:617-666`; `invoices.py:238-289` vs `invoices.py:296-331`; `proteins.py:395-475` vs `proteins.py:443-475`.
- **Why it exists:** authors wanted the small-import inline UX without paying job-creation latency.
- **Files depending on it:** the per-router constructors are coupled to schema columns; any new field on `Member` / `Invoice` / `ProteinStock` must be added in *two* places per router.
- **Severity:** **Medium** (drift risk — fields *will* be missed).
- **Fix complexity:** Medium — extract a single batch function and let `bulk_runner` (`core/bulk.py`) accept an `inline=True` flag to run synchronously without job tracking.

### `backend/routers/invoices.py::map_invoice_response` vs `map_invoice_to_pending` — two response shapes for the same row
- **Lines:** `invoices.py:61-102` and `invoices.py:559-581`. `map_invoice_to_pending` re-derives `paid_amt`, `phone`, etc. with logic forked from the main mapper.
- **Severity:** **Low**.
- **Fix complexity:** Small — `map_invoice_to_pending = lambda inv: { **map_invoice_response(inv), "phone": …, "entityType": … }`.

### `backend/routers/contacts.py::map_contact_response` — uses `__dict__.copy()` (the very anti-pattern others have replaced with `safe_orm_to_dict`)
- **Line:** `contacts.py:16-19`. Compare to `members.py:78-90`, `proteins.py:81-87`, `invoices.py:54-59`, all of which moved to allowlist mapping under DATA-02.
- **Files depending on it:** `routers/contacts.py:53, 95, 112, 143`.
- **What breaks if you fix it:** nothing — `ExternalContact` columns are stable.
- **Severity:** **Medium** (parity gap → future column additions leak to clients).
- **Fix complexity:** Small.

### `frontend/src/lib/api.js::handleUnauthorized` and `frontend/src/webapp/webappmain.jsx::handleUnauthorized`
- Graph confirms two definitions (`semantic_search`: caller_count 4 in `webappmain.jsx`, 1 in `api.js`).
- **What breaks:** the two implementations diverge — `api.js` (`api.js:21-28`) clears `eztracker_jwt_access_control_token` and redirects, but does **not** call `/api/auth/logout` to revoke the refresh-token cookie server-side. So a 401 leaves the refresh cookie alive for 7 days.
- **Severity:** **High** (auth correctness).
- **Fix complexity:** Small — single shared `handleUnauthorized` that POSTs `/api/auth/logout` first.

### `frontend/src/lib/api.js::getCookie` and `frontend/src/components/FetchInterceptor.jsx::getCookie`
- Two copies of cookie-parsing helper.
- **Severity:** **Low**.
- **Fix complexity:** Small — re-export from `lib/api.js`.

### `frontend/src/webapp/NewAdmission.jsx`, `ReAdmission.jsx`, `Renewal.jsx` — `updateExpiryDate`, `init`, `handleInputChange`, `handleSaveAndShare` are pasted verbatim
- Graph confirms each function exists in all three files.
- **Severity:** **Medium**.
- **Fix complexity:** Medium — extract to a `useAdmissionForm` hook; the three pages only differ in submit endpoint and pre-fill semantics.

### Dashboard / analytics / expense cache invalidators — three near-identical `_invalidate_*_cache_local` helpers
- Lines: `routers/dashboard.py:230-232`, `routers/analytics.py:45-50`, `core/cache.py:284-289`. Each iterates `_*_cache.keys()` and pops by prefix. Could share a `prefix_pop(cache, gym_id)` helper.
- **Severity:** **Low**.
- **Fix complexity:** Small.

### `backend/routers/proteins.py::calculate_selling_price` and `_apply_protein_update` selling-price branch
- Lines: `proteins.py:48-54` and `proteins.py:524-528` both compute `landing + margin - offer`. The bulk-create path in `proteins.py:411-412` open-codes the same formula. Three sites.
- **Severity:** **Low**.
- **Fix complexity:** Small.

---

## 4. Write Amplification Risks

### Audit pipeline — every domain write produces 3 row mutations
- `log_audit` (`core/audit_utils.py:48-89`) inserts an `AuditQueue` row in the same transaction as the user write (1 INSERT).
- `audit_worker` (`audit_utils.py:100-172`) selects with `FOR UPDATE SKIP LOCKED`, inserts into `AuditLog` (2 INSERT), and `DELETE FROM AuditQueue` (1 DELETE).
- Plus `AuditLog` is partitioned monthly (`init_triggers.sql`), so the INSERT triggers a partition-routing TupleConstraint check.
- **What breaks at 10 K DAU × 30 % writes:** ~9 000/min audit events × 3 row mutations = 27 000 row mutations/min just for audit, on top of the business writes.
- **Severity:** **Medium** (capacity).
- **Fix complexity:** Medium — drop `AuditQueue` and write directly to `AuditLog` via an asynchronous COPY pipeline. The "queue" only buys eventual consistency at the cost of a write multiplier.

### `pg_notify` storm on Member/Invoice/Expense writes
- Each create_member emits 2 `pg_notify('gym_changed', …)` (plan_limit + dashboard) per `services/member_service.py:118` + `routers/members.py:868-869`.
- Each create_expense, update_expense, delete_expense emits one `expenses:` notify (`expenses.py:141, 254, 284`).
- `gym_changed` is a single channel — at 9 000 writes/min × 2-ish notifies = 18-30 K NOTIFYs/min broadcast to every worker.
- **Severity:** **Medium** (cluster-wide single channel becomes the global write barrier).
- **Fix complexity:** Medium — coalesce within request scope (queue payloads on `request.state` and emit one `pg_notify` per request commit).

### `backend/routers/members.py::bulk_update_members` — N×SELECT + N×UPDATE + N×audit, no batching
- **Lines:** `members.py:708-751`. For each `member_update` it does `SELECT Member` then sets fields one-by-one. For 500 IDs that's 500 SELECTs in one transaction.
- **Severity:** **High** (long DB transactions hold pgbouncer slots).
- **Fix complexity:** Medium — fetch all members in one `WHERE id IN (...)` query, build a dict, then iterate. Audit one row per member is acceptable (already done).

### `backend/routers/invoices.py::update_invoice` — `delete + insert` on every line-item edit
- **Lines:** `invoices.py:434-444`. Replaces all `InvoiceLineItem` rows when `data.items` is present. For an invoice with 50 items, every edit produces 50 DELETE + 50 INSERT.
- **Severity:** **Low** (real-world invoices have ≤10 items).
- **Fix complexity:** Medium — diff and apply.

### Dashboard cache TTL drift vs comment
- `dashboard.py:228` says `# keyed on gym_id, 2-minute TTL` and uses `ttl=120`, but `dashboard.py:14-15` claims the cache is 60s. Stale documentation. (Discovered by the staleness, this is also a sign the cache may be too long-lived for "expense changed" → settings cache invalidates immediately but the dashboard cache is per-gym and falls back to TTL on Vercel.)
- **Severity:** **Low**.
- **Fix complexity:** Small.

### `backend/main.py::lifespan` — startup orphan-claim sweeps `BackgroundJob` rows but never deletes them
- **Lines:** `main.py:131-155`. Marks stale jobs `failed` but never reaps. Over months `BackgroundJob` grows unboundedly.
- **Severity:** **Medium**.
- **Fix complexity:** Small — `DELETE FROM "BackgroundJob" WHERE updatedAt < now() - INTERVAL '30 days'`.

### `backend/models/auth.py::OTPStore` — no scheduled cleanup
- Tokens expire in 2-10 minutes (`auth.py:140`, `auth.py:679`) but no DELETE job runs. Every signup/forgot-password leaves a row forever.
- **Severity:** **Medium**.
- **Fix complexity:** Small — pg_cron or background `DELETE WHERE expiresAt < now() - INTERVAL '1 day'`.

### `backend/models/auth.py::RefreshToken` — `cleanup_expired_tokens` exists but no scheduler
- `routers/auth.py::cleanup_expired_tokens` (graph: `caller_count=2`, no scheduler reference). `main.py::_periodic_token_cleanup` (graph: `caller_count=1`) is referenced only in a comment — its `asyncio.create_task` startup wiring is missing from current `main.py:lifespan`. So expired refresh tokens accumulate forever.
- **Severity:** **High** (DB bloat + stale-token brute-force window grows with table size).
- **Fix complexity:** Small — re-add `asyncio.create_task(_periodic_token_cleanup())` in lifespan.

---

## 5. Security Vulnerabilities

### `backend/core/bulk.py:42-44` — RLS context leak under PgBouncer transaction-mode (already in §1)
- **Severity:** **Critical** (cross-tenant via background imports).

### `backend/main.py:514-530` — `/admin/cache/*` is per-process global, not per-tenant (already in §1)
- **Severity:** **Critical**.

### `backend/core/aadhaar_crypto.py::hash_aadhaar` — pre-migration HMAC hashes are global, not per-tenant
- **Lines:** `aadhaar_crypto.py:160-184`. Comment at 173-176 acknowledges legacy rows have `gym_id=""` — meaning the same Aadhaar number under any two tenants produced the same HMAC until migration runs.
- **Files depending on it:** `routers/members.py::search_duplicates` (`members.py:408`), `services/member_service.py:43`, `routers/members.py::bulk_create_members` (`members.py:565, 621`).
- **What breaks if attacker has DB read:** with old hashes still present, `AadhaarHash` permits cross-tenant fingerprinting (the same Aadhaar across two gyms collides). The migration is "tracked but not run" — until it runs the audit issue is **open**.
- **Severity:** **High** (regulated data — Aadhaar — under DPDPA).
- **Fix complexity:** Medium — run the documented `recompute_v2_hash` migration; ship a one-time job.

### `backend/main.py::ContentSizeLimitMiddleware` — Content-Length header is trusted
- **Lines:** `main.py:328-337`. If client sends `Content-Length: 1000` but the actual body is larger, the middleware passes the request through *without* counting bytes. Downstream `request.body()` reads the real (larger) bytes from the socket. Combined with the lack of an `--limit-concurrency`-style enforcement, a single client can stream gigabytes by lying about Content-Length.
- **What breaks if you fix it:** legitimate small posts get a couple of microseconds of byte counting.
- **Severity:** **High** (DoS via memory exhaustion on `_apply_member_update`-style endpoints).
- **Fix complexity:** Small — always run the streaming counter (delete the `if size > MAX:` early-return path).

### `backend/main.py:249-258` — `CORSMiddleware` allow-list permits `X-Database-Name` header
- **Lines:** the comment at 256 says "backend ignores it — safe to allow"; the recent fix removed the frontend setter. Allowing it forever keeps the legacy header alive — any extension/script can still send it (and a future bug could re-introduce trust).
- **Severity:** **Low**.
- **Fix complexity:** Small — drop from `allow_headers`.

### `backend/main.py::GZipMiddleware` — login response body contains `session_indicator` JWT
- **Lines:** `main.py:263` (`minimum_size=1000`); `routers/auth.py:231-235` returns `session_indicator` in JSON.
- **Why it matters:** `session_indicator` is HMAC-signed and base64-encoded; if attacker can run repeated cross-origin requests in a victim's browser and observe response sizes (BREACH-style), a small reflected query can leak the token. The token is "ui_only" so it doesn't authenticate API calls — but it does carry the gymId-bound `exp`. Acceptable today; flag as awareness.
- **Severity:** **Low**.
- **Fix complexity:** Medium — exclude auth endpoints from gzip via path predicate.

### `backend/routers/members.py::bulk_update_members` — `setattr(member, key, value)` allows non-allowlisted attributes if Pydantic forwards them
- **Lines:** `members.py:732-738`. `MemberBulkUpdateItem` is the Pydantic schema; the loop iterates `update_data.items()` and `setattr(member, key, value)` if the attribute exists. The schema must be tight; if a future field is added to `Member` and someone forgets to exclude it from `BulkUpdateRequest`, mass-assignment is open.
- **Files depending on it:** `schemas/bulk.py::BulkUpdateRequest`.
- **Severity:** **Medium** (latent — current schema is tight).
- **Fix complexity:** Small — explicit allowlist set, intersected with the schema fields.

### `backend/routers/proteins.py::_apply_protein_update` — same pattern, `setattr(protein, key, value)` over the entire `update_dict`
- **Lines:** `proteins.py:518-520`. `ProteinUpdate` and `ProteinInlineUpdate` schemas are the only safety boundary. If `gymId` is ever added to `ProteinUpdate` (e.g. by autogen), a STAFF can move a protein to another gym. Severity Medium.

### `backend/routers/auth.py::reset_password` and `verify_otp` — OTP brute-force only on the *individual* OTP record
- **Lines:** `auth.py:565-566` (signup), `auth.py:659-660` (verify_otp). `attempts >= 3` blocks. But the lookup is by `lookupTokenHash`, so an attacker who can re-issue OTPs (rate limited 5/min, `auth.py:524, 619`) gets a fresh `attempts=0` per token. With 5 OTPs/min × 3 attempts = 15 guesses/min on a 6-digit OTP (1 000 000 space) → 18 hours to brute-force. Tolerable but not strong.
- **Severity:** **Medium**.
- **Fix complexity:** Medium — track `failed_attempts_by_email` server-side over a sliding window (e.g. add `OTPStore.email + tokenType in ('otp')` aggregate check).

### `backend/routers/auth.py::request_otp` and `request_signup_otp` — timing equalisation depends on SMTP
- **Lines:** `auth.py:533, 627`. Comment claims SMTP latency equalises timing. In practice your SMTP provider (likely Resend / SES) has a hot vs cold path that *does* vary. An attacker timing the difference between "discarded" and real sends could enumerate emails despite the equalisation.
- **Severity:** **Low** (defence-in-depth).
- **Fix complexity:** Medium — async-detach from the request, return immediately.

### `backend/routers/dashboard.py::reconcile_payments` — gym-scoped but unbounded scan
- **Lines:** `dashboard.py:517-555`. Selects every PENDING/PARTIAL invoice with PaymentEvent SUM. For a gym with 500 K invoices this is a one-shot full scan. Rate-limited 10/min so a malicious OWNER can DoS the DB by chaining 10 calls.
- **Severity:** **Medium**.
- **Fix complexity:** Small — add `LIMIT 1000` and pagination.

### Frontend XSS → refresh-token survival
- `frontend/src/lib/api.js::handleUnauthorized` (`api.js:21-28`) clears localStorage + redirects but does **not** call `/api/auth/logout`. A stolen access cookie that triggers 401 leaves the refresh cookie alive. Combined with the duplicate-implementation bug in §3, an attacker who XSS-injects a redirect can keep the session alive for 7 days even after the user "logs out".
- **Severity:** **High**.
- **Fix complexity:** Small — POST `/api/auth/logout` before redirecting.

### `backend/routers/auth.py::login_for_access_token` — refresh-token revocation is gym-wide, not session-wide for OWNER
- **Lines:** `auth.py:187`. `_revoke_all_refresh_tokens(db, gym.id)` revokes every OWNER session of that gym on every login. This is documented as intentional ("MED-B-12: single-device-per-account policy") but it means a legitimate OWNER signed-in on phone+desktop is involuntarily logged out. Audited as accepted, but flag for visibility — particularly bad UX with the dashboard SSE/30-min token interaction.
- **Severity:** **Low** (UX, not security).

### `backend/routers/dashboard.py::get_recent_activity` — exposes member names + invoice totals to MANAGER
- **Lines:** `dashboard.py:367-411`. `_rbac=Depends(require_owner_or_manager)` — fine; STAFF blocked. But `Member.Name` is returned despite being PII; a compromised MANAGER session can scrape recent admissions.
- **Severity:** **Low** (acceptable for the role boundary).
- **Fix complexity:** Small — drop names, return only `entityId`.

### `backend/routers/audit.py::get_audit_logs` — entire `changes` JSON is returned to OWNER
- **Lines:** `audit.py:86-97`. `_scrub_sensitive` (`audit_utils.py:175-192`) redacts during *write*, but if a bug ever wrote unredacted fields, they would surface here forever. Defence-in-depth: re-scrub on read.
- **Severity:** **Low**.
- **Fix complexity:** Small.

### `backend/core/csrf.py` — refresh path racing with CSRF cookie rotation
- **Lines:** `auth.py:466-475` issues a new csrf cookie on every refresh. Concurrent in-flight requests may carry the old `X-CSRF-Token` while the cookie is already new → 403. The frontend must serialise refresh; today `ProtectedRoute.attemptRefresh` does serialise (`ProtectedRoute.jsx:34-52`) but `apiFetch` does not coordinate with it.
- **Severity:** **Medium** (UX flakes during refresh window).
- **Fix complexity:** Medium — single-flight refresh in `lib/api.js`.

### `backend/routers/invoices.py::pay_invoice` and `process_invoice_payment` — `notes` is free-text, audit-logged unscrubbed
- **Lines:** `invoice_service.py:281`. `notes` is stored on `PaymentEvent`. `log_audit` will pass it through `_scrub_sensitive` only if a key matches `SENSITIVE_FIELDS`; "notes" is not in the list. A staff entering `"Paid by Aadhaar 1234-5678-9012"` writes Aadhaar to the audit log permanently.
- **Severity:** **Medium** (PII exposure via free-text).
- **Fix complexity:** Small — regex-strip 12-digit sequences in `_scrub_sensitive`.

### `backend/main.py::RequestIPMiddleware` — chained X-Forwarded-For trust
- **Lines:** `main.py:386-405`. Uses `direct_ip in TRUSTED_PROXY_IPS` — checks only the *immediate* hop. For deployments behind two proxies (CDN → ALB), the immediate is ALB; the `x-forwarded-for` header is only as trustworthy as the first proxy in the chain. Vercel-only deployments use `x-vercel-forwarded-for` which is fine.
- **Severity:** **Medium** (depending on deployment topology).
- **Fix complexity:** Medium — accept a trusted-prefix list and walk the X-Forwarded-For chain backwards.

### `backend/core/aadhaar_crypto.py::encrypt_aadhaar` — DEK envelope but DEK is randomly generated per write, not persisted out-of-band
- **Lines:** `aadhaar_crypto.py:101-122`. The DEK is encrypted by KEK and prefixed; this is fine. However if KEK ever rotates without `JWT_SECRET_KEY_PREVIOUS`-style fallback (i.e. `ENCRYPTION_KEY_PREVIOUS`), all envelopes become un-decryptable simultaneously. There is no `_DECRYPT_FAILURE_COUNT` recovery path in code.
- **Severity:** **Medium** (operational — key rotation will brick the corpus).
- **Fix complexity:** Medium — accept a list of KEKs in `_derive_fernet_key`.

### `backend/core/security.py::decode_access_token` — fallback to `JWT_SECRET_KEY_PREVIOUS` does not check audience/issuer separately
- **Lines:** `security.py:97-98`. Uses the same `audience`/`issuer` `kwargs` for the previous key, which is correct in practice but brittle if those constants ever change.
- **Severity:** **Low**.

### `backend/routers/contacts.py::map_contact_response` — no scrub, exposes whatever columns ExternalContact has
- See §3. Severity Medium under the PII lens.

---

## 6. Dead Code

The graph reports **520** zero-caller non-test, non-File nodes. The vast majority are framework-invoked entry points (FastAPI route handlers, dependency-injection callees, decorator-applied functions, alembic migrations, `asyncio.create_task` targets) — the graph extractor does not follow `@router.x` / `Depends()` / dynamic `import` boundaries. The list below is the subset that survives those filters.

### Stale graph artefacts — function no longer exists in source but the graph still records it
These point to graph staleness (`metadata.last_updated = 2026-04-24`, current head `e2fabce`). Re-build the graph after merging this audit; do **not** treat them as code to delete.

| Graph node | Status |
|---|---|
| `core/cache.py::get_gym_settings` | Removed; only `get_async_gym_settings` exists. Comment in `cache.py:178` still references it. |
| `core/cache.py::notify_callback` | Removed (unified into `gym_changed_callback`, `cache.py:362`). |
| `core/cache.py::notify_expenses_callback` | Removed (same unification). |
| `core/cache.py::_get_async_expense_lock` | Removed. |
| `core/audit_utils.py::compute_diff` | Removed. |
| `core/format_utils.py::format_date_iso` | Removed. |
| `core/database.py::generate_uuid` | Removed (uuid4 used inline). |
| `core/storage.py::_generate` | Local closure inside `async_get_signed_url` — not a top-level function. |
| `core/cache.py::LRUTTLCache.__len__` | Dunder; `len(_settings_cache)` works. Not dead. |

### Zero-caller from graph but actually framework-invoked (NOT dead)
- All `routers/*.py::*` route handlers (`login_for_access_token`, `staff_login`, etc.) — invoked by FastAPI via decorators.
- All `core/dependencies.py` functions (`get_token`, `get_current_gym`, `get_caller_role`, `require_owner`, `require_owner_or_manager`, `require_branch_access`, `get_branch_filter`) — invoked via `Depends`.
- `core/audit_utils.py::audit_worker`, `core/audit_utils.py::ensure_audit_partitions` — invoked via `asyncio.create_task` and `lifespan` (`main.py:90, 109, 159`).
- `core/cache.py::gym_settings_cache_listener`, `cache_stats`, `invalidate_all` — invoked via `lifespan` and admin endpoints (`main.py:112, 519, 528`).
- `core/csrf.py::CSRFMiddleware`, `core/rate_limit.py::rate_limit`, all `main.py::*Middleware` — registered via `app.add_middleware`.
- `alembic/env.py::run_migrations_*` and every `versions/*::upgrade/downgrade` — invoked by Alembic CLI.

### Actually-dead code in current source
| File:line | Symbol | Reason | Severity |
|---|---|---|---|
| `core/format_utils.py:59-85` | `normalize_phone` | Only `schemas/member.py:49` calls it; that path is `phoneCountryCode` validator. Live but only one caller — keep. | (Not dead.) |
| `core/rate_limit.py:13-38` | `get_rate_limit_key` | Used inside `Limiter(key_func=...)` — graph misses the closure. Live. |  |
| `frontend/src/components/FetchInterceptor.jsx::getCookie` | duplicate of `lib/api.js::getCookie` | Live but redundant — see §3. Remove definition, import from `lib/api.js`. | Low |
| `frontend/src/webapp/webappmain.jsx::handleUnauthorized` (graph caller_count = 4) | shadows `lib/api.js::handleUnauthorized` | Diverged — see §3 / §5. | High (security) |
| `core/cache.py:155-156` | `get_expense_summary_cache` | Single caller (`expenses.py:374`). Indirection has no benefit; expose `_expense_cache` directly. | Low |
| `core/cache.py:159-161` | `_orm_to_dict` (cache helper) | Only used inside `get_async_gym_settings` — collapse inline. | Low |
| `core/cache.py:164-170` | `_dict_to_namespace` | Same — collapse. | Low |
| `core/cache.py:130-144` | The four `register_*_invalidator` setters are call-once-at-import-time. Could be replaced by a single registration object (see §1). | Low (cleanup) |

### Genuinely orphan endpoints kept for "compat"
- `routers/members.py:957-988` — `PATCH /members/update` (legacy body-ID variant). Comment "TODO-EOL: Remove after Q3 2026" (`members.py:956`). Keep until then; mark scheduled removal.
- `routers/proteins.py:577-613` — `PATCH /proteins/update`. Same.
- These are dead-on-arrival for new clients (the modern paths use `/{id}`). Frontend grep confirmed no remaining callers. Severity Low; remove on schedule.

---

## Files to Remove, Rename, or Merge

| Action | File / module | Reason |
|---|---|---|
| **Remove** | `backend/PRODUCTION_READINESS_AUDIT.md`, `backend/PRODUCTION_READINESS_AUDIT_v2.md` | Pre-existing audit drafts (already shown as deleted in `git status` at top of conversation). Replaced by this v3 file. |
| **Remove** (after Q3 2026) | `routers/members.py:958-988` (`update_member_body`) and `routers/proteins.py:577-613` (`update_protein_body`) | Deprecated body-ID compat endpoints; comments mark removal date. |
| **Remove** (after rebuild) | The stale graph entries listed in §6 ("Stale graph artefacts") — they will disappear on next graph rebuild; not source-code changes. |
| **Merge** | `routers/dashboard.py::_invalidate_dashboard_cache` + `routers/analytics.py::_invalidate_analytics_cache_local` + `core/cache.py::_invalidate_expense_cache_local` | Three near-identical prefix-pop functions. Promote a `prefix_pop(cache, prefix)` helper in `core/cache.py` and have all three reuse it. |
| **Merge** | `routers/members.py` inline-≤100 path + `_member_batch_fn` background path; same in `invoices.py` and `proteins.py` | Single batch function feeding both inline and background callers via `core/bulk.py::bulk_runner(inline=…)`. |
| **Merge** | `frontend/src/lib/api.js::handleUnauthorized` and `frontend/src/webapp/webappmain.jsx::handleUnauthorized` | Diverged copies; consolidate in `lib/api.js`, ensure logout endpoint is called. |
| **Merge** | `frontend/src/lib/api.js::getCookie` and `frontend/src/components/FetchInterceptor.jsx::getCookie` | Re-export from `lib/api.js`. |
| **Rename** | `core/cache.py::register_*_invalidator` (four functions) | Replace with a single `cache_registry.register(channel, fn)` and assert non-None on listener startup. |
| **Rename / restructure** | `core/cache.py` (448 LOC, 25 functions, lowest cohesion 0.0855 in graph community `core-job`) | Split into `core/cache_lru.py` (LRUTTLCache + helpers), `core/cache_pubsub.py` (pg_notify listener), `core/cache_invalidators.py` (registration). Cohesion will rise mechanically. |
| **Rename / restructure** | `routers/members.py` (1131 LOC, 22 funcs, the largest router) | Split: `routers/members_crud.py`, `routers/members_bulk.py`, `routers/members_image.py`. Same for `routers/invoices.py` (787 LOC) — split out `pending_router` into its own file rather than the `include_router` re-mount at line 809. |
| **Remove** | `routers/contacts.py::map_contact_response` use of `__dict__.copy()` | Replace with `safe_orm_to_dict(c, _CONTACT_ALLOWED_FIELDS)`. |
| **Remove** | `Member.LastPaymentAmount`, `Member.LastPaymentDate`, `Member.RenewalReceiptNumber` columns | Phase-2 of WA-02 — schema fields no longer written; remove read-fallbacks first, then drop columns in a follow-up migration. |
| **Remove** | `BackgroundJob` rows older than 30 days; `OTPStore` rows past `expiresAt`; `RefreshToken` rows where `expiresAt < now()` | Add scheduled cleanup (pg_cron or `_periodic_token_cleanup` re-wired into `lifespan`). |

---

## Severity Roll-up (sorted Critical → Low, then Small → Large)

| # | Issue | Severity | Fix |
|---|---|---|---|
| 1 | `core/bulk.py:42-44` — `SET app.current_gym_id` instead of `set_config(true)` under PgBouncer | Critical | Small |
| 2 | `main.py:514-530` — `/admin/cache/*` is process-global, not gym-scoped | Critical | Small |
| 3 | `routers/members.py:608…872` — `_member_list_cache.clear()` wipes all tenants | High | Small |
| 4 | `models/Member.status_computed` never refreshed by time | High | Medium |
| 5 | `main.py::ContentSizeLimitMiddleware` trusts Content-Length header | High | Small |
| 6 | `routers/dashboard.py::get_dashboard_alerts` 3 uncached queries on hot path | High | Medium |
| 7 | `routers/dashboard.py::get_dashboard_stock_alerts` unbounded JOIN, uncached | High | Small |
| 8 | `routers/proteins.py::get_proteins` page_size=5000 + sync signed-URLs | High | Medium |
| 9 | `aadhaar_crypto.py::hash_aadhaar` legacy `gym_id=""` hashes — cross-tenant fingerprint | High | Medium |
| 10 | `frontend lib/api.js::handleUnauthorized` does not call `/logout` (refresh cookie alive 7 d) | High | Small |
| 11 | `routers/members.py::bulk_update_members` N×SELECT in one transaction | High | Medium |
| 12 | `main.py::SecurityHeadersMiddleware` `Cache-Control: no-store` on image proxies | High | Medium |
| 13 | `routers/auth.py::cleanup_expired_tokens` not scheduled in lifespan | High | Small |
| 14 | `services/member_service.py::process_member_creation` 5 round-trips + 2 pg_notify | High | Medium |
| 15 | `core/bulk.py` + `routers/{members,invoices,proteins}.py` inline-≤100 duplicates background batch fn | Medium | Medium |
| 16 | `routers/contacts.py::map_contact_response` uses `__dict__.copy()` (parity with DATA-02 missed) | Medium | Small |
| 17 | `core/audit_utils.py::audit_worker` no `ORDER BY createdAt` — lag metric wrong | Medium | Small |
| 18 | `routers/proteins.py::_resync_protein_quantity` O(lots) per write | Medium | Medium |
| 19 | `routers/expenses.py::get_expense_summary` cache key not date-normalised | Medium | Small |
| 20 | `routers/auth.py::reset_password / verify_otp` per-token attempts (re-issue resets counter) | Medium | Medium |
| 21 | `routers/dashboard.py::reconcile_payments` unbounded scan | Medium | Small |
| 22 | `core/csrf.py` race during `/api/auth/refresh` (cookie rotates faster than in-flight requests) | Medium | Medium |
| 23 | `core/audit_utils.py::log_audit` does not strip 12-digit sequences from free-text fields | Medium | Small |
| 24 | `models/auth.py::OTPStore` no scheduled cleanup | Medium | Small |
| 25 | `routers/auth.py::request_otp` SMTP-latency timing oracle | Medium | Medium |
| 26 | `aadhaar_crypto.py` no `ENCRYPTION_KEY_PREVIOUS` rotation path | Medium | Medium |
| 27 | `analytics.py` 6-month label loop produces collisions | Medium | Small |
| 28 | `routers/members.py::bulk_update_members` mass-assignment loop (latent — depends on schema tightness) | Medium | Small |
| 29 | `routers/proteins.py::_apply_protein_update` mass-assignment loop (same) | Medium | Small |
| 30 | `aadhaar_crypto.py::_DECRYPT_FAILURE_COUNT` is per-process | Medium | Medium |
| 31 | `main.py::RequestIPMiddleware` checks immediate hop only | Medium | Medium |
| 32 | `core/cache.py` registration globals — fragile import-order contract | Medium | Medium |
| 33 | `models/Member.LastPayment*` denormalised but never written | Medium | Medium |
| 34 | `BackgroundJob` rows never reaped | Medium | Small |
| 35 | `routers/staff.py::get_staff` no caching | Medium | Small |
| 36 | `routers/members.py` 22 funcs / 1131 LOC — split required for cohesion (community `routers-protein` cohesion=0.030) | Medium | Large |
| 37 | `core/cache.py` 25 funcs / 448 LOC — split required (community `core-job` cohesion=0.086) | Medium | Large |
| 38 | `core/dependencies.py::get_current_gym` per-request `set_config` round-trip | Medium | Large |
| 39 | `routers/branch_details.py::get_all_branch_details` no cache for include_logo path | Medium | Small |
| 40 | `routers/invoices.py::bulk_create_invoices` flush-per-row identity-map growth | Medium | Medium |
| 41 | `frontend NewAdmission/ReAdmission/Renewal` duplicated form helpers | Medium | Medium |
| 42 | `main.py::lifespan::ensure_audit_partitions` re-raise prevents recovery | Medium | Small |
| 43 | `main.py::SecurityHeadersMiddleware` + `HSTSMiddleware` separate stacks | Low | Small |
| 44 | `main.py::CORSMiddleware` allow `X-Database-Name` (legacy) | Low | Small |
| 45 | `main.py::GZipMiddleware` includes `/api/auth/login` body | Low | Medium |
| 46 | `routers/audit.py::get_audit_logs` re-scrub on read missing | Low | Small |
| 47 | `frontend FetchInterceptor.jsx::getCookie` duplicate | Low | Small |
| 48 | `routers/proteins.py::calculate_selling_price` formula open-coded in 3 places | Low | Small |
| 49 | `core/cache.py` `get_gym_settings` mentioned in docstring but not defined | Low | Small |
| 50 | `routers/members.py::PATCH /members/update` and `routers/proteins.py::PATCH /proteins/update` legacy body-ID compat endpoints | Low | Small (after Q3 2026) |
| 51 | `core/security.py::decode_access_token` previous-key kwargs reuse | Low | Small |
| 52 | `routers/auth.py::login_for_access_token` revokes all sessions on every login (intentional but bad UX) | Low | (Accepted) |
| 53 | `routers/dashboard.py:14` doc says 60 s TTL; code uses 120 s | Low | Small |
| 54 | `routers/dashboard.py::get_recent_activity` returns `member.Name` (PII) to MANAGER | Low | Small |
| 55 | `core/cache.py::get_expense_summary_cache` thin wrapper around `_expense_cache` | Low | Small |
| 56 | `core/cache.py::_orm_to_dict`, `_dict_to_namespace` thin wrappers | Low | Small |

---

## Cross-references (Graph)

- **Top-criticality flows** (graph `flows` table, criticality DESC): `create_member` (0.78), `create_expense` (0.77), `update_expense` (0.77), `login_for_access_token` (0.77), `staff_login` (0.77), `refresh_access_token` (0.76), `export_members` (0.75), `bulk_create_expenses` (0.75), `WebappMain` (frontend, 0.73). All `create_*` flows touch the bulk/audit/notify amplification chain in §4. The auth flows touch the rate-limit and CSRF rotation issues in §5.
- **Lowest-cohesion communities**: `webapp-handle` (313 nodes, cohesion 0.097), `core-job` (86 nodes, 0.086) — both split candidates in *Files to Remove, Rename, or Merge*.
- **Top hub functions** (`risk_index` caller_count): `core/format_utils.py::parse_date` (36 callers), `core/audit_utils.py::log_audit` (20), `core/format_utils.py::format_date` (14). All untested (`test_coverage='untested'`) — high blast radius if any signature changes; tests should be added before any refactor in §3.
- **Security-relevant nodes (graph)**: 40 nodes, 38 of which `test_coverage='untested'`. Five at `risk_score=0.85`: `verify_password`, `get_password_hash`, `create_access_token`, `_create_refresh_token`, `handleUnauthorized` (frontend). All five appear in this audit's findings.

---

## Why the previous audits did not catch these

Per the saved audit-progress memory, prior rounds resolved every issue logged in `PRODUCTION_READINESS_AUDIT_v2.md`. The findings above are net-new from this pass and concentrate in three categories the v2 list did not enumerate:

1. **Multi-tenant cache hygiene** — global `clear()` calls and `/admin/cache/*` lacking gym scope.
2. **PgBouncer transaction-mode contract violations** — `core/bulk.py::SET` versus `set_config(..., true)` everywhere else.
3. **Time-decaying denormalised fields** — `Member.status_computed` and `Member.LastPayment*` that were "fixed" by ceasing writes but never had a refresh strategy added.
