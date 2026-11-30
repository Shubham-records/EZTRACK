# EZTRACK — Plan: Category 3 cleanup + Unified Login  (rev 2)

Status: PLAN ONLY. Rev 2 incorporates the Gemini 4 Hydrogen (agy) audit; key audit claims were re-verified in code by Claude.
Alembic: all new migrations chain from current head `f1681b1a3253` (not 007).

---

## Part A — Category 3 ("Over-Engineered")

### A2 (do FIRST). Drop RLS / `set_config` → query-layer tenant isolation
Pre-requisites (must be green before the migration):
- Create `backend/tests/` (pytest.ini already points there; it does not exist) with a DB-backed cross-tenant test: gym B token against gym A IDs on every list/detail/mutate endpoint → 404.
- Fix known leaks:
  - `services/invoice_service.py:146-157` — filter `Member.gymId == gym_id` in WHERE, return 404 (today: 403 leaks existence of other gyms' member IDs).
  - `routers/proteins.py:30-45` `_resync_protein_quantity()` — add `gym_id` param + filter.
- Audit every query in `routers/*.py`, `core/queries.py`, `services/` for explicit `gymId` filter.

Changes:
- Migration `drop_rls_policies` (down_revision `f1681b1a3253`): for every table in `004_rls_policies.py` → `DROP POLICY`, `NO FORCE ROW LEVEL SECURITY`, `DISABLE ROW LEVEL SECURITY` (includes `"AuditLog"`).
- Remove `set_config('app.current_gym_id', ...)`: `core/dependencies.py:157-176`, `routers/auth.py:196,303,453,646`, `core/bulk.py:55`.
- `core/database.py:41-42` `statement_cache_size=0` — KEEP while on Supabase transaction pooler.

### A1. Un-partition AuditLog
- Migration `unpartition_auditlog` (after A2): create plain `"AuditLog_new"`, copy rows from partitioned `"AuditLog"`, drop parent + all `"AuditLog_YYYY_MM"` children, rename to `"AuditLog"`.
- Recreate indexes: `idx_audit_gym_created_desc` (007), `ix_audit_gym_entity`, `ix_audit_created_at` (`models/audit.py:35-39`). Plain `id` PK.
- Remove partition maintenance:
  - `core/audit_utils.py:240-288` `ensure_audit_partitions()` and its calls in `core/lifespan.py:58-60, 106, 182-191`
  - `init_cron.sql` jobs `ensure-audit-partitions` (L37-69) and `cleanup-audit-partitions` (L128-163) + `cron.unschedule` for live DBs. Replace cleanup with a simple `DELETE ... WHERE "createdAt" < now() - interval 'N months'` if retention is wanted.
  - stale comment `models/settings.py:151-174`.

### A3. SSE — already removed; clean leftovers only
- `core/middleware.py:164-165` dead `/dashboard/stream` timeout bypass; stale docstrings `main.py:5-6`, `core/lifespan.py:103`.

### A4. CSRF — KEEP (evaluation doc is wrong), but fix Bearer case
- Web auth is HttpOnly cookies with `samesite="none"` (`routers/auth.py:209-237`), accepted by `core/dependencies.py:90`; web uses `credentials:'include'`. Removing CSRF would expose every mutation.
- Fix `core/csrf.py:117-130`: enforce only when an `access_token` cookie is present; skip when the request authenticates purely via `Authorization: Bearer` with no auth cookie (Expo).
- Update `CSRF_EXEMPT_PATHS` (`core/csrf.py:57-58`) when `/staff-login` is removed.
- Update `BACKEND_ARCHITECTURE_EVALUATION.md` Category 3 to reflect all of the above.

---

## Part B — Unified login (username OR email, no Owner/Staff toggle, no slugs)

### Current state (verified)
- `/api/auth/login` checks only `Gym.username` (email never checked — the reported bug). `/staff-login` needs `gym_slug` + `User.username`.
- DB: `uq_gym_username` unique index exists from `001_unique_constraints.py:47` (model comment says otherwise). `Gym.email` unique. `User.username` unique per gym only; `User.email` nullable, no uniqueness. No case normalization of usernames anywhere.
- Staff JWTs hardcode `"role": "STAFF"` (`routers/auth.py:331, 477`) even for MANAGER / co-OWNER users; owner `/login` response omits `role`. Frontends get role from `/api/auth/me`, not login.

### Backend
- ONE `POST /api/auth/login` `{identifier, password}` (accept legacy `username` key). Normalize `strip().lower()`; `@` → email lookup else username; resolve via `LoginIdentity` → Gym (owner) or User (`isActive`, gym not deleted). Constant-time bcrypt + rate limit unchanged.
- Return `role` + `gym_id` in response body. JWT: keep `role` = `"OWNER"` only for gym-owner tokens (no `userId`); for User tokens put real `user.role` ONLY after fixing:
  - `core/dependencies.py:418` `get_branch_filter()` — treat "owner" as `not user_id`, never trust `role == "OWNER"` from a User token (otherwise a deactivated co-OWNER user bypasses `isActive`). Align with `get_caller_role()` (L278-303).
- Password reset: `request_otp` (`routers/auth.py:678`) and `reset_password` (L766-777) only handle `Gym`. Since "Forgot password?" will now show for everyone, support `User` too (update `user.password`, revoke that user's refresh tokens) — or explicitly make it owner-only in UI.
- `request_signup_otp` (L576) — check email against `LoginIdentity` (covers `User.email`).

### Global uniqueness
- New table `LoginIdentity(identifier_lower PK, kind, gymId, userId NULL)`; shared helper `core/identity.py` (`claim`/`release`, `IntegrityError` → 409, lowercase, `"" → None`).
- Soft-delete (`isActive=False`) keeps identity reserved; only hard delete releases. Deleted gyms: keep reserved (decision: confirm).
- Reject `@` in usernames (signup + staff create/update).
- Migration `global_login_identity`: pre-flight duplicate report that ABORTS cleanly on collisions (cross-gym usernames, case variants, staff email = owner email); backfill; drop `uq_gym_username` and `uq_user_gym_username` (superseded).
- Write paths: `routers/auth.py` signup; `routers/staff.py` create (L111 currently returns 400 → 409), `update_staff` (L243-249, email unchecked today), `bulk_delete_staff` + `restore_staff` (L336-429). `routers/settings.py` does NOT edit username/email — no change.
- `schemas/staff.py:18,53` coerce empty email → None; `frontend/src/webapp/staff.jsx:52`, `expo/src/screens/staff/StaffScreen.jsx:49` send null instead of "".

### Slug removal
- Backend: delete `/gym-by-slug`, `/check-slug`, `/staff-login` (keep 410 shims for one release — old Expo builds call `/check-slug` first at `LoginScreen.jsx:75`); remove slug from signup schema (`schemas/auth.py` `VerifySignupRequest.slug`, `SLUG_RE`) and `routers/auth.py:630-640`; drop `slug` from `/me` (~L851) and `gymSlug` from `routers/branch_details.py`. Keep `Gym.slug` column nullable; drop later.
- Web: `AdminSettings.jsx:70,187,664-668` ("Staff Login Slug" display); `loginSignupform.jsx` signup slug field (L192-298, L395-415), `gymNameToSlug` (L45-52).

### Frontend login
- Web `loginSignupform.jsx`: remove `loginMode`/`gymSlug`/`slugLookupState` and every dependency (L511-690, L707, L719-726, L753). One field "Username or Email" → `/api/auth/login {identifier,password}`; then existing `/me`-based role handling.
- Expo `LoginScreen.jsx` (L26-170, 202-277, 290-365, 400-440) + `AuthContext.js` (L84-110): one login function.

### Tests (`backend/tests/`, new)
- Login: owner username/email, staff username/email, mixed case, wrong password, inactive staff, deleted gym, `@` username rejected.
- Uniqueness 409s across owner↔staff and gyms; soft-delete/restore keeps identity.
- Cross-tenant isolation suite (A2 gate). CSRF: cookie request without token → 403; pure Bearer → allowed.

### User decisions (2026-11-30)
- Password reset works for staff too (identifier → Gym or User, OTP to that account's email).
- Deleted gyms: data is purged, identities released. `LoginIdentity.gymId` FK `ON DELETE CASCADE`; add `backend/scripts/purge_deleted_gyms.py` that hard-deletes `Gym.isDeleted == True` rows (verify every child FK cascades or delete children explicitly in one transaction; dry-run flag default ON).

---

## API contract (frozen — backend and frontend workers both code to this)
- `POST /api/auth/login` body `{ "identifier": str, "password": str }` (legacy `username` accepted). 200 → `{ message, access_token, refresh_token, csrf_token, gym_id, role, user_id|null }`; cookies unchanged. 401 `"Invalid username/email or password."`
- `POST /api/auth/request_otp` body `{ "identifier": str }` (legacy `email` accepted) → always 200 generic message.
- `POST /api/auth/reset_password` body unchanged except `identifier` replaces `email` (legacy `email` accepted).
- `POST /api/auth/staff-login`, `GET /api/auth/check-slug/*`, `GET /api/auth/gym-by-slug/*` → 410 `{"detail":"Use /api/auth/login"}`.
- Signup: no `slug` field (ignored if sent). `/api/auth/me` and branch_details: no `slug`/`gymSlug`.
- Staff create/update: 409 `{"detail":"Username already taken"}` / `"Email already taken"`.

## Orchestration (Claude = orchestrator; agy/Gemini = implementers; Sonnet = verifiers)
Branch `feat/unified-login-cleanup`. Each worker owns only its listed files. After every phase a Sonnet agent verifies diff vs this plan; fixes go back to the same agy worker.

| Phase | Worker | Owns |
|---|---|---|
| 1 (parallel) | W1 tests | `backend/tests/**` (conftest, cross-tenant + login + uniqueness + CSRF tests; login/uniqueness may xfail until P3) |
| 1 | W2 tenant leaks | `services/invoice_service.py`, `routers/proteins.py`, + written query-audit report of all routers/services (fix any missing `gymId` filters found, excluding `routers/auth.py`, `routers/staff.py`) |
| 1 | W3 SSE/CSRF | `core/csrf.py`, `core/middleware.py`, `main.py` docstring, `BACKEND_ARCHITECTURE_EVALUATION.md` |
| 2 | W4 RLS + AuditLog | new migrations (RLS drop, unpartition), `core/dependencies.py` set_config, `core/bulk.py`, `routers/auth.py` set_config lines only, `core/audit_utils.py`, `core/lifespan.py`, `init_cron.sql`, `models/audit.py`, `models/settings.py` comment |
| 3 | W5 identity + auth | `models/auth.py`, `core/identity.py`, identity migration, `schemas/auth.py`, `routers/auth.py`, `core/dependencies.py` get_branch_filter, `scripts/purge_deleted_gyms.py`, duplicate-report script |
| 3 (after W5) | W6 staff | `routers/staff.py`, `schemas/staff.py`, `routers/branch_details.py`, `core/csrf.py` exempt list |
| 4 (parallel) | W7 web | `frontend/src/website/loginSignupform.jsx`, `frontend/src/webapp/AdminSettings.jsx`, `frontend/src/webapp/staff.jsx` |
| 4 | W8 expo | `expo/src/screens/auth/LoginScreen.jsx`, `expo/src/context/AuthContext.js`, `expo/src/screens/staff/StaffScreen.jsx` |
| 5 | Sonnet negative-test agents + Claude final review | read-only; report |

### Rollout order
1. `backend/tests/` + cross-tenant fixes → A2 (drop RLS) → A1 (unpartition) → A3/A4 cleanup
2. Duplicate report → fix data → `LoginIdentity` migration + unified login (shims on)
3. Web + Expo frontends
4. Remove shims, slug endpoints, slug column
