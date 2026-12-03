# Session notes — 2026-12-01/02

Mobile offline sync (Phases 2–4), full web→mobile parity, backend fixes. Everything below is merged to `main` (last: `199653e`). Details per phase are in `OFFLINE_SYNC_STATUS.md` and `OFFLINE_SYNC_PLAN.md`.

## 1. What we did

**Offline sync**
- **Phase 1 follow-ups:** required-field errors on forms, "Discard changes?" on Back, offline Members list.
- **Full offline caches:** all members (500 per page) and all supplements (200 per page), plus pricing, settings and terms.
- **Phase 2 (offline billing and payments):** renewal (its URL was wrong and is now fixed), re-admission, pending balances and payments can be queued.
  - The server refuses a payment on an invoice that is already fully paid: 409 "Invoice is already fully paid". This stops double payments.
  - Overpayment is allowed and recorded at the full amount (owners may add fines).
  - The pending-balance routes are now idempotent.
- **Phase 4 (background sync):** syncs while the app is closed, roughly every 15 minutes, using `expo-background-task`. Code only; it needs an APK or dev build to test.

**Web parity (audit in local `docs/parity/`; `docs/` is gitignored)**
- **Billing:** Admission, Renewal, Re-Admission and the POS match web field for field. Plans and prices come from the pricing matrix. Fees, extra days, PT, paid and pending amounts, payment modes, terms and the duplicate check all work.
- **Members:** detail view, edit, delete, photo (queued offline), filters and archived members.
- **Finance:** invoices with a PDF and WhatsApp share, and expenses with a receipt photo.
- **Supplements:** all fields, photo, edit and delete, and stock alerts.
- **Owner Settings:** 10 sections. Also Staff (photo and documents), Audit Logs, Analytics, global search, dashboard charts and BMI.

**Backend**
- `GET /api/settings` returned 500 for a gym with no settings row. Fixed.
- `PUT /api/members/{id}` returned 500 (MissingGreenlet). Fixed; this affected web too.
- POS line items now link to their product through `proteinStockId`, and deleting an invoice restores the stock. Migration `012` is idempotent.
- `alembic upgrade head` now works on an empty DB (guards in migrations 001–010; no revision id changed).
- `scripts/migrate.py` builds the schema on a brand-new empty DB and exits 1 on a non-empty DB that has no version table.
- The web single member delete now uses `bulk-delete`, because there is no `DELETE /api/members/{id}`.

**Other**
- Local dev now uses only 9xxx ports: backend 9000, Expo 9081, web 9030. Ports 3000/8000/8001/8081 belong to another project.
- Agent roles are in CLAUDE.md and AGENTS.md: agy codes, Sonnet reviews, Haiku tests, Opus plans.

## 2. How we worked
- **Opus** planned and split the work into batches with owned files, then did the final check and merge.
- **agy** wrote code headless and read/edit-only (shell commands are refused in headless mode):
  `& "$env:LOCALAPPDATA\agy\bin\agy.exe" --mode accept-edits --model gemini-4-hydrogen-high --settings '{"permissions":{"allow":["read_file(*)"]}}' -p '<brief>'`
  When agy hit its quota (429), **Sonnet** coded until the quota reset.
- **Sonnet** reviewed each batch: parsed every file with `@babel/parser`, checked endpoints against the backend, ran pytest, and fixed bugs.
- **Haiku** tested on the phone over adb and wrote Maestro flows.
- **Lean loop, adopted mid-session:** small phone checks per batch that become Maestro flows; money, status and stock verified with SQL or the API instead of tapping.

## 3. How to test
- **Backend:** `cd backend && TEST_DATABASE_URL=postgresql://ez:ez@localhost:5432/eztrack_test venv/Scripts/python.exe -m pytest tests -q`. Expect 198 passed. Run it alone, because it truncates tables.
- **Local stack:** backend on :9000 against the `eztrack_e2e` DB; `EXPO_PUBLIC_API_URL=http://localhost:9000 npx expo start --port 9081` (add `--no-dev --minify` to make it faster). On the phone: `adb reverse tcp:9000 tcp:9000` and `tcp:9081 tcp:9081`. Remove only those two afterwards.
- **Maestro:**
  - `maestro test -e OWNER_IDENTIFIER=owner_e2e -e OWNER_PASSWORD=E2e-Owner-Pass1 expo/.maestro/parity/<flow>.yaml`
  - Offline flows: `expo/.maestro/offline/run_offline.ps1`.
  - Use letters-only test names; the form rejects digits in names.
- **Migrations:** test them on throwaway local DBs (empty, stamped at head, and one revision behind). Never use production.

**Maestro flow status**
- **Pass:** `settings_load`, `admission_paid_gt_total`, `pos_sale` (DB: product link set, stock -1), `analytics`, `global_search`, `dashboard_quick_actions`, `renewal_pt`, plus the earlier offline and Phase 2 flows.
- **Not reliable yet:** `admission_upi`, `admission_duplicate`, `member_edit`, `bmi`.
  - The admission flows leave a required picker empty, so the form blocks the save. `admission_upi` exits 0, but the DB shows nothing was saved.

## 4. Next steps
1. **Maestro:** fix `admission_upi`, `admission_duplicate`, `member_edit` and `bmi`.
   - Select the plan type and period in the admission flows.
   - In `member_edit`, open the Members list before tapping the member.
   - In `bmi`, use the input testIDs.
   - Add a DB check after every save so a flow can't pass without saving.
2. **Not yet run:** offline member edit syncs once, the Settings offline banner, and invoice PDF share.
3. **APK build:** local build from a short path (e.g. `C:\ez\expo`, because of the Windows 260-char path limit), or EAS (`eas login`; `expo/eas.json` already exists). Then test Phase 4 background sync and ship to users.
4. **Optional:** return the commit SHA from `/health` so each deploy can be confirmed.
5. **Low priority:** bulk Excel/CSV import (members, supplements, invoices, expenses) on mobile.
6. **Before real gyms go live:** remove the "Testing phase" note in CLAUDE.md.

---

# Session 2026-12-03 (paused, nothing committed)

All changes below are **uncommitted on `mobile`**. Local servers are stopped and the adb reverses are removed.

## Bugs found by the flows and fixed (uncommitted)
1. **Backend, affects web and production:** `GET /api/members/` list cache key had no search term and no `show_deleted`. After any unfiltered load, every search returned the cached unfiltered page for 60 s, and archived and live lists could share entries. Fix in `backend/routers/members.py`: searches skip the list cache, and `show_deleted` is now in the key. New test `test_member_search_not_served_from_unfiltered_list_cache` in `backend/tests/test_members.py`. **Full pytest run not confirmed yet.**
2. **Mobile `MembersScreen.jsx`:** an older list request could overwrite a newer search result. Fixed with a request sequence guard (`fetchSeqRef`).
3. **Mobile `BmiCalculatorScreen.jsx`:** `{bmi && ...}` rendered a bare `0` when the BMI rounded to 0, causing a "Text strings must be rendered within <Text>" error. Now `bmi > 0 &&`. Also added the `bmi-height-input` and `bmi-weight-input` testIDs.
4. **Mobile `MemberDetailScreen.jsx`:** edit validation errors were off-screen with no message, so Save looked dead. A toast now shows the first error.

## Flow and test changes
- `run_parity.ps1`: optional `<flow>.pre.sql` runs before a flow; `<flow>.check.sql` must print `t` afterwards, otherwise exit code 99. Refuses non-local DBs.
- Admission flows: pick options by testID (`admission-plan-select-option-Strength`, etc.). **Do not tap the terms switch**: the form defaults to `agreeTerms: true`, and tapping turned it off (the original failure). The flows now assert it is checked.
- `member_edit`: searches and taps the card containing "Overpay Member", scrolls to Save, checks the DB. The seeded member was renamed from "E2E Overpay Member" to letters-only "Overpay Member" (`pre.sql` does it).
- `bmi`: erases the pre-filled 175/72 before typing.
- `.claude/hooks/graphify_gate.py` + `.claude/settings.json`: blocks grep/Glob until a `graphify query` has run in the session; reminds to run `graphify update .` after code edits.

## Status
- Pass: `bmi`, `admission_upi` (DB check), `admission_duplicate` (DB check).
- `member_edit`: was failing because of bug 1. Rerun after restarting the backend.
- Settings offline banner: pass. Invoice PDF share: fails in Expo Go ("Not allowed to read file"), probably Expo Go only; re-check on the APK.

## Resume here
1. Run backend pytest: expect 199 passed (198 + the new test).
2. Start the local stack (backend :9000 needs `ENCRYPTION_KEY` = 64 hex chars), Metro in dev mode with `--clear`, adb reverse 9000/9081.
3. `run_parity.ps1 -Flows member_edit`, then the offline member edit sync check.
4. Sonnet review → commit on `mobile` → merge to `main` → push (deploys; bug 1 is live in production).
5. Then the APK build (Phase 4 background sync, PDF share).

## Update 2026-12-03 (late): phone checks done
- All changed flows pass on the phone: `admission_upi`, `admission_duplicate` (both with DB checks), `member_edit` (DB check), `bmi`, `global_search`.
- Offline member edit syncs exactly once: `expo/.maestro/offline/run_member_edit_once.ps1` (one new audit row, address updated after reconnect).
- If Maestro starts reporting on-screen elements as "not found" or hangs after many runs, its on-phone driver is broken: `adb uninstall dev.mobile.maestro` and `adb uninstall dev.mobile.maestro.test` (Maestro reinstalls them on the next run).
- Still open: APK build (Phase 4 background sync, invoice PDF share re-check), `/health` commit SHA, bulk import.

## Next: build the test APK (commands)

Two things matter for this build:
- `expo/.env` points at **production**, so the test APK must override the API URL.
- A release APK blocks plain `http://` by default, so cleartext must be allowed for the local test backend.

### Step 0: one-time setup (commit on `mobile` before building)
```powershell
cd C:\Users\KushagneeMohanta\Desktop\xyz\EZTRACK\expo
npx expo install expo-build-properties
```
`expo/app.json`: add to `"plugins"`:
```json
["expo-build-properties", { "android": { "usesCleartextTraffic": true } }]
```
`expo/eas.json`: add inside `"build"`:
```json
"test": {
  "distribution": "internal",
  "android": { "buildType": "apk" },
  "env": { "EXPO_PUBLIC_API_URL": "http://localhost:9000" }
}
```

### Option A: EAS cloud build (easier)
```powershell
npm install -g eas-cli
eas login
cd C:\Users\KushagneeMohanta\Desktop\xyz\EZTRACK\expo
eas build:configure
eas build --platform android --profile test
adb install -r path\to\downloaded.apk
```

### Option B: local build (Android SDK at `%LOCALAPPDATA%\Android\Sdk`; JDK 17 is installed)
```powershell
robocopy C:\Users\KushagneeMohanta\Desktop\xyz\EZTRACK\expo C:\ez\expo /E /XD node_modules .expo android ios
cd C:\ez\expo
npm install
$env:EXPO_PUBLIC_API_URL = "http://localhost:9000"
npx expo prebuild --platform android --clean
cd android
.\gradlew.bat assembleRelease
adb install -r app\build\outputs\apk\release\app-release.apk
```
If Gradle can't find the SDK, create `android\local.properties` containing `sdk.dir=C:\Users\KushagneeMohanta\AppData\Local\Android\Sdk`. The first build takes 20–40 minutes.

### Test the APK against the local backend
```powershell
# Terminal 1: backend
cd C:\Users\KushagneeMohanta\Desktop\xyz\EZTRACK\backend
$env:DATABASE_URL = "postgresql://ez:ez@localhost:5432/eztrack_e2e"
$env:JWT_SECRET_KEY = "local-e2e-secret"
$env:ENCRYPTION_KEY = "ab" * 32
venv\Scripts\python.exe -m uvicorn main:app --port 9000
# Terminal 2: phone
adb reverse tcp:9000 tcp:9000
```
- Log in as `owner_e2e` / `E2e-Owner-Pass1`.
- **Invoice PDF share:** Finance → an invoice → Print / Share PDF. This failed in Expo Go only.
- **Phase 4 background sync:** go offline, make an edit, close the app, reconnect, wait about 15 minutes, then check the change in the DB.
- Afterwards: `adb reverse --remove tcp:9000`.

The `test` APK works only with the phone plugged in, because of the adb reverse. For real users, build the `preview` profile with the production URL, and only after testing passes.
