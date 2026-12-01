# EZTRACK Mobile — Offline Mode & Auto-Sync Plan

Status: PLAN ONLY (not started). Branches: `mobile` (Expo) + small backend change on `webapp`.
Follow CLAUDE.md: agy implements, Sonnet verifies, new feature checked by agy over adb first, then converted to Maestro flows.

## Goal
When the phone has no internet, the user can still record work (add member, billing, expenses, supplement sale, staff changes). Changes are stored on the device and synced automatically, in order, when the connection returns — without duplicates or silent data loss.

## Current state (verified 2026-11-30)
- No offline support at all: every write calls the API directly; on failure `expo/src/services/api.js` returns `status: 0` "Network request failed" and the entry is lost.
- No NetInfo, SQLite, background-fetch or persistence libraries in `expo/package.json`.

## Design

### 1. Outbox (device)
- Local store: `expo-sqlite` table `outbox(id uuid, created_at, method, path, body json, idempotency_key, status pending|syncing|done|failed|conflict, attempts, last_error, entity_type, temp_ref)`.
- `expo/src/services/outbox.js`: `enqueue()`, `flush()`, `list()`, `retry(id)`, `discard(id)`.
- `api.js`: for whitelisted write endpoints, if offline (or `status 0`), enqueue instead of failing and return `{ ok: true, queued: true }`.
- Every queued request gets an `Idempotency-Key` header (uuid) generated at enqueue time.

### 2. Connectivity + sync trigger
- `@react-native-community/netinfo`: on reconnect → `flush()` sequentially (FIFO, stop on auth error).
- Also flush on app foreground and after login.
- Optional later: `expo-background-fetch` / `expo-task-manager` for background flush (Android limits apply).

### 3. Backend: idempotency (webapp branch)
- New table `IdempotencyKey(key, gymId, userId, method, path, status_code, response_json, created_at)`, migration `011_idempotency_keys`.
- Middleware/dependency: if `Idempotency-Key` seen for same gym+user+path → return stored response, do not re-execute. TTL cleanup job (e.g. 7 days).
- Applies to POST/PUT/DELETE only. Tests: duplicate replay returns same body and creates one row.

### 4. Server-assigned numbers
- Client numbers, receipt and invoice numbers are generated server-side. Offline entries show "Pending sync" with a temporary local ref (`temp_ref`), replaced by the server value after sync. Never invent numbers on the device.

### 5. Conflicts
- Stock: supplement sale that exceeds stock at sync time → backend 409/400 → outbox item `conflict`, surfaced to user.
- Duplicate member mobile / unique fields → `conflict` with backend detail.
- Edits to records changed by someone else: last-write-wins for now (phase 2: send `updatedAt` and reject stale updates with 409).

### 6. Auth while offline
- Access token 30 min, refresh 6 h. On reconnect: refresh first; if refresh fails, keep the outbox and ask the user to log in, then flush. Outbox is scoped to gym + user; never replay another user's queue after a different login.

### 7. UI
- Offline banner; header badge "N changes waiting to sync".
- "Sync status" screen: list pending / failed / conflict items with Retry / Discard / Edit.
- Queued items appear in lists marked "Pending sync".

## Phases
| Phase | Scope | Risk |
|---|---|---|
| 1 | Outbox + NetInfo + idempotency backend + UI banner/badge/sync screen; queue: add member, add expense, supplement sale | Medium |
| 2 | Billing: admission/renewal/re-admission invoices, pending balance create + payments | High (money, numbering) — needs conflict rules + extra tests |
| 3 | Offline read cache (members, stock, plans/pricing) for lookups | Medium |
| 4 | Background sync while app closed (`expo-background-task` + `expo-task-manager`, ~15 min minimum interval, scoped to stored auth, no-op if empty/logged out) | Low — built; requires dev/release build to test (unavailable in Expo Go) |

## Phase 4 notes
- **Build requirement:** `expo-background-task` returns `BackgroundTaskStatus.Restricted` in Expo Go and registration is skipped quietly. Testing or running background sync requires a development build (`expo-dev-client`) or a release/EAS build, not Expo Go.
- **How it works:** `expo/src/services/backgroundSync.js` defines `eztrack-background-sync` at module top level (imported before `registerRootComponent` in `expo/index.js` so headless launches have it defined), registers with `minimumInterval: 15` minutes on login and app start when a stored auth scope exists, and unregisters on logout/unauthorized without touching the outbox.
- **How to trigger for testing:** In debug/dev builds (`__DEV__`), call `triggerBackgroundSyncForTesting()` exported from `expo/src/services/backgroundSync.js`, which invokes `BackgroundTask.triggerTaskWorkerForTestingAsync()` (returns `false` in production builds and in Expo Go).

## Files likely touched
- Mobile: `expo/package.json` (netinfo, expo-sqlite), `expo/src/services/api.js`, new `expo/src/services/outbox.js`, `expo/src/context/SyncContext.js`, new `SyncStatusScreen.jsx`, `AppNavigator.jsx`, screens with writes (Members, Billing, Finance, Supplements, Staff).
- Backend: new `backend/core/idempotency.py`, model + migration `011`, `main.py` (middleware), tests `backend/tests/test_idempotency.py`.

## Testing (per CLAUDE.md policy)
- Backend pytest: replay same key → single row, same response; different gym/user isolation.
- New-feature check: agy over adb toggles airplane mode (`adb shell cmd connectivity airplane-mode enable|disable`), records entries offline, reconnects, verifies rows in backend log/DB.
- Convert to Maestro flows: `offline_add_member.yaml`, `offline_expense_sync.yaml`, `offline_conflict_stock.yaml`.

## Open questions for the owner
1. Which actions must work offline in phase 1?
2. OK that offline bills show "Pending sync" without receipt number until synced?
3. Multiple devices per gym at once (affects conflict handling)?

---

## Handoff — state at end of session (2026-11-30)
- `main` = production (backend + web deployed: unified login, uniqueness, payment 500 fix, Back to website link).
- `mobile` pushed, NOT merged into main yet. Mobile changes need a new APK/EAS build to reach phones (no `eas.json` yet).
- Maestro on phone (Expo Go, USB): PASS login_owner, logout, login_staff_limited_view, member_add, forgot password (earlier run).
  FAIL (test-script issues, app works):
  1. `staff_archive_restore.yaml`: must tap/open the archived staff CARD in the Archived list first; the "Restore Staff" button is inside the opened card.
  2. `pending_payment.yaml`: scrolling RIGHT on the Billing tab row does not reveal "Pending"; locate the horizontal tab ScrollView (add a testID like `billing-tab-pending`) and tap it.
- First tasks next session: fix those two flows, re-run all flows, then merge `mobile` into `main`. Then start Phase 1 of this plan.
- Gotchas: Expo Go caches old bundles — restart Expo with `--clear` and `adb shell am force-stop host.exp.exponent` before running flows; confirm with `uiautomator dump` that `login-identifier-input` resource-id exists. Never `stopApp`/`clearState` in flows.
