# Offline Sync — Status & Test Log (2026-11-30)

Plan: [OFFLINE_SYNC_PLAN.md](OFFLINE_SYNC_PLAN.md). Phase 1 = add member, add expense, supplement sale (mobile only; web out of scope).
Model roles from now on: **Haiku tests, Sonnet reviews/fixes, Opus plans + final check. Never agy.**

## Summary

| Part | Built | Reviewed | Tested | Shipped |
|---|---|---|---|---|
| Backend Idempotency-Key (migration 011) | ✅ | ✅ Sonnet ×2 (SHIP) | ✅ 189/189 backend tests | ✅ live on Render (`main` `4d8ce54`) |
| Mobile offline outbox + sync UI | ✅ (M8 + M9 fixes) | ✅ Sonnet (2 bugs + 8 risks → fixed in M9) | ⏳ syntax/imports only; **device test not done** | ❌ uncommitted on `mobile` |
| Offline Maestro flows | 🟡 drafted (unreviewed) | ❌ | ❌ | ❌ |

## 1. Backend — DONE & LIVE
- `backend/core/idempotency.py` (`IdempotentRoute`) on members, expenses, proteins, invoices routers; `backend/models/idempotency.py`; migration `011_idempotency_keys`.
- Same key + same request → stored response replayed (`Idempotent-Replay: true`); different request same key → 422; in progress → 409; outcome-unknown failures kept as `failed_unknown` (409, never re-executed); stale in-progress >120 s reclaimable.
- Only 2xx + 400/409/422 cached; replay only to the same active user; query string hashed; multipart skipped; 7-day cleanup (60 s after start, then daily).
- No behaviour change without the header.
- Tested: `tests/test_idempotency.py` + full suite **189 passed**. Verified live on Render: CORS allows `Idempotency-Key`, `/health` 200.

## 2. Mobile — BUILT, NOT DEVICE-TESTED (uncommitted on `mobile`)
New: `expo/src/services/outbox.js` (SQLite queue), `httpClient.js`, `context/SyncContext.js`, `components/OfflineBanner.jsx`, `screens/sync/SyncStatusScreen.jsx`.
Changed: `api.js`, `App.js`, `AppNavigator.jsx`, `Header.jsx`, `MobileDrawer.jsx`, `AuthContext.js`, Members/Finance/Billing/Supplements screens, `package.json` + `app.json` (`@react-native-community/netinfo` 12.0.1, `expo-sqlite` ~58.0.18 — match Expo SDK 58 / Expo Go).

Behaviour:
- Queues only `POST /api/members`, `POST /api/expenses`, supplement sale (`adjust-stock` + `POST /api/invoices` as one ordered group) when offline or on network failure; returns `{ok, queued}`; toasts "Saved offline, will sync".
- One Idempotency-Key per item, reused on retries; items scoped to gym + user; flush on reconnect / app foreground / login / after a status-0 queue; single flush at a time (+ rerun flag).
- Status handling: 2xx/replay → done; 400 on adjust-stock containing "stock" (insufficient stock) → conflict (intended); other 400/422 → failed (Edit/Retry with new key); 409 "in progress" → backoff; 409 outcome-unknown / key reused → needs_review (confirm dialog before retry with new key); 401 → pause + refresh/relogin, keep queue; 403/404 → failed; 408/425/429/5xx/network → backoff (network not counted toward cap).
- UI: offline banner (`offline-banner`), badge (`sync-badge`), Sync Status screen with Retry/Discard (Discard blocked while syncing / for half-done sales), "Pending sync" rows, done rows purged after 7 days.
- Checks run: Babel parse + import resolution on all edited files ✅. Sonnet code review ✅ (findings fixed in M9).

## 3. Device test — STOPPED EARLY (user left)
- Phone reached: app loaded in Expo Go with the new bundle (1428 modules) against local backend + `eztrack_e2e` (IdempotencyKey table created there).
- Sonnet tester was stopped while preparing the supplement for S1. **No offline scenario completed**; backend received no sync POSTs.
- Phone left safe: airplane mode OFF, adb reverse rules removed, servers stopped.

### Still to test (next session, Haiku)
| # | Scenario | Expect |
|---|---|---|
| S1 | Offline (airplane + `adb reverse --remove tcp:8000`): add member, expense, supplement sale | banner, badge count, Pending sync rows, no backend requests |
| S2 | Back online | auto-sync ≤30 s, each record exactly once in DB, stock −1 once, one invoice |
| S3 | Extra sync triggered right after reconnect (HOME + reopen) | still one row each |
| S4 | Offline oversell supplement → online | conflict, no invoice; restock + Retry → succeeds once |
| S5 | Server unreachable while phone online (remove reverse 8000 only) | item queues, syncs after restore without reopening app |

## 4. Uncommitted / unreviewed files to check first next session
- `expo/.maestro/offline/offline_add_member.yaml`, `offline_expense_sync.yaml`, `offline_conflict_stock.yaml` — drafted by the stopped Sonnet tester, **not reviewed or run**.
- `expo/.maestro/common/open_app.yaml` — **modified by the stopped tester; review the diff** (must still use `openLink` without `stopApp`, never `clearState`).
- `CLAUDE.md`, `AGENTS.md` — new "Agent roles" section (Haiku/Sonnet/Opus).
- Not ours, leave alone: `.claude/settings.local.json`, `.opencode.json` deletion.

## 5. Next session — steps
1. Opus: review `git diff -- expo/.maestro` (esp. `open_app.yaml`) and the 3 drafted flows.
2. Start stack: backend :8000 on `eztrack_e2e` (env vars per CLAUDE.md, enc key in scratchpad or regenerate + reseed), Expo `--clear` with `EXPO_PUBLIC_API_URL=http://localhost:8000`, `adb reverse` 8000/8081, `am force-stop host.exp.exponent` + open `exp://127.0.0.1:8081`, confirm `login-identifier-input` in uiautomator dump.
3. Haiku: run S1–S5 on the phone; then run/fix the offline Maestro flows with a `run_offline.ps1` helper that toggles connectivity. Always restore airplane mode off + `adb reverse tcp:8000` at the end.
4. Sonnet: fix any bugs found; re-run failing flows (Haiku).
5. Opus final check → commit on `mobile` (no AI attribution) → push → merge into `main` → push.
6. Then Phase 2 (billing/payments offline) per the plan; mobile needs an APK/EAS build to reach users.


---

## Device test result — 2026-12-01 (Phase 1 PASSED)
Tester: Haiku on the real phone (Expo Go), backend on PC port 8001 (`adb reverse tcp:8000 tcp:8001`; PC port 8000 is used by another project). Fixes before passing: M10 (sync not blocked by NetInfo reachability, retry timer, foreground flush) and M11 (robust auth scope for queuing, offline product cache).

| Scenario | Result | Evidence |
|---|---|---|
| S4 stock conflict | PASS | adjust-stock 400 → Conflict, no invoice; restock + Retry → 200 + invoice 201 once (stock 10→6) |
| S1 offline member / expense / supplement sale | PASS | queued, "Saved offline", badge, Pending rows, cached product list; 0 backend requests while offline |
| S1b reload while offline | PASS | queue survived; new expense queued |
| S2 back online | PASS | 6 POSTs drained in ~90 s; Member +1, Expense +1, Invoice +3 (admission + 2 sales), stock −1 each, exactly once |
| S3 reopen right after reconnect | PASS | no extra requests, counts unchanged |
| S5 server unreachable, phone online | PASS | queued; synced ~15 s after server restored, without reopening |
Opus check: no duplicate members, 0 idempotency keys stuck in progress.

### Follow-ups (not blockers)
1. Members list is empty offline (only pending rows shown) — cache member list (Phase 3).
2. Expense/member forms do nothing when a required field (e.g. expense Description) is empty — show a validation message.
3. Android Back closes the whole form modal and loses the draft.
4. Offline Maestro flows in `expo/.maestro/offline/` are drafts — not yet run; convert per testing policy next.
5. Phase 2 (billing/payments offline) per plan; mobile needs an APK/EAS build to reach users.

## 2026-12-01 — Follow-ups 1–3 done (commits 6d99253 + next)
- Inline required-field errors (testIDs `error-*`), "Discard changes?" on Back/close when a form has input, offline Members list.
- Offline caches now hold ALL members (500/page) and ALL supplements (200/page), refreshed in the background (max every 5 min, pull-to-refresh forces); Billing renewal member search works offline.
- Phone test (Haiku): all PASS incl. 60 members / 60 supplements offline; Maestro `offline/form_validation_and_back.yaml` PASS.
- Still open: draft offline Maestro flows need a `run_offline.ps1` runner; Expo Go "saved password" dialog in `common/open_app.yaml`; Phase 2 (billing/payments offline); new APK/EAS build.

## 2026-12-01 — Phase 2 (offline billing & payments) PASSED on phone
- Queued offline: renewal (URL fixed to POST /api/members/renewal), re-admission, new pending balance, payments on pending balances and invoices. Pricing/settings/pending list cached for offline forms.
- Backend: payment on an already fully paid invoice → 409 "Invoice is already fully paid" (stops double payment when offline payments sync). Overpayment is allowed and recorded as typed (owner may add fines); invoice paidAmount stays capped at total, PaymentEvent keeps the full amount (reconcile only checks PENDING/PARTIAL, so unaffected). `pending_router` now idempotent.
- Tests: backend 191 passed; Haiku phone test scenarios 1–9 PASS incl. double-payment conflict; Maestro `offline/phase2_online_billing.yaml` + `form_validation_and_back.yaml` PASS.
- Local ports moved to 9xxx (backend 9000, Expo 9081, web 9030).
- Open: fresh-DB `alembic upgrade head` fails (pre-existing; prod is stamped); Back on Record Payment sheet closes it without the discard prompt; Renewal inputs lack testIDs; queued renewals/re-admissions show only in Sync Status.

## 2026-12-01 — Open items + Phase 4 code
- Payment forms (Record/Collect Payment) confirm "Discard changes?" on Back; Renewal/Re-Admission testIDs; renewal payment-mode picker; "Waiting to sync" rows for queued renewals/re-admissions. Phone test PASS.
- Phase 4 background sync (expo-background-task + expo-task-manager, ~15 min). App starts fine in Expo Go (sync shows "unavailable in Expo Go"). Needs a dev/release build to test the task itself.
- Maestro: `offline/run_offline.ps1` runner (port 9000 only), saved-password dismiss ("No, thanks"), `common/go_members_directory.yaml`. offline_add_member saves offline but the full runner flow is not yet passing; offline_expense_sync / offline_conflict_stock and regression flows not re-run (test interrupted by a phone call + adb hang).
- e2e owner password on eztrack_e2e: see scratchpad seed script (README's OwnerPassword1 is stale).
