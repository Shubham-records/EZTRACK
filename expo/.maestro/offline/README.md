# Planned Offline Sync Maestro Flows (Phase 1)

> Status: Planned (not yet executed; requires a physical Android device over `adb` against a local backend on port `8000`).

## Prerequisites

- Local backend running at `http://localhost:8000` with throwaway test database (`alembic upgrade head`, including `Idempotency-Key` support on `IdempotentRoute`).
- Device connected via USB with reverse tunnels:
  ```powershell
  adb reverse tcp:8000 tcp:8000
  adb reverse tcp:8081 tcp:8081
  ```
- Expo started with `EXPO_PUBLIC_API_URL=http://localhost:8000` (never test against production `expo/.env`).
- Key `testID`s available for Maestro selectors:
  - `offline-banner` — top banner displayed whenever NetInfo reports offline
  - `sync-badge` — header badge `"N waiting to sync"` (navigates to Sync Queue)
  - `drawer-nav-syncstatus` — drawer link to Sync Queue
  - `sync-status-screen` — Sync Queue screen container
  - `sync-item-<id>` — individual outbox item card
  - `sync-retry-<id>` — retry button on failed/conflict/needs_review/pending item
  - `sync-discard-<id>` — discard button on queued item

## Toggling Airplane Mode in Flows

Enable offline mode before performing writes:
```bash
adb shell cmd connectivity airplane-mode enable
```
Restore connectivity to verify automatic flush:
```bash
adb shell cmd connectivity airplane-mode disable
```

*(Note: because `adb reverse` tunnels localhost over USB, `@react-native-community/netinfo` checks connectivity state before `fetch` in `expo/src/services/api.js`, so enabling airplane mode immediately routes whitelisted Phase 1 writes to the SQLite outbox.)*

---

## Planned Flow 1: `offline_add_member.yaml`

**Goal:** Verify adding a member offline queues the write with `"Pending sync"` UI, then auto-syncs once connectivity returns without creating duplicates.

1. Log in as `OWNER` while online.
2. Navigate to `Members`.
3. Enable airplane mode (`adb shell cmd connectivity airplane-mode enable`).
4. Assert `offline-banner` is visible.
5. Open Add Member modal (`members-add-btn`), fill `Name`, `Mobile`, `Age`, `PlanPeriod`, `LastPaymentAmount`, and tap `member-create-submit-btn`.
6. Assert toast `"Saved offline, will sync"` appears.
7. Assert `sync-badge` shows `"1 waiting to sync"`, and the new member card appears in `Members` with `"Pending sync"` (and no fake receipt number).
8. Tap `sync-badge`, assert `sync-status-screen` is visible with 1 pending `Add Member` item.
9. Disable airplane mode (`adb shell cmd connectivity airplane-mode disable`).
10. Wait for `offline-banner` and `sync-badge` to clear (auto-flush on reconnect).
11. Navigate back to `Members` and verify the member now shows a server-assigned receipt number and active status (exactly 1 row in DB).

## Planned Flow 2: `offline_expense_sync.yaml`

**Goal:** Verify recording an expense offline queues in SQLite, survives app background/foreground, and syncs on reconnect.

1. Log in as `OWNER` while online.
2. Navigate to `Finance` -> `Expenses` tab.
3. Enable airplane mode (`adb shell cmd connectivity airplane-mode enable`).
4. Assert `offline-banner` is visible.
5. Tap `Add Expense`, fill category, amount, description, and submit.
6. Assert toast `"Saved offline, will sync"` appears.
7. Assert the expense card appears in the Expenses list with `"Pending sync"` badge and `sync-badge` shows `"1 waiting to sync"`.
8. Background and foreground the app (`AppState` active check — item remains queued while still offline).
9. Disable airplane mode (`adb shell cmd connectivity airplane-mode disable`).
10. Assert auto-sync clears `sync-badge` and `"Pending sync"` badge disappears after list refresh.

## Planned Flow 3: `offline_conflict_stock.yaml`

**Goal:** Verify supplement sale (`adjust-stock` + `POST /api/invoices` ordered group) stops on stock conflict (`400: Stock cannot be negative`) without creating an orphan invoice, and lets the user discard or edit/retry.

1. Seed a supplement product with `Quantity = 1` on the local backend.
2. Log in as `OWNER` while online and open `Billing` -> `Supplement` tab (loads supplement list).
3. Enable airplane mode (`adb shell cmd connectivity airplane-mode enable`).
4. While the phone is offline, decrement the supplement's stock to `0` directly on the backend (simulating a concurrent sale from another terminal).
5. On the phone (offline), select the supplement, enter customer name and quantity `1`, and tap `"Generate Invoice & Sell"`.
6. Assert toast `"Saved offline, will sync"` appears and `sync-badge` shows `"2 waiting to sync"` (ordered group: `adjust-stock` seq 0 + `invoice` seq 1).
7. Disable airplane mode (`adb shell cmd connectivity airplane-mode disable`).
8. Wait for flush attempt: `adjust-stock` (seq 0) receives `400 Stock cannot be negative` -> marked `conflict`; group processing stops so `POST /api/invoices` (seq 1) is NOT sent.
9. Tap `sync-badge` to open `sync-status-screen`.
10. Assert the stock adjustment item shows `Conflict` with error `"Stock cannot be negative"`, and no orphan invoice exists on the server.
11. Tap `sync-discard-<id>` on the conflicted item; verify both incomplete steps in the group are discarded and `sync-badge` clears.
