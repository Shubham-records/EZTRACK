# Offline Sync Maestro Flows

> Requires a physical Android device over `adb`, Expo Go on Metro port `9081`, and a local backend on port `9000` (throwaway test DB).

## Prerequisites

- Local backend running at `http://localhost:9000` with throwaway test database (`alembic upgrade head`, including `Idempotency-Key` support on `IdempotentRoute`).
- Device connected via USB with reverse tunnels:
  ```powershell
  adb reverse tcp:9000 tcp:9000
  adb reverse tcp:9081 tcp:9081
  ```
- Expo started with `EXPO_PUBLIC_API_URL=http://localhost:9000` on port `9081` (`npx expo start --port 9081`; never test against production `expo/.env`).
- Key `testID`s available for Maestro selectors:
  - `offline-banner` — top banner displayed whenever NetInfo reports offline
  - `sync-badge` — header badge `"N waiting to sync"` (navigates to Sync Queue)
  - `drawer-nav-syncstatus` — drawer link to Sync Queue
  - `sync-status-screen` — Sync Queue screen container
  - `sync-item-<id>` — individual outbox item card
  - `sync-retry-<id>` — retry button on failed/conflict/needs_review/pending item
  - `sync-discard-<id>` — discard button on queued item

## Running Offline Flows with `run_offline.ps1`

Because Maestro cannot toggle device connectivity mid-flow, the offline flows are split into `PHASE`s and orchestrated by [`run_offline.ps1`](run_offline.ps1).

Between phases, `run_offline.ps1`:
- Goes offline with `adb reverse --remove tcp:9000` (keeping Metro on `9081` alive, never using `--remove-all`).
- Goes online with `adb reverse tcp:9000 tcp:9000` and waits `-SyncWaitSeconds` (default `8` s) for the outbox to flush.
- Restores `tcp:9000` and `tcp:9081` (and disables airplane mode if `-AirplaneMode` was set) even if a phase fails, and exits non-zero on failure.

Pass `-AirplaneMode` to also toggle `adb shell cmd connectivity airplane-mode enable|disable` (sets `REQUIRE_BANNER=true` so the flow asserts `offline-banner`).

### Examples

```powershell
$env:OWNER_IDENTIFIER = "owner_e2e"
$env:OWNER_PASSWORD   = "OwnerPassword1"

# 1. Offline add member (server-unreachable mode)
.\expo\.maestro\offline\run_offline.ps1 offline_add_member

# 2. Offline expense + background/foreground (with airplane mode + custom sync wait)
.\expo\.maestro\offline\run_offline.ps1 -Flow offline_expense_sync -SyncWaitSeconds 12 -AirplaneMode

# 3. Offline supplement stock conflict + server restock + retry
$env:PRODUCT_NAME = "Gold Standard Whey"
.\expo\.maestro\offline\run_offline.ps1 -Flow offline_conflict_stock -SaleQty 1
```

Optional parameters / env vars: `-SyncWaitSeconds` (default `8`), `-AirplaneMode`, `-OwnerIdentifier` (`OWNER_IDENTIFIER`), `-OwnerPassword` (`OWNER_PASSWORD`), `-MemberName` (`MEMBER_NAME`), `-MemberMobile` (`MEMBER_MOBILE`), `-ExpenseDesc` (`EXPENSE_DESC`), `-ExpenseAmount` (`EXPENSE_AMOUNT`), `-ProductName` (`PRODUCT_NAME`), `-SaleQty` (`SALE_QTY`), `-CustomerName` (`CUSTOMER_NAME`).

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
