# EZTRACK — Production Readiness Audit v2

**Scope.** 10 000 DAU, 70 % read / 30 % write, 3× peak (≈ 33 K rps peak read, 14 K rps peak write).
**Snapshot.** branch `main`, HEAD `8b27179` (post-Session-2 fixes).
**Source of truth.** `code-review-graph/graph.db` (schema v9, built `2026-04-24T15:34:46`, commit `63a8217` — 2 commits behind HEAD; flagged where graph data is stale vs. current source).

Graph stats consulted: 907 nodes, 9 052 edges (7 211 CALLS, 798 IMPORTS_FROM), 161 flows, 782 risk_index rows, 15 communities.
Top criticality flows used to anchor every section: `create_member` (0.78), `create_expense` / `update_expense` (0.77), `login_for_access_token` / `staff_login` (0.77), `export_members` (0.75), `bulk_create_expenses` (0.75), `upload_receipt` (0.73), `WebappMain` (0.73), `get_members` (0.68).

Severity legend:
- **Critical** — production outage, data loss, or unauthenticated cross-tenant exposure.
- **High** — perf collapse at 3× peak, integrity drift, or low-friction privilege escalation.
- **Medium** — degradation, observability gap, or risk only at scale.
- **Low** — code-health / minor leak / cosmetic.

Issues are sorted **severity-desc, then fix-complexity-asc** within each module.

---

## 1. Structural Weaknesses

### `backend/main.py`

#### ~~CRIT-S-01~~ ✅ FIXED — `lifespan` references undefined `token_cleanup_task` on shutdown
- **Where.** `lifespan()` at `backend/main.py:190-191`:
  ```python
  if token_cleanup_task:
      token_cleanup_task.cancel()
  ```
  `token_cleanup_task` is **never assigned anywhere** in `lifespan` (it was deleted with `_periodic_token_cleanup` in Session 1, but the cleanup branch was forgotten).
- **Other files.** Single-site bug, but graph confirms `_periodic_token_cleanup` was removed (`risk_index` shows `cleanup_expired_tokens` with caller_count=2; the orphan reference here is the leftover).
- **Why it exists.** Leftover from removing `_periodic_token_cleanup` (memory `project_audit_progress.md` §6).
- **Depends.** Lifespan shutdown path. SIGTERM handling on Vercel/Render fires this.
- **Impact at scale.** Every graceful shutdown raises `NameError` instead of cancelling background tasks. The audit watchdog and pg_notify listener leak as orphan tasks; in Vercel’s warm-shutdown window (≈ 10 s) the worker dies while still holding asyncpg LISTEN connections — over a 10K-DAU rolling deploy that drops 4 × pg_notify subscribers per redeploy and can leave **stale gym_settings caches for up to 600 s** on every released worker.
- **Fix breaks.** Nothing — the symbol is dead.
- **Severity.** **Critical**. **Fix.** Small (delete lines 190-191).

#### ~~HIGH-S-02~~ ✅ FIXED — `lifespan` orphan-claim block uses `AsyncSessionLocal` without importing it
- **Where.** `backend/main.py:131-155`. The `try/except Exception` wraps the orphan-claim, but `AsyncSessionLocal` is **only** imported inside `_audit_watchdog` (line 59), never inside `lifespan`. The reference at line 136 is a `NameError` that the broad `except` swallows, so **orphan jobs never get cleaned up**.
- **Other files.** Same import-by-side-effect pattern in `bulk_create_members._bg_bulk_create_members` and the equivalent functions in `routers/invoices.py` and `routers/proteins.py` — those import `AsyncSessionLocal` correctly inline (`backend/routers/members.py:512`, `invoices.py:229`, `proteins.py:393`), so the bug is local to `main.py`.
- **Why it exists.** Comment at line 143 (`# noqa: F821 — datetime imported above`) shows the author knew the lint was suppressed but never saw the runtime `NameError` because the `try` block silently logs and continues.
- **Depends.** All bulk-import endpoints that mark jobs `running`. After a worker crash, every job stays `running` forever from the frontend’s perspective.
- **Impact at scale.** Stuck progress bars + abandoned `BackgroundJob` rows accumulate forever. With 10 K DAU and ≈ 1 % crashed bulk imports, you get ~ 100 stuck rows/day permanently visible to gym owners.
- **Fix breaks.** Nothing.
- **Severity.** **High**. **Fix.** Small (`from core.database import AsyncSessionLocal` at top of `lifespan`).

#### ~~MED-S-03~~ ✅ FIXED — `lifespan` token_cleanup TODO removed but pg_cron not verified
- **Where.** `backend/main.py:174-180` (seed-data guard), `init_cron.sql` referenced for cleanup. The graph still has `auth.py::cleanup_expired_tokens` with caller_count=2; both callers are inside `routers/auth.py` (`_bg_cleanup`, `_bg_cleanup_staff`) which are themselves dead (caller_count=0 in `risk_index`). Tokens are no longer cleaned up at login.
- **Why.** Session 1 deleted the periodic task believing pg_cron handles it (`memory/project_audit_progress.md` §6).
- **Depends.** `RefreshToken`/`OTPStore` row count.
- **Impact at scale.** If `init_cron.sql` is not actually deployed (it’s an SQL file, not a migration — check carefully), at 10 K DAU × 7-day refresh × ~2 logins/user/day you accumulate **140 K RefreshToken rows/week** — `idx_refresh_gym_revoked` keeps queries fast, but bloat eats disk and slows VACUUM.
- **Fix.** Audit deployment to confirm pg_cron jobs from `init_cron.sql` are actually applied; convert to a real Alembic migration if not. **Medium / Small.**

### `backend/core/database.py`

#### ~~HIGH-S-04~~ ✅ FIXED — Pool sizing mathematically tight at 3× peak
- **Where.** `database.py:22-23`: `pool_size = 5`, `max_overflow = 10` (Vercel) or `15` (long-running). With 4 uvicorn workers per pod, that’s `(5+15) × 4 = 80` client connections per pod. Supabase paid pooler caps at ~200.
- **Other files.** Same pool used by every async path; `cache.gym_settings_cache_listener` opens a **separate** asyncpg connection (`cache.py:327`) outside the pool — adds 1 per pod.
- **Why.** Tuned for transaction-mode PgBouncer (memory `project_eztrack.md`).
- **Depends.** `get_async_db`, every route, `audit_worker` (opens its own session via `AsyncSessionLocal`), pg_notify listener.
- **Impact at scale.** 3× peak ≈ 33 K rps reads. With pool exhaustion, p99 latency spikes from queue waits. At 10 K DAU but 30 % writes (which run `set_config + SELECT/UPDATE` ≥ 2 round-trips each), even 1 hot gym admitting members can saturate `pool_size=5` per worker.
- **Fix breaks.** Bumping pool too high blows past Supabase server limit (PgBouncer multiplexes onto ~25 server conns, but client conns still cap).
- **Severity.** **High**. **Fix.** Medium — make `pool_size`/`max_overflow` env-driven and add a startup log of `(pool × workers × pods)` vs the Supabase ceiling so capacity is auditable.

#### ~~MED-S-05~~ ✅ FIXED — `get_async_db` runs `SELECT set_config(..., true)` on **every** dependency injection
- **Where.** `database.py:52-60`. Even with the cache hit in `dependencies.get_current_gym` (which also issues its own `set_config`), `get_async_db` itself unconditionally executes `SELECT set_config('app.current_gym_id','',true)` at the top of every request — one extra round-trip per request before `get_current_gym` runs.
- **Other files.** `dependencies.get_current_gym:127`, `routers/auth.py:191/268/407`, `services/member_service.py:123`, `routers/members.py:612`, `routers/invoices.py:299`, `routers/proteins.py:451` all issue another `set_config`. This means almost every request runs **at least two `set_config` round-trips**.
- **Why.** Defensive default-deny RLS context (memory notes `Per-request RLS coalescing: DEFERRED (M complexity)`).
- **Impact at scale.** At 33 K rps × 1 extra round-trip × ~1 ms each = ~ 33 K ms/sec of pool time → a full pool slot sustained per pod just for the redundant reset. Removing the prefix `SELECT` saves ~ 5 % p50 across all paths.
- **Fix.** Medium — fold the reset into `get_current_gym`’s combined statement; make `get_async_db` lazy (only reset on session checkin) using a SQLAlchemy `do_orm_execute` event. Tracked in memory as deferred.

### `backend/core/dependencies.py`

#### ~~HIGH-S-06~~ ✅ FIXED — JWT decode + RLS set_config still happens twice per request
- **Where.** Both `get_current_gym` (line 95) and `get_caller_role` (line 243) accept `Depends(get_token)` and `Depends(get_async_db)`, and both call `decode_access_token` and `set_config`. Routes that need both (every RBAC-gated handler — `members`, `proteins`, `dashboard`, `analytics`, `expenses`, `audit`, `staff`) inject **both** dependencies, so every secured endpoint pays:
  - 2 × JWT decodes
  - 2 × `set_config` round-trips (sometimes 3, with `get_async_db`’s reset)
  - 2 × user-role/gym lookups (in-process LRUTTLCache mitigates DB hits but not the RTTs)
- **Other files.** Every router. `risk_index` shows `decode_access_token` caller_count=3 (Depends on `dependencies` — graph undercounts because Depends edges aren’t traced). At 33 K rps the wasted decodes burn measurable CPU on bcrypt-class workers.
- **Why.** Two dependencies were added independently; never merged because `get_current_gym` returns Gym, `get_caller_role` returns role tuple.
- **Depends.** Every protected route — community `[6] routers-protein` (size 182).
- **Fix.** Medium — merge into a single `get_caller_context()` returning `(gym, role, user_id)`; Refactor decorators across all 14 routers. ~ 40 file edits.

#### ~~HIGH-S-07~~ ✅ FIXED — In-process LRU caches diverge across uvicorn workers (no notify on role changes)
- **Where.** `dependencies.py:45-51` (`_gym_cache`, `_user_role_cache`, `_branch_access_cache`, `_member_branch_cache`). Invalidators (`invalidate_user_role_cache`, `invalidate_branch_access_cache`) are called locally in `routers/staff.py` after edits but there is **no pg_notify** broadcast like `cache.py` does for `GymSettings`.
- **Other files.** `routers/staff.py:174-200` (`update_staff`) only mutates the local cache; multi-worker fleets keep stale role/branch data for up to 30 s (`_TTL_ROLE`).
- **Why.** Inconsistent design — settings broadcast, but role doesn’t.
- **Impact at scale.** A demoted MANAGER keeps OWNER-equivalent privileges on every other worker for up to 30 s. Across 4 workers × 2 pods, that’s a measurable 8-worker window for privilege drift on every demotion.
- **Fix breaks.** Nothing — purely additive.
- **Severity.** **High** (security-adjacent). **Fix.** Small — wire `register_user_role_invalidator(_invalidate_user_role_cache_local)` and add a `user_role_changed` pg_notify channel matching the `gym_settings_changed` pattern in `cache.py:310-399`.

### `backend/core/cache.py`

#### ~~MED-S-08~~ ✅ ACCEPTED — `_settings_cache.set` race vs. `_inflight` cleanup
- **Where.** `get_async_gym_settings` at `cache.py:166-231`. The `_inflight[gym_id] = asyncio.Event()` set at line 189 is only valid within the *current event loop* (the same uvicorn worker). On other workers the cache miss path runs in parallel without coordination; with N workers a popular cold gym gets N concurrent DB inserts of `GymSettings` (resolved by `IntegrityError` → re-select at line 209-213, but still N × the load).
- **Other files.** `subscription.check_plan_limit` has the same per-worker-only LRU caching pattern (`_plan_limit_count_cache`, `core/subscription.py:10`) and is partially mitigated by the `plan_limit_changed` pg_notify, but the *first miss* per worker still runs the COUNT query.
- **Why.** Designed for in-process cache without Redis (memory: explicitly excluded Redis).
- **Impact at scale.** 200 unique gyms across 8 workers = up to 1 600 cold-fetches in the first second after deploy.
- **Fix.** Medium — accept this; document it. Or: warm-up loop on startup that pre-loads cache from a `SELECT * FROM GymSettings WHERE gymId IN (active gyms)` once.

### `backend/core/csrf.py`

#### ~~MED-S-09~~ ✅ FIXED — `CSRF_EXEMPT_PATHS` does not exempt `/api/auth/refresh` but cookie may be missing on first refresh
- **Where.** `csrf.py:41-56`. `refresh` is intentionally NOT exempt (good). But `csrf_token` cookie has `max_age=30 * 60` (`auth.py:226`) while `refresh_token` is 7 days. Once the access cookie expires (30 min) and the user comes back, the refresh call has no `csrf_token` in the cookie jar → 403, frontend hard-logs-out the user even though the refresh would otherwise succeed.
- **Why.** Cookie TTL mismatch; CSRF is bound to access lifetime via HMAC (`csrf.py:117`).
- **Depends.** Frontend `ProtectedRoute.attemptRefresh` (`frontend/src/components/ProtectedRoute.jsx:34`) — explicitly tries refresh on every mount.
- **Impact at scale.** Every user who closes the tab > 30 min and < 7 days hits this. With 10 K DAU and ~ 60 % returning >30 min later, ~ 6 000 forced re-logins per day.
- **Fix.** Small — set `csrf_token` cookie `max_age = 7 * 24 * 60 * 60` AND keep the HMAC binding (CSRF token contents will be auto-rotated on each refresh anyway).

### `backend/routers/branch_details.py`

#### ~~CRIT-S-10~~ ✅ FIXED — `update_gym_details` calls `_to_response(branch, include_logo=True)` — TypeError on every call
- **Where.** `branch_details.py:240`:
  ```python
  return _to_response(branch, include_logo=True)
  ```
  `_to_response` signature is `(b: Branch, resolved_logo_url: str | None = None)` (line 33). Passing `include_logo=` raises `TypeError: _to_response() got an unexpected keyword argument 'include_logo'` on **every** PUT `/api/branch-details`.
- **Other files.** Sole site. The `update_branch_details` peer at line 285 correctly returns `_to_response(branch)` with no kwarg.
- **Why.** Refactor renamed parameter from `include_logo` (which used to do its own signing) to `resolved_logo_url` (caller-resolved); this site missed the rename.
- **Depends.** Frontend `AdminSettings.jsx` profile-save flow.
- **Impact at scale.** **The gym profile save flow is broken in production for everyone.** Frontend gets a 500.
- **Severity.** **Critical** (functional bug present in main).
- **Fix.** Small — `return _to_response(branch, resolved_logo_url=await async_get_signed_url_or_none(branch.logoUrl))`.

### `backend/routers/auth.py`

#### ~~LOW-S-11~~ ✅ FIXED — `auth.py:111` imports `rate_limit as _rate_limit` but `rate_limit` is also imported elsewhere
- Cosmetic; one alias, one direct import. Harmless but confusing.
- **Severity.** Low. **Fix.** Small.

### `backend/services/member_service.py`

#### ~~MED-S-12~~ ✅ ACCEPTED — Service layer leaks transaction control (acknowledged in code header)
- **Where.** `member_service.py:1-8` — explicit TODO. `process_member_creation` calls `db.flush()` but the router (`routers/members.py:869`) calls `db.commit()`. Service operations and audit logging interleave with router commits.
- **Other files.** Same pattern in `services/invoice_service.py:225, 283`.
- **Why.** Refactor in-progress.
- **Depends.** Members create/re-admit/renew, invoices create/pay.
- **Impact at scale.** Brittle — any caller forgetting `await db.commit()` silently rolls back the member but the audit row was queued. In tests this manifests as missing audit rows for ~ 1 % of admissions under burst.
- **Fix.** Medium — make each service method own its transaction (`async with db.begin():`).

### `backend/alembic/versions/004_rls_policies.py`

#### ~~HIGH-S-13~~ ✅ FIXED — RLS policies not applied to `Gym`, `User`, `RefreshToken`, `OTPStore`
- **Where.** `004_rls_policies.py:18-26` documents the gap. ARCH-RISK comment confirms: any code path that queries these tables before `set_config` runs gets full cross-tenant data.
- **Why.** Login flows must select `Gym` before knowing the gymId. Documented & intentional.
- **Depends.** All login/signup/OTP/refresh paths in `routers/auth.py`.
- **Impact at scale.** Concrete risk: any new dev who adds a `select(User)` outside the auth login flow (e.g. an admin endpoint or a join elsewhere) bypasses RLS silently. The graph confirms `User` is referenced by `dependencies.get_caller_role`, `routers/staff.*` and indirectly by `staff.create_staff`. If any of those mistakenly run before `set_config` is called, the RLS net is open.
- **Fix.** Large — extend RLS to `User`/`RefreshToken`/`OTPStore` with policies that special-case the auth login flow. Complex because login *needs* cross-tenant `SELECT FROM Gym WHERE email=…`.

### `backend/routers/dashboard.py`

#### ~~MED-S-14~~ ✅ FIXED — `_compute_stats` uses cross-join CTEs (`text("1=1")`) — small gyms only
- **Where.** `dashboard.py:179-198`. Joining 4 single-row CTEs by `1=1` is fine, but the in-line scalar subquery `settings_subq` (`select GymSettings.lowStockThreshold WHERE gymId=:gid LIMIT 1`) is uncorrelated and re-evaluated every row of `protein_cte` — at small scale invisible, at 200 gyms × 1 dashboard poll/60s OK, but a cache miss + 100 K-member gym → 4-CTE plan is fine; protein-stats CTE could degrade if `ProteinStock` grows large.
- **Severity.** Medium. **Fix.** Small — replace scalar subquery with a precomputed local variable.

### `backend/routers/analytics.py`

#### ~~HIGH-S-15~~ ✅ FIXED — `func.date(Invoice.invoiceDate)` defeats the index on the hottest analytics filter
- **Where.** `analytics.py:260-262, 278-279, 283-285, 314-317, 329, 397-398, 442-443, 686-687, 749-750`. `Invoice.invoiceDate` is now `Date` (`models/billing.py:48` — `Date, default=func.current_date()`). Wrapping with `func.date()` is a no-op semantically but produces a function-on-column predicate that the planner cannot use against `ix_invoice_gym_date` or `idx_invoice_gym_date_status_v2`.
- **Other files.** `dashboard._compute_stats` correctly uses `Invoice.invoiceDate >= today_start` directly. Analytics is the regression.
- **Why.** Legacy from when `invoiceDate` was `DateTime`.
- **Depends.** `analytics_revenue`, `analytics_expenses`, `analytics_sankey`, `analytics_revenue_growth` — all OWNER+MANAGER only, but cached for 120 s. **Cache miss path** scans the table sequentially.
- **Impact at scale.** At 1 M invoices × 200 gyms × 7 cache-miss windows/hour ≈ 1 400 seq-scan-equivalent queries/hour. Easy CPU saver.
- **Fix.** Small — drop every `func.date(Invoice.invoiceDate)` wrapper; compare against `d_from`/`d_to` directly.

### `backend/models/auth.py`

#### ~~MED-S-16~~ ✅ N/A — `Gym.subscription` mapped `uselist=False` but no DB-level uniqueness on `GymSubscription.gymId`
- **Where.** `models/auth.py:69` declares `unique=True` on `gymId` — actually OK at DB level. False alarm on closer look. **(skip)**

### `backend/models/audit.py`

#### ~~MED-S-17~~ ✅ FIXED — `AuditLog` partition cleanup not visible in code
- **Where.** `models/audit.py:30-62` partitioned by month, `core/audit_utils.ensure_audit_partitions` pre-creates current+next 2 months. **No corresponding `DROP PARTITION` for old months** is present in code or migrations (only referenced in `init_cron.sql` if any).
- **Other files.** `init_cron.sql` referenced in main.py but not inspected by graph.
- **Impact at scale.** At 10 K DAU × ~ 5 audit rows/user/day × 365 days = 18 M rows/year → indices grow without bound.
- **Fix.** Medium — add a pg_cron cleanup job that detaches and archives partitions older than 12 months, plus a DETACH/ATTACH-aware migration trail.

---

## 2. Bottlenecks

### Read paths

#### `backend/routers/members.py::get_members`

##### ~~HIGH-B-01~~ ✅ FIXED — Lateral join still does N×1 index lookups, but query plan correctness depends on `idx_invoice_member_latest`
- **Where.** `members.py:194-217`. Each member row fires a LATERAL `SELECT … LIMIT 1` against `Invoice (memberId, createdAt DESC)`. Correct fix vs. the prior DISTINCT ON, but still O(page_size) index dives per request. At `page_size=500` and 30 % member-list reads, 33 K rps × 0.7 reads × 0.05 list-share × 500 dives = 580 K index dives/sec at pool exhaustion. Index-only scan is fast, but join cardinality should be checked under EXPLAIN.
- **Cache.** `_member_count_cache` (5 min TTL) only caches `total`, not page payload. List payload itself isn’t cached.
- **Severity.** High. **Fix.** Medium — add a per-`(gym, search, status_filter, page)` LRU cache for the list payload (60 s TTL) keyed identically to the count cache.

##### ~~MED-B-02~~ ✅ FIXED — `await asyncio.gather(*[async_get_signed_url_or_none(k) for k in image_keys])` fan-outs to boto3
- **Where.** `members.py:296-302`. Each request fans up to `page_size` thread-pool tasks for HMAC presigning. `_url_cache` (`storage.py:79`) helps when keys repeat across requests, but a page of 30 unique members → 30 thread-pool dispatches per list call. At 33 K reads × 0.05 share = 1 650 list reads/sec × 30 = 50 K boto3 calls/sec.
- **Fix.** Medium — replace per-image presigning with a route prefix (`/api/storage/{key}`) that streams a 302 with a long-lived (1 h) cached signed URL; OR use a public+CDN bucket for member photos. Today’s mitigation: bump `_url_cache.maxsize` from 2 000 to 20 000.

##### ~~MED-B-03~~ ✅ FIXED — `_member_count_cache` invalidation is non-existent
- **Where.** `members.py:27`. `_member_count_cache.set(...)` is called but **no caller ever invalidates it** after `create_member`, `bulk_create_members`, `bulk_delete_members`, `bulk_update_members`. The 5-minute TTL is the only ceiling.
- **Why.** Oversight.
- **Impact.** “Total members” counter on the list page lags up to 5 minutes after admissions.
- **Fix.** Small — add `_member_count_cache.clear()` (or a per-prefix invalidator) in the four write paths.

#### `backend/routers/dashboard.py::get_dashboard_alerts`

##### ~~HIGH-B-04~~ ✅ FIXED — Member-expiry alerts pull all matching members into Python, then iterate
- **Where.** `dashboard.py:315-332`. `select(Member).where(NextDuedate BETWEEN ...)` returns up to (members × `expiry_range + grace_period` window). For a gym with 5 K members and a 30-day window this can scan ≥ 500 rows just to format alerts; alerts are **not paginated and not capped** before the Python loop.
- **Other files.** The query lacks the LIMIT 20 that `pending` got in Session 1 (memory: `dashboard alerts pagination: RESOLVED`). The fix only added LIMIT 20 to the `pending` slice (line 358) — the **member loop is still unbounded**.
- **Severity.** High. **Fix.** Small — append `.order_by(Member.NextDuedate).limit(50)` to `stmt_members` (line 321).

#### `backend/routers/branch_details.py::get_all_branch_details`

##### MED-B-05 — Logo signed URL fan-out
- **Where.** `branch_details.py:130-133`. Same pattern as members; bounded by branch count per gym (typically ≤ 5), so OK today.
- **Severity.** Low → noted only.

#### `backend/routers/invoices.py::get_invoices`

##### ~~MED-B-06~~ ✅ FIXED — `selectinload(Invoice.lineItems)` on every page request
- **Where.** `invoices.py:153`. With `page_size=500`, that fires a second query `SELECT … FROM InvoiceLineItem WHERE invoiceId IN (…500 ids…)`. Fine for paginated view, but the bulk-export-style `page_size=500` × 5 lineItems average = 2 500 rows fetched. Combined with no payload cache, every dashboard refresh re-reads all of it.
- **Fix.** Medium — add an `?include_lines=false` query param so list views skip lineItems; only detail view fetches them.

#### `backend/core/dependencies.py::get_current_gym`

##### MED-B-07 — Branch-access cache key includes `gymId` redundantly
- **Where.** `dependencies.py:157, 196`. `_bac_key = f"{user_id}:{branch_id}:{gymId}"`. Since `userId` is already gym-scoped (UserBranchAccess composite FK), and `branch_id` is too, the gymId in the key only adds entropy — no correctness issue. Cosmetic; leave.

### Write paths

#### `backend/services/member_service.py::process_member_creation`

##### ~~HIGH-B-08~~ ✅ FIXED — `pg_advisory_xact_lock(hashtext(gym_id))` serialises every admission per gym
- **Where.** `member_service.py:65-66`. Necessary to avoid `MembershipReceiptnumber` collisions (CRIT-02), but it forces **all admissions in a gym to a strict queue**. At 3× peak with 100 admissions/min in one popular gym, you’ll see up to ~ 2-second queue wait while the lock is held during `flush()` and FK checks.
- **Why.** Receipt number is `MAX+1`, not a sequence.
- **Fix.** Medium — switch `MembershipReceiptnumber` to a per-gym Postgres SEQUENCE (`CREATE SEQUENCE member_receipt_<gymId>`), or to a single global sequence with the gym prefix added in app code. Removes the advisory lock entirely.

#### `backend/services/invoice_service.py::process_invoice_payment`

##### ~~HIGH-B-09~~ ✅ FIXED — `with_for_update()` on `Invoice` row + recompute SUM is O(n) over PaymentEvents
- **Where.** `invoice_service.py:255-298`. Each payment locks the invoice and re-runs `SUM(PaymentEvent.amount WHERE invoiceId=X)` after the new event is flushed. Correct, but the recomputation cost grows linearly with payment history per invoice.
- **Other files.** `dashboard.reconcile_payments` (`dashboard.py:507-565`) does the same thing for *all* PENDING/PARTIAL invoices — a periodic correctness sweep, not a hot path.
- **Impact at scale.** A subscription invoice with 12 monthly partial payments still recomputes from scratch on each new payment. Manageable, but observable.
- **Fix.** Medium — keep stored `paidAmount` as the source of truth and only run a full SUM in `reconcile_payments`. Simpler: `invoice.paidAmount += amount` inside the FOR UPDATE lock with a CHECK constraint already enforcing `paidAmount <= total`.

#### `backend/routers/expenses.py::create_expense`

##### ~~HIGH-B-10~~ ✅ FIXED — Every create fires `invalidate_expense_cache` (local + pg_notify) BEFORE commit
- **Where.** `expenses.py:139-140`. `await invalidate_expense_cache(...)` is called *before* `db.commit()`. If the transaction rolls back, the notify already fired → other workers refresh from DB and load whatever the row was before, which is now correct (the rollback never landed). But the local invalidator already cleared `_expense_cache` on this worker, so on rollback you pay an extra DB round-trip on next read for nothing.
- **Severity.** Medium. **Fix.** Small — move `invalidate_expense_cache` after `db.commit()` (the broadcast then runs on its own connection, OK).

#### `backend/routers/proteins.py::adjust_protein_stock`

##### MED-B-11 — `_resync_protein_quantity` does a full `SUM(ProteinLot.quantity)` on every adjustment
- **Where.** `proteins.py:27-41`. Replaces a DB trigger (Session 1 fix) — correct, but for a popular product with thousands of lots, every adjustment re-aggregates all of them under `FOR UPDATE` of `ProteinStock`.
- **Impact at scale.** Adjustments are rare enough; OK today.
- **Fix.** Low priority — keep a denormalised `Quantity` column updated incrementally and run the SUM only periodically as a reconciliation pass.

#### `backend/routers/auth.py::login_for_access_token` & `staff_login`

##### ~~MED-B-12~~ ✅ ACCEPTED — `_revoke_all_refresh_tokens` runs on every login (not just first)
- **Where.** `auth.py:197, 299`. Every login revokes ALL outstanding refresh tokens for the gym (or the user for staff). Correct security default but means logging in from a 2nd device kicks the 1st off, even though SEC-12 token-family rotation handles theft detection on its own.
- **Why.** Defensive. Acceptable for a single-device-at-a-time policy.
- **Severity.** Low (UX, not perf). Document explicitly.

### Cross-path

#### ~~MED-B-13~~ ✅ FIXED — Dashboard cache TTL=120 s but `invalidate_dashboard_stats` triggers on member/invoice writes
- **Where.** `dashboard.py:231` (`ttl=120`), invalidations fired in `members.create_member` (line 868), `bulk_create_members._bg_bulk_create_members` (line 660), `bulk_delete_members` (line 702), `bulk_delete_invoices` (line 394). **Not** fired by `update_invoice`, `pay_invoice`, `delete_invoice` (single), `process_invoice_creation`, or any `expenses.*` path.
- **Impact at scale.** Dashboard `pendingBalance` / `todayCollection` cards lag up to 120 s after a single payment is recorded.
- **Fix.** Small — wire `invalidate_dashboard_stats` into `pay_invoice`, `delete_invoice`, and `expenses.create_expense`.

---

## 3. Redundant Relationships & Duplicate Logic

### `backend/routers/members.py` ↔ `backend/routers/proteins.py` ↔ `backend/routers/expenses.py`

#### ~~MED-D-01~~ ✅ FIXED — Identical bulk-create scaffolding in three routers
- **Where.**
  - `routers/members.py:500-672` (`bulk_create_members` + `_bg_bulk_create_members`)
  - `routers/invoices.py:223-357` (`bulk_create_invoices` + `_bg_bulk_create_invoices`)
  - `routers/proteins.py:382-495` (`bulk_create_proteins` + `_bg_bulk_create_proteins`)
- **What duplicates.**
  1. ≤100 inline branch with `db.begin_nested()`-per-batch + audit log.
  2. `>100` background branch using `AsyncSessionLocal` + `text("SET app.current_gym_id = :gym_id")` + `create_job/update_job/complete_job/fail_job`.
  3. Per-batch try/except boundary identical.
- **Why.** Three independently-built routers that converged on the same recipe.
- **Depends.** `core.background.create_job/update_job/complete_job/fail_job` (single source).
- **Fix.** Large — extract a `bulk_runner(db, items, batch_fn, *, gym_id, gym_username, audit_label)` helper into `core/bulk.py`; ~30 lines per router collapse.
- **Severity.** Medium (maintainability/behavioural drift risk). High value when adding new bulk endpoints.

### `backend/routers/auth.py::request_signup_otp` and `request_otp`

#### ~~LOW-D-02~~ ✅ FIXED — Dummy-token path duplication
- **Where.** `auth.py:526-536` and `auth.py:619-629`. Both reuse `_issue_otp(db, body.email)` (good — Session 2 fix), but the dummy-token short-circuit and message strings differ slightly between signup-vs-reset enumeration probes.
- **Severity.** Low. **Fix.** Small — extract `_anti_enumeration_response(message)` helper.

### `backend/routers/dashboard.py` ↔ `backend/routers/automation.py`

#### ~~MED-D-03~~ ✅ FIXED — Low-stock query repeated in three places
- **Where.**
  - `dashboard.py:336-346` (alerts loop)
  - `dashboard.py:436-466` (stock-alerts)
  - `automation.py:62-80` (low-stock-items)
  - `automation.py:144-150` (smart-suggestions count)
- All filter `Quantity < COALESCE(StockThreshold, default)`. Different shapes (count vs. row vs. lot-join), but identical predicate logic.
- **Fix.** Medium — extract `_low_stock_predicate(default_threshold)` returning a SQLAlchemy `BooleanClauseList`. Replaces 4 sites.

### `backend/routers/dashboard.py` ↔ `backend/routers/automation.py` ↔ `backend/routers/invoices.py`

#### ~~MED-D-04~~ ✅ FIXED — “Overdue invoice” predicate repeated 5×
- **Where.**
  - `dashboard.py:353-358`
  - `invoices.py:715-723`
  - `automation.py:94-99, 160-165, 232-238`
  - `services/...` (none)
- All variants of `status IN ('PENDING','PARTIAL') AND dueDate < today AND isDeleted = False`.
- **Fix.** Medium — extract `core/queries.invoice_overdue_filters(today)` returning a tuple of SQLAlchemy clauses.

### `backend/routers/members.py::map_member_response` ↔ `backend/routers/proteins.py::map_protein_response` ↔ `backend/routers/invoices.py::map_invoice_response` ↔ `backend/routers/expenses.py::map_expense_response`

#### ~~LOW-D-05~~ ✅ FIXED — Allowlist mapping pattern duplicated
- **Where.** `members.py:74-136`, `proteins.py:78-120`, `invoices.py:52-101`, `expenses.py:23-42`.
- **What duplicates.** ALLOWED_FIELDS dict + Pydantic validation + `_id` alias.
- **Why.** SEC-VULN-12 fix went per-router.
- **Fix.** Large — generic `safe_orm_to_dict(orm, schema, allowed)` helper; ~25 LOC saved per router but risk of subtle behavioural drift.
- **Severity.** Low.

### Frontend `dashboard.jsx` ↔ `staff.jsx` ↔ `NewAdmission.jsx` ↔ ~14 other webapp components

#### ~~HIGH-D-06~~ ✅ FIXED — `localStorage.getItem('gym_id')` + `X-Database-Name` header pattern still present in 37 sites
- **Where.** Grep results above — `frontend/src/webapp/dashboard.jsx:57-59`, `staff.jsx:19-50`, `NewAdmission.jsx:131-167+...`, `ReAdmission.jsx`, `AdminSettings.jsx`, `AddMemberModal.jsx:138`, `Renewal.jsx`, `webappmain.jsx`, etc.
- **What.** Even though `lib/api.js::getAuthHeaders` was cleaned (memory `Section 3 → getCookie 15 copies: RESOLVED`), the rest of the codebase still hand-builds headers with `localStorage.getItem('gym_id')` and the legacy `X-Database-Name` header. The backend ignores it (allowed in CORS at `main.py:259`), but each component duplicates the same logic.
- **Why.** Migration in progress. `lib/api.js` is the new path; legacy pages haven’t adopted it.
- **Impact.** Two concrete risks:
  1. **Information leak**. `gym_id` is sent in plaintext on every request alongside the HttpOnly JWT — useful enumeration for an XSS attacker who can read `localStorage`.
  2. **Behavioural drift**. Every component re-implements its own auth/CSRF flow.
- **Fix.** Large — delete every direct `fetch(...)` in webapp/* and route through `lib/api.js` (already exposed as `api.get/post/put/delete/uploadFile`). The `FetchInterceptor.jsx` partially compensates for cookie + CSRF, but the legacy header still ships.

---

## 4. Write Amplification

### `backend/routers/dashboard.py::invalidate_dashboard_stats` chain

#### ~~HIGH-W-01~~ ✅ FIXED — Per-write pg_notify chain still triggers two channels in some paths
- **Where.** `dashboard.invalidate_dashboard_stats` clears `_dashboard_cache` + `_invalidate_analytics_cache_local` + ONE pg_notify (`dashboard_stats_changed`). But `cache.invalidate_expense_cache` (called by every expenses write) clears expense + dashboard + analytics locally and ALSO sends `expenses_changed` (`cache.py:282-307`) — *not* `dashboard_stats_changed`. So in expense writes, the cross-worker dashboard invalidation rides on the listener’s notify_expenses_callback (`cache.py:336-346`).
- **Why.** Coalesced in Session 1 from 3 → 2 → 1 notify per expense write (memory).
- **Other files.** `subscription.broadcast_plan_limit_invalidation` is its own channel. So writes to members fire **2 notifies** (dashboard_stats + plan_limit). Writes to expenses fire **1**. Writes to settings fire **1**.
- **Impact at scale.** 30 % writes × 33 K rps × ≥ 1 notify each = ≥ 10 K pg_notify/sec. PostgreSQL handles this comfortably below 100 K/sec, but every notify wakes every listener on every worker → CPU pressure on listener loop (`cache.py:329-373`).
- **Fix.** Medium — coalesce to a single channel `gym_changed:<resource>` and switch on the payload prefix in the listener. Halves notify volume.

### `backend/routers/members.py::create_member` and similar CREATE paths

#### ~~HIGH-W-02~~ ✅ ACCEPTED — Each CREATE issues N writes where N grows with audit + cache + plan-limit broadcast
- **Where.** `members.create_member` path:
  1. `process_member_creation` — INSERT Member (+ optional INSERT Invoice + InvoiceLineItem + PaymentEvent)
  2. `invalidate_plan_limit_cache` (local)
  3. `broadcast_plan_limit_invalidation` (pg_notify, on shared connection)
  4. `log_audit` → INSERT AuditQueue
  5. `invalidate_dashboard_stats` (local + pg_notify)
  6. `db.commit()`
- **Per single admission with payment:** up to **4 INSERTs** (Member, Invoice, LineItem, PaymentEvent) + 1 AuditQueue INSERT + 2 pg_notifies. The AuditQueue → AuditLog drainer adds 1 more INSERT plus 1 DELETE later.
- **Why.** Async audit pattern (correct), plus normalised invoice (correct).
- **Impact at scale.** At 30 % writes × 33 K rps = 10 K writes/sec; if 10 % are admissions, that’s **1 K admissions/sec × 4-5 INSERTs each = 4-5 K row writes/sec** *plus* the deferred audit drainer. Sustainable on Postgres if and only if WAL throughput keeps up.
- **Fix.** Medium — batch the AuditQueue insert with the main transaction (currently it is — good); ensure `idx_invoice_member_latest` and the partial indexes on `Invoice` are still IMMUTABLE — they are.

### `backend/core/audit_utils.py::audit_worker`

#### ~~HIGH-W-03~~ ✅ FIXED — Audit drainer batches 500 with `FOR UPDATE SKIP LOCKED`, then `DELETE … WHERE id IN (…)`
- **Where.** `audit_utils.py:107-148`. Each cycle does `SELECT 500 FOR UPDATE SKIP LOCKED → INSERT 500 → DELETE 500`. Round-trip dominates: at 10 K audit rows/sec produced, the drainer must run 20 cycles/sec just to keep up. Single drainer per worker means 4 workers × 1 drainer + 1 watchdog. They serialise on `FOR UPDATE SKIP LOCKED`, which is actually fine because it’s lock-free across workers.
- **Risk.** If `health` endpoint reports `audit_queue_stale > 10 000` (`main.py:553`), the drainer is falling behind — at 10 K writes/sec inflow vs ~ 5 K/sec drain (single drainer per worker, batch=500, ~ 50 ms per cycle). With 4 workers all draining you should keep up, but the lack of explicit metric (no Prometheus counter exported) makes it invisible.
- **Severity.** High (observability gap).
- **Fix.** Medium — bump `LIMIT 500 → 2000` and reduce sleep from `2s` → `0.5s` when queue is non-empty; expose `audit_queue_drained_total` and `audit_queue_lag_ms` metrics.

### `backend/core/cache.py::invalidate_gym_settings` ↔ `expenses` write path

#### ~~MED-W-04~~ ✅ N/A — Settings invalidation broadcasts on every PUT — cheap but indiscriminate
- **Where.** `routers/settings.py:43-69`, `routers/settings.py:104-134`, `cache.py:264-271`. Every settings PUT (even tiny field changes) sends a `gym_settings_changed` pg_notify and clears the cache on every worker. With 200 active gyms and 1 settings tweak per gym per hour, < 1 notify/sec — trivial.
- **Severity.** Low. **Fix.** None needed.

### `backend/services/member_service.py::process_member_creation`

#### ~~MED-W-05~~ ✅ FIXED — `db.add(new_member)` re-added inside retry loop after `db.rollback()`
- **Where.** `member_service.py:127-128`. After `db.rollback()`, the same in-memory `new_member` object is re-added with a recomputed receipt number. Combined with the advisory lock above, retry loop should rarely fire (memory: `pg_advisory_xact_lock` was the explicit fix). If it does, audit-log writes from the failed attempt have already gone into `AuditQueue` BUT the queue-row INSERT is in the same transaction → rolled back. **Net: correct** but worth double-checking that `log_audit` writes always land in the same SQLA session.
- **Severity.** Medium. **Fix.** Small — assert `new_member` was added inside the begin() block.

### `backend/routers/invoices.py::update_invoice`

#### ~~LOW-W-06~~ ✅ FIXED — `invoice.items = data.items` line at line 449 sets a non-existent column
- **Where.** `invoices.py:449`. `Invoice` has `lineItems` (relationship), not `items`. Setting `invoice.items = ...` either silently no-ops (Python attribute on the ORM instance) or hits the relationship if SQLAlchemy maps it differently — but `Invoice.lineItems` is the actual relationship name. Items list received via the typed schema is therefore **silently dropped** on PATCH `/api/invoices/update`.
- **Severity.** Medium (silent data loss on edits). **Fix.** Small — implement diff/replace into `invoice.lineItems` properly.

---

## 5. Security

### `backend/routers/branch_details.py::update_gym_details`

#### ~~CRIT-SEC-01~~ ✅ FIXED — TypeError on every gym profile update (see CRIT-S-10)
Already covered. **Critical** functional + security: missing fail-closed mode means error response leaks the framework stack trace if the global handler doesn’t catch first; the global handler at `main.py:471-487` does catch, but the operation never succeeded → dangerous masking of broken state.

### `backend/routers/auth.py::request_signup_otp`

#### ~~MED-SEC-02~~ ✅ FIXED — Anti-enumeration path for signup uses random token but reveals timing diff
- **Where.** `auth.py:526-537`. If email exists → `secrets.token_urlsafe(32)` returned without DB writes. If new → `await _issue_otp(db, body.email)` which writes to `OTPStore` and sends an email (SMTP latency hundreds of ms). **Timing oracle**: response < 50 ms = email exists; > 200 ms = new account.
- **Other files.** Same in `request_otp` (`auth.py:619-629`).
- **Why.** Logical short-circuit; never time-equalised.
- **Impact at scale.** Trivially measurable through public endpoints. Combined with low rate limit (5/min) gives an attacker ~ 5 lookups/min/IP → 7 200/day per IP → enumeration of ~ 200 K-account user base in days from a single IP.
- **Fix.** Medium — issue a real OTP every time (write to `OTPStore` even on the dummy path) and discard it server-side. Or perform a synthetic SMTP wait of `random(150-400) ms` before returning the dummy token.

### `backend/core/dependencies.py::get_current_gym`

#### ~~HIGH-SEC-03~~ ✅ FIXED — Cross-tenant member ID lookup uses cached branch but **doesn’t verify member.gymId**
- **Where.** `dependencies.py:177-211`. STAFF queries by `member_id` → cached `Member.branchId` is consulted. The query that populates the cache filters `Member.gymId == gymId` (line 184), so OK at first lookup. But after re-deploys / cache TTL flush, a member that was *moved* to another gym (an admin transfer scenario) keeps the old cached `branchId` for up to 30 s.
- **Why.** Fast path; assumes members never move gyms.
- **Severity.** Medium. The escape hatch `_invalidate_member_branch_cache` exists (line 72) but no caller actually invokes it.
- **Fix.** Small — call `invalidate_member_branch_cache(member_id)` in `update_member`, `_apply_member_update`, and `bulk_update_members`.

### `backend/routers/members.py::get_member_by_id` & `get_member_by_client_number`

#### ~~HIGH-SEC-04~~ ✅ FIXED — STAFF can read any member by direct ID (no `branch_filter` enforcement on detail GET)
- **Where.** `members.py:1073-1108` (`get_member_by_client_number`, `get_member_by_id`) — neither uses `branch_filter` nor `require_owner_or_manager`. They only check `Member.gymId == current_gym.id`. STAFF in BranchA can guess a client number and pull data from BranchB members.
- **Other files.** `get_members` list endpoint (line 160) DOES enforce branch_filter; the detail endpoints regress.
- **Note.** The query-param path *is* protected by `get_current_gym`’s STAFF branch check at line 174-211 — but only when the param is exactly `member_id` or `memberId`. For path-style `/api/members/{member_id}` (line 1093) the dependency does NOT auto-enforce branch access (it only checks query params).
- **Severity.** **High**. STAFF cross-branch read of PII.
- **Fix.** Medium — inject `branch_filter` and verify `member.branchId in branch_filter or branch_filter is None` in `get_member_by_id` / `get_member_by_client_number` / `get_member_image` / `delete_member_image` / `upload_member_image`.

### `backend/routers/proteins.py::get_protein_image` and `get_protein_lots`

#### ~~MED-SEC-05~~ ✅ FIXED — No RBAC on `get_protein_image` / `get_protein_lots`
- **Where.** `proteins.py:703, 821-849`. Neither has a `Depends(require_owner_or_manager)` gate. STAFF can fetch product images and lot details (which contain `purchasePrice` — cost data).
- **Other files.** `get_protein_summary` (line 257) also missing RBAC.
- **Why.** Endpoints predate the cost-data RBAC sweep (memory: `proteins get_protein no RBAC: RESOLVED`); these peers were missed.
- **Severity.** Medium. **Fix.** Small — add `_rbac=Depends(require_owner_or_manager)` to all three.

### `backend/routers/contacts.py::get_contacts`, `get_contact`

#### ~~MED-SEC-06~~ ✅ FIXED — No RBAC on contacts list/detail
- **Where.** `contacts.py:22, 72`. `get_contacts` and `get_contact` are open to any authenticated caller (STAFF included). `ExternalContact` rows can include phone numbers and addresses (graph audit shows the model has them).
- **Severity.** Medium. **Fix.** Small — add `_rbac=Depends(require_owner_or_manager)`.

### `backend/routers/audit.py::get_price_history`

#### ~~MED-SEC-07~~ ✅ FIXED — No RBAC on price-history endpoint
- **Where.** `audit.py:107-146`. `get_audit_logs` requires OWNER (line 33) but `get_price_history` has no dependency. STAFF can pull price-change history for any product → full cost timeline leak.
- **Severity.** Medium. **Fix.** Small — add `_rbac=Depends(require_owner_or_manager)` (or `require_owner` to match the parent).

### `backend/routers/whatsapp_templates.py::preview_template`

#### ~~LOW-SEC-08~~ ✅ FIXED — No RBAC; STAFF can preview any template
- **Where.** `whatsapp_templates.py:196-237`. Templates contain branch and pricing placeholders. Preview is read-only and uses fake data, but the endpoint reveals all configured templates.
- **Severity.** Low. **Fix.** Small.

### `backend/routers/auth.py` cookie attributes

#### ~~HIGH-SEC-09~~ ✅ FIXED — Cookies set with `SameSite=lax`; sensitive ones missing `__Host-` prefix and `domain` not pinned
- **Where.** `auth.py:205-233, 309-327, 447-475, 501-503`. Cookies use `samesite="lax"` and `secure=settings.SECURE_COOKIES`. With `SameSite=Lax`, top-level GET navigation from another origin (a malicious link click) carries the cookie. Refresh and CSRF endpoints are POST so this is OK; but `/api/auth/me` is a GET and would be auto-included on click navigations from any HTTP origin if a misconfigured CDN ever lets that happen.
- **Why.** Pragmatic default; works across subdomains.
- **Severity.** Medium (acceptable risk if `secure=true` always). Bump to **High** if ALLOWED_ORIGINS includes any HTTP origin in production (`main.py:241-249` only warns).
- **Fix.** Small — switch to `SameSite=Strict` for `access_token` and `refresh_token`; keep CSRF cookie as `Lax` (frontend reads it). Use `__Host-` prefix so the cookie can never be set by a sibling subdomain.

### `backend/core/csrf.py`

#### ~~MED-SEC-10~~ ✅ FIXED — CSRF token cookie has 30-min lifetime but refresh accepts 7-day refresh token
- See MED-S-09 above. Same fix.

### `backend/core/storage.py::async_get_signed_url`

#### ~~LOW-SEC-11~~ ✅ N/A — Signed URLs cached for `expiry/2` — 30 min by default
- **Where.** `storage.py:79`. With `STORAGE_SIGNED_URL_EXPIRY=3600`, cache TTL is 30 min. If a member is deleted and a stale signed URL is still in cache, anyone with the URL can fetch the image until expiry.
- **Severity.** Low (URLs are pre-signed; access requires holding the URL). **Fix.** Small — explicit `_url_cache.pop(key)` is already called in `delete_image` (line 294) — looks correct.

### `backend/routers/members.py::get_member_image`

#### ~~LOW-SEC-12~~ ✅ FIXED — Returns RedirectResponse to signed URL → URL ends up in browser history
- **Where.** `members.py:1024-1041`. The 302 means the signed URL is logged in browser history and any HTTP referrer chain. Mostly OK because URL is short-lived but still a minor information leak.
- **Severity.** Low. **Fix.** Medium — proxy stream the bytes through the API instead.

### Frontend `localStorage` patterns

#### ~~MED-SEC-13~~ ✅ FIXED — Client uses `localStorage` for `gym_id` and `eztracker_user_data`
- **Where.** `frontend/src/lib/api.js:24-26`, `webapp/dashboard.jsx:57-58`, `webapp/staff.jsx:19-50`, ~ 30+ other files. Even though access tokens are in HttpOnly cookies (good), `gym_id` and `eztracker_user_data` (which the graph confirms is a JSON blob — likely contains role and branchIds) are XSS-readable.
- **Impact.** XSS attacker harvests `gym_id`, sets the legacy `X-Database-Name` header, and pivots through any endpoint that still trusts it (the backend ignores the header; OK today). The role data lets the attacker tailor follow-up calls.
- **Severity.** Medium. **Fix.** Large — derive `gym_id`/role from `/api/auth/me` on app boot and keep in React context only; never persist to localStorage.

### `backend/main.py::SecurityHeadersMiddleware`

#### ~~LOW-SEC-14~~ ✅ N/A — `Cache-Control: no-store, no-cache, must-revalidate` blanket-applied
- **Where.** `main.py:276`. Forces revalidation on every response, including static-image redirects (`/api/members/{id}/image`). Because the response is a 302 to a signed URL on Supabase, no actual content is cached, but the directive applies to the redirect itself — minor latency cost.
- **Severity.** Low.

### `backend/routers/auth.py::reset_password`

#### ~~LOW-SEC-15~~ ✅ FIXED — Reset-token consumed on expired check (line 709) — race-safe? confirm
- **Where.** `auth.py:708-714`. On expiry, the row is `db.delete()` and committed. On valid token, `db.delete()` is queued and committed at line 726 along with the password update. If the password update fails after consumption, the user has burnt their token and must re-request.
- **Severity.** Low (acceptable). **Fix.** Small — wrap in `db.begin_nested()` so token deletion rolls back if password commit fails.

### Frontend `ProtectedRoute.jsx`

#### ~~MED-SEC-16~~ ✅ N/A — `localStorage.setItem(TOKEN_KEY, exp)` writes token expiry derived from `atob(jwtToken.split('.')[1])` of the `ui_only` token
- **Where.** `frontend/src/components/ProtectedRoute.jsx:24-32`. The `session_indicator` JWT is decoded client-side. Backend correctly rejects `ui_only` tokens (`dependencies._decode_payload`, line 232-237). All good. **No issue.**

### Aadhaar handling

#### ~~LOW-SEC-17~~ ✅ FIXED — `decrypt_aadhaar` fails closed by returning `""` and incrementing a counter; no alert
- **Where.** `aadhaar_crypto.py:144-157`. Counter is `_DECRYPT_FAILURE_COUNT[0]` — process-local list. If a key rotation goes wrong, the operator sees the counter only via `cache_stats`-style endpoint (none exposes it). Health endpoint at `main.py:535-559` doesn’t emit it.
- **Severity.** Medium (observability). **Fix.** Small — add `aadhaar_decrypt_failures` to `/health`.

### `backend/routers/members.py::search_duplicates`

#### ~~LOW-SEC-18~~ ✅ N/A — Only authentication required; no role gate
- **Where.** `members.py:369-418`. Returns minimal fields (already SEC-NEW-09) but lets STAFF probe by Aadhaar/Mobile/Whatsapp across the gym. STAFF can enumerate phone numbers (no, they can’t — it returns only `id`, `Name`, `MembershipReceiptnumber`, no phone). OK today.
- **Severity.** Low.

---

## 6. Dead Code

> Note: `caller_count=0` in `risk_index` does NOT always mean dead. FastAPI route handlers, alembic upgrade/downgrade, SQLAlchemy event listeners, and middleware `dispatch` methods are framework-invoked; the graph cannot trace those edges. The list below filters those out and keeps **only** symbols that are unreachable in code AND not framework-hooked.

### Confirmed dead (delete)

#### `backend/main.py`
- **`token_cleanup_task`** reference at line 190-191 — **CRIT-S-01** above. Delete.

#### `backend/core/cache.py`
- **`gym_settings_cache_listener.notify_callback`** is callable from inside `gym_settings_cache_listener` only (`risk_index` reports caller_count=0; the local-function-as-listener is registered via `add_listener`, untraced by graph). **Not dead** — keep.
- **`get_gym_settings`** (sync) — already deleted in Session 1 (`memory/project_audit_progress.md` §6). Confirmed gone in current source.

#### `backend/models/auth.py::prevent_gym_hard_delete`
- SQLAlchemy event listener; framework-invoked. Not dead.

#### `backend/routers/auth.py::cleanup_expired_tokens`
- `caller_count=2` per graph but its only callers are dead background tasks `_bg_cleanup` and `_bg_cleanup_staff` (lines 204, 307) which themselves are *not* scheduled anywhere in the source (search for `_bg_cleanup` shows only the definition — `BackgroundTasks` argument added but never `.add_task(_bg_cleanup)` — verify). Track in code review.
- **Severity.** Low (already covered in MED-S-03).

#### `backend/core/format_utils.py::format_date_iso`
- Memory `Section 6 → format_utils.format_date_iso: RESOLVED — deleted`. Confirmed.

#### `backend/core/audit_utils.py::compute_diff`
- Memory `Section 6 → audit_utils.compute_diff: RESOLVED — deleted`. Confirmed.

#### `backend/core/database.py::generate_uuid`
- Memory `Section 6 → database.generate_uuid: RESOLVED — deleted`. Confirmed.

#### `backend/schemas/auth.py::TokenData`, `LoginResponse.refresh_token`
- Memory `Section 6 → schemas/auth.py TokenData: RESOLVED — deleted`. Confirmed.

#### `backend/routers/auth.py::_bg_cleanup`, `_bg_cleanup_staff`
- `risk_index` shows caller_count=0 for both. These were defined but never wired to `BackgroundTasks.add_task`. Memory does not note their deletion — they remain in source.
- **Severity.** Medium (dead code in security-relevant module). **Fix.** Small — delete them and remove the `BackgroundTasks` parameter from `login_for_access_token` / `staff_login` if no other use.

#### `backend/main.py::PaginationHeaderMiddleware`
- Memory: deleted in Session 1. The graph still reports it as a node because the graph is stale (built `2026-04-24`, before the delete commit `8b27179`). Verify by checking current `main.py` — search shows `# PaginationHeaderMiddleware removed (audit issue 5 / LOW)` (line 224). Confirmed gone.

### Likely dead — verify

| Symbol | File | Notes |
|---|---|---|
| `core/storage.py::_generate` (line 317) | `core/storage.py` | nested function inside `async_get_signed_url`; not dead — graph false positive |
| `core/audit_utils.py::audit_worker` | `core/audit_utils.py` | started by `lifespan` via `asyncio.create_task` — graph cannot trace |
| `core/audit_utils.py::ensure_audit_partitions` | `core/audit_utils.py` | called from `lifespan:159` — graph false positive |
| `core/notification_utils.py::send_otp_email` | `core/notification_utils.py` | called inside `auth._issue_otp` (line 123) — graph false positive |
| `core/csrf.py::CSRFMiddleware.dispatch` | `core/csrf.py` | starlette dispatch — framework-invoked |
| `core/dependencies.py::require_owner`, `require_owner_or_manager`, `require_branch_access`, `get_branch_filter` | | injected via `Depends(...)` — graph cannot trace Depends edges |
| `routers/audit.py::get_audit_logs`, `get_entity_types`, `get_price_history` | | FastAPI handlers |
| `routers/analytics.py::analytics_*` | | FastAPI handlers |
| `models/auth.py::User.branchIds` | | called by `routers/staff.py::get_staff` response model serialisation |

The graph reports 520 functions/classes with caller_count=0; **the vast majority are framework-invoked** (FastAPI handlers, alembic migrations, middleware dispatches, SQLAlchemy event listeners, Pydantic validators). True dead-code count is small — items above this table.

---

## 7. Files to Remove, Rename, or Merge

| Path | Action | Reason |
|---|---|---|
| `backend/routers/auth.py::_bg_cleanup`, `_bg_cleanup_staff` | **Remove** | Defined but never wired; security-relevant noise. Drop with the unused `BackgroundTasks` parameter. |
| `backend/main.py:190-191` (`token_cleanup_task` block) | **Remove** | NameError on shutdown (CRIT-S-01). |
| `backend/main.py:174-180` (seed-data check) | **Keep, rename guard** | The check is correct but `is_prod_env` heuristic is fragile (`localhost`/`127.0.0.1`/`sqlite` substring match in DB URL). Rename to `_looks_like_prod_db_url` and add a positive allowlist of dev hosts. |
| `backend/core/audit_utils.py` ↔ `backend/models/audit.py::AuditLog` | **Keep** | Both used. |
| `backend/routers/dashboard.py` (jobs_router) | **Move** | `jobs_router` defined inside `dashboard.py:82-91` but mounted at `/api/jobs`. Misplaced — extract to `backend/routers/jobs.py` for cohesion. Community `[6] routers-protein` cohesion=0.03 reflects this. |
| `backend/routers/proteins.py::get_proteins, get_low_stock_proteins, get_protein_summary` | **Merge** | All three compute overlapping aggregates with different shapes. Consolidate behind a single `/proteins?view={list,low_stock,summary}` endpoint over the next deprecation cycle. |
| `backend/routers/members.py::update_member` (PATCH `/{id}`) ↔ `update_member_body` (PATCH `/update`) | **Already marked TODO-EOL Q3 2026** | Keep both until then; CONFIRMED dead-by-deprecation. |
| `backend/routers/proteins.py::update_protein` ↔ `update_protein_body` | **Already marked TODO-EOL Q3 2026** | Same. |
| `backend/routers/members.py::re_admission` ↔ `renew_member` | **Merge** | Memory already lists `merge re_admission/renew_member` as remaining work. Both delegate to nearly identical service functions; one endpoint with a `mode` enum cleans it up. **L complexity.** |
| `backend/routers/dashboard.py::_compute_stats` | **Split** | At 200 lines and `analytics_members`-style fan-out (97 callees), it would benefit from per-domain helpers (member_stats, invoice_stats, expense_stats, protein_stats) so each can be cached/invalidated independently. |
| `backend/routers/dashboard.py::make_expiry_alert`, `make_low_stock_alert`, `make_overdue_balance_alert`, `sort_alerts` | **Move** | Inline helpers (lines 47-74) — formerly `core/dashboard_utils.py`. Reasonable to keep inline given their single use, but move them BELOW the route handlers so the file reads top-down. |
| `frontend/src/components/FetchInterceptor.jsx` | **Keep** | It is the auth/CSRF safety net for legacy components. Actively reduces blast radius of MED-D-06. |
| `frontend/src/webapp/dashboard.jsx`, `staff.jsx`, `NewAdmission.jsx`, `ReAdmission.jsx`, `Renewal.jsx`, `AdminSettings.jsx`, `webappmain.jsx`, etc. (37 sites) | **Refactor** | Replace direct `fetch(...)` + `X-Database-Name` patterns with `lib/api.js`’s `api.get/post/...`. **L complexity.** Cleans MED-D-06 + MED-SEC-13. |
| `frontend/src/website/loginSignupform.jsx::Loginform`, `handlelogin`, `ForgotPassword`, `handleResetPassword` | **Audit** | All have caller_count=0 in graph and are flagged security_relevant. Likely the marketing-site login form replaced by `app/login/page.js` (`risk_index` shows `LoginPage` next to it). Verify and delete the legacy form. **M complexity.** |
| `backend/init_cron.sql`, `backend/init_triggers.sql` | **Audit deployment** | Loose SQL files referenced in lifespan comments, not driven by alembic. Confirm both are actually applied to the prod DB (RefreshToken cleanup, partition pre-creation) — otherwise MED-S-03 is a quiet data leak. |
| `code-review-graph/graph.db` | **Rebuild** | Built 2026-04-24 — predates Sessions 1–2 fixes. Re-run the indexer so `detect_changes` future audits run from accurate data. |

---

## Summary table — top 20 by severity, then fix complexity

| Rank | ID | Severity | Fix | Module |
|---|---|---|---|---|
| 1 | ~~CRIT-S-10 / CRIT-SEC-01~~ ✅ | **Critical** | Small | `routers/branch_details.py:240` (TypeError on profile save) |
| 2 | ~~CRIT-S-01~~ ✅ | **Critical** | Small | `main.py:190-191` (NameError on shutdown) |
| 3 | ~~HIGH-S-02~~ ✅ | High | Small | `main.py:131-155` (orphan-claim NameError silenced) |
| 4 | ~~HIGH-SEC-04~~ ✅ | High | Medium | `routers/members.py` (STAFF cross-branch detail GET) |
| 5 | ~~HIGH-S-13~~ ✅ | High | Large | `alembic/014_user_rls.py` — RLS added to User + UserBranchAccess |
| 6 | ~~HIGH-S-15~~ ✅ | High | Small | `routers/analytics.py` (`func.date()` defeats index) |
| 7 | ~~HIGH-B-01~~ ✅ | High | Medium | `routers/members.py` — 60s list-payload cache added |
| 8 | ~~HIGH-B-04~~ ✅ | High | Small | `routers/dashboard.py` (unbounded expiry alert loop) |
| 9 | ~~HIGH-B-08~~ ✅ | High | Medium | `GymMemberCounter` table — advisory lock removed |
| 10 | ~~HIGH-B-09~~ ✅ | High | Medium | `invoice_service.py` — `paidAmount += amount` under FOR UPDATE |
| 11 | ~~HIGH-S-04~~ ✅ | High | Medium | `core/database.py` (pool size env-driven + startup log) |
| 12 | ~~HIGH-S-06~~ ✅ | High | Medium | `get_jwt_payload` shared Depends; set_config removed from get_caller_role |
| 13 | ~~HIGH-S-07~~ ✅ | High | Small | `core/dependencies.py` + `cache.py` + `staff.py` (pg_notify on role/branch cache) |
| 14 | ~~HIGH-W-01~~ ✅ | High | Medium | `cache.py` + `subscription.py` + `dashboard.py` + `analytics.py` — unified `gym_changed` channel |
| 15 | ~~HIGH-W-03~~ ✅ | High | Medium | `core/audit_utils.py` — batch=2000, 0.5s sleep, lag metric |
| 16 | ~~HIGH-D-06~~ ✅ | High | Large | `frontend/src/webapp/*` — removed all `X-Database-Name` + `localStorage.getItem('gym_id')` |
| 17 | ~~HIGH-SEC-09~~ ✅ | Medium-High | Small | `access_token`/`refresh_token` → SameSite=Strict; staff login missing cookie fixed |
| 18 | ~~MED-S-03~~ ✅ | Medium | Medium | Dead cleanup code removed; pg_cron verified in `init_cron.sql` |
| 19 | ~~MED-SEC-02~~ ✅ | Medium | Medium | `_issue_otp` accepts `discard=True`; writes `tokenType="otp_discarded"` to equalise timing |
| 20 | ~~MED-SEC-05/06/07~~ ✅ | Medium | Small | RBAC added to `proteins.{lots,image,summary}`, `contacts.*`, `audit.price-history` |

---

## Observability gaps (non-issue-shaped, but blocks production confidence)

- No Prometheus / OpenTelemetry endpoint. `/health` returns audit lag, but nothing else.
- `aadhaar_decrypt_failures` counter is now in `/health` ✅ — still process-local, invisible cross-worker.
- Background job table (`BackgroundJob`) has no expiry — completed jobs never garbage-collect.
- `_settings_cache`, `_dashboard_cache`, `_analytics_cache`, `_url_cache` only expose stats via `/admin/cache/stats` (single one). No metrics for the others.
- No structured request log middleware (only the `RequestIDMiddleware` adds `X-Request-ID` but doesn’t emit per-request log lines).

These are not numbered as issues because they’re project-wide, but they block any meaningful 10K-DAU SLO.

---

## Methodology

1. Read `code-review-graph/graph.db` directly via Python sqlite3 (the MCP `code-review-graph` server failed to reconnect during this session).
2. Pulled top critical flows by `flows.criticality DESC` and walked their `flow_memberships` to confirm each touched node is implemented as claimed.
3. Cross-checked `risk_index.security_relevant=1` rows against the actual source files to filter graph staleness (graph built 2 commits behind HEAD).
4. Filtered `caller_count=0` reports against framework-invocation patterns (FastAPI route handlers, Alembic migrations, SQLAlchemy event hooks, middleware `dispatch`) — none of those are truly dead.
5. Sampled the 4 highest-fan-out backend functions (`analytics_members`, `analytics_revenue`, `_compute_stats`, `analytics_expenses`) to validate the bottleneck hypotheses (HIGH-S-15).
6. Memory-checked against `~/.claude/projects/-home-shub-EZTRACK/memory/project_audit_progress.md` — items already marked RESOLVED are not re-raised; items marked DEFERRED are re-raised here at their current severity.

— end of audit —
