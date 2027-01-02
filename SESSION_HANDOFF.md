# EZTRACK session handoff

Last update: 2027-01-02. Read this file first in a new session. Read `CLAUDE.md` and `AGENTS.md` for the rules (branches, agent roles, testing policy, ASD-STE100 writing).

## 0. START HERE (2027-01-02, 14:20): the release is live

`main`, `webapp` and `mobile` were pushed at 14:15 (`4f0328a`). The new server answered at 14:17, so migrations 021 and 022 ran. The website has the new code. The new APK was built at 14:18 (live server address and release signature checked), installed on the phone A001T, and opens on the dashboard. The previous APK is in `%LOCALAPPDATA%\Temp\eztrack_prev_1ce0e44.apk`.

**Not checked on the live site:** a real login, a real bill, and Render memory (no access from this computer).

**Website resets:** from this computer (Roarnet broadband), many requests to `eztrack.pages.dev` stop with "Connection was reset". It started before the new version was live. Another `pages.dev` site also had it, but `www.cloudflare.com` and the API did not. The likely cause is the internet provider. Test with mobile data. An own domain can be the solution.

**What is in the release**
1. Low stock: only the gym limit decides (`87eaae5`).
2. GST included in the price, with one percent for each bill type (`40d0972`, server in `46f6c3a`).
3. Automatic WhatsApp bills: switch in Settings > General (Manual is the default), credit check, status line and a separate low-credits banner (server `46f6c3a`, web `ba1cd8d`, mobile in the next commit).
4. Offline bills: after the sync, the server makes the bill image and sends it.

**Checks that are complete**
- Full server test: 631 of 631 passed (2027-01-02 13:57, about 17 minutes).
- Browser: specs 12, 16, 18, 19, 21 pass. Specs 09, 11, 13, 20 passed before the last small web edits. `next build` passes.
- Phone (Expo Go, local server, fake provider): Manual bill, GST 12 on the bill, low-credits banner, offline bill (one invoice, one message, `imageSource` SERVER), and the save of Manual, Automatic and the limit in Settings.

**Not proven**
- An Automatic bill that is saved **online** on the phone. Expo Go has no image module, so the window shows "Not sent on WhatsApp: this app cannot make the bill image". Only the new APK can prove it.
- A real Fast2SMS send.

**On hold:** the live WhatsApp test. Start it only when the user says so. The templates are published, but the user has not sent them for approval yet. The user also enters the Fast2SMS key in Settings > WhatsApp. The balance is Rs 50; error 999 means one recharge of Rs 100 or more. The permitted numbers are in the memory file `whatsapp-test-numbers.md`.

**User rule for approvals:** do not ask many times. Only the go-live and the live WhatsApp test need an approval.

**Done after the release (live, pushed on 2027-01-02)**
1. **Client number fix.** The server gives the number at the save. New Admission (web) and Billing (mobile) send null. Add Member (web and mobile) sends a number only when the user typed it, with `clientNumberTyped: true`. A taken typed number gives 409 "Client number N is already in use." and saves nothing. A taken number without the flag (old apps) gets the next number.
   - Tests: `backend/tests/test_client_number.py` (9), Playwright spec 22 (3 of 3), phone in Expo Go (4 of 4, also offline). Specs 09, 16 and 21 pass.
   - Limit: a number that is typed offline and is taken at the sync becomes a conflict. The user must discard the entry and type it again.
   - The newest APK has the phone part. It was built at 14:51 from `73f24c8`, is installed on A001T, and has a copy in the phone folder `Download` (`EZTRACK-2027-01-02.apk`).
   - Not checked: production has the index `ix_member_gym_receipt` (read-only check).
   - Member **edit**: a number in use gives the same 409. A typed or edited number can be 0 to 999999999, so that the next numbers fit in the 32-bit column. Without the flag, a number outside this range gets the next number.
2. **Faster server tests.** 2 min 50 s in place of 17 min. Four parts, files shared by measured time (`backend/scripts/split_tests.py`, `test_times.txt`), low password hash cost in tests only, only used tables are cleared, and connections stay open during one test.

3. **Template text for the owner.** Settings > WhatsApp on the web shows the template text with labelled boxes (`Customer name`), not the sample values. The sample values go to WhatsApp only as examples for the approval, and into a test message. The superadmin screen did not change. Specs 08 and 18 pass.

4. **One login for superadmin and gyms** (live since 2027-01-02 16:17, commit `8821eda`, production is on `023_single_login`).
   - Everyone uses `/login` and `POST /api/auth/login`. The page `/superadmin/login` and the route `/api/superadmin/login` are removed. Cloudflare keeps a copy of a removed page for up to 7 days at the exact address. The user purges that copy (no redirect rule). After you remove a page, check the exact address with no query text. The web opens `/superadmin` or `/webapp` from the role.
   - Migration `023_single_login`: the superadmin name is in `LoginIdentity`, and `RefreshToken` can belong to a superadmin. It was tried from the real old state: up, down, up, and it stops on a name conflict. Production was checked (read-only): one superadmin, no conflict.
   - Superadmin session: access token 30 minutes, refresh 12 hours from the last use. One browser holds one session.
   - A password change stops all older superadmin tokens at once (claim `pwv`).
   - A superadmin login from the mobile app gets 403 "Superadmin login works only on the website."
   - A page that closes during a refresh loses the new token. For 30 seconds, the server accepts the token directly before it one more time (`replace_lost_successor`). Gym sessions do not have this yet: a gym user can be logged out in the same case (older fault).
   - Only one tab refreshes at a time (`navigator.locks`). A network fault does not log the superadmin out.
   - Do not rename the superadmin during the deploy.

5. **Customer search on the protein bill** (server and web live since 2027-01-02 16:57, commit `6d860ce`, production is on `024_khata_name_phone`; the mobile part is on `mobile`, commit `f45ea51`, and in the newest APK).
   - **A customer is the name and the phone together** (user decision). Another name with the same phone is a new customer (family). Capital letters and extra spaces do not count.
   - `GET /api/khata/customer-search?q=` is open to STAFF, with the full phone and the due (user decision). Sources: Khata, members, old bills. `GET /api/khata/customers` stays OWNER and MANAGER only.
   - `POST /api/invoices` takes `khataCustomerId`. A wrong or deleted id never stops the bill: then the name and phone rule applies.
   - Migration `024_khata_name_phone`: the unique index is now on gym, phone and name. After the first family number is saved, a downgrade stops, and the old code must not run again without a check.
   - The name rule is in `normalize_khata_name` (Python) and `normalize_khata_name_sql`. Keep both and the index the same.
   - Phone test in Expo Go: pass (list, due, new customer, family number, add a number, offline sale). Not tested: the dark theme of the mobile form.
   - **Newest APK:** built 2027-01-02 17:21 from `f45ea51`, installed on A001T, copy in `Download/EZTRACK-2027-01-02-v2.apk` (45 MB, live server address and release signature checked).
   - Build command (PowerShell, in `expo/android`, with an empty `TEMP` folder and `EXPO_PUBLIC_API_URL` set to the live server): `.\gradlew.bat assembleRelease "-PreactNativeArchitectures=arm64-v8a,armeabi-v7a" -x lintVitalAnalyzeRelease -x lintVitalReportRelease -x lintVitalRelease`. Without the architecture option the APK is 88 MB. It takes about 4 minutes.
   - If `adb` does not answer, connect the USB cable again first.
   - Screens: `CustomerPicker.jsx` in `frontend/src/webapp/components` and in `expo/src/components`. Keep the two the same.
   - Open question to the user: the import of old Khata files still matches by phone only (`khata_import/matching.py`), so the balance of a sibling can go to the wrong person. Recommended: ask "same person" or "new customer".
   - Spec 21 makes more than 10 logins. Run it in groups with a pause of 60 seconds.

**Next small fix: send templates for approval.** The live send took more than 60 seconds, so the web showed a timeout, but all 7 templates were sent (Pending, 2027-01-02 15:42). Send some at the same time on the server, and load the real status after a timeout.

**Then:** the Playwright speed plan (section 2h), then the next steps in section 3.

## 1. Current state

This section shows the live version, before the release in section 0.

- **Start with section 0.** Section 2h has the WhatsApp details.
- `main`, `webapp` and `mobile` have the same code (`1452148`). This handoff update is a later commit on `webapp` only.
- Live: website on Cloudflare Pages (`https://eztrack.pages.dev`), API on Render (`https://eztrack.onrender.com`). Both had the newest code on 2027-01-02 01:42. Nobody signed in to the live site to check it.
- Database head: `020_whatsapp_billing_templates`. It is live.
- Backend tests: 517 of 517 passed (2027-01-02, three new local databases in parallel, about 18 minutes). Set `ALLOWED_ORIGINS=http://localhost:3000` for the run. If many tests fail with a missing column, the local `eztrack_test` schema is old: drop its `public` schema and run again.
- Web Playwright suite (`frontend/tests/e2e/`): specs 01 to 19, 43 of 43 passed (2027-01-01). Spec 20 (bill image), 5 of 5 passed (2027-01-02). After the bill image change, only specs 09, 11, 20 and the manual share test of 18 ran on the final code.
- **Latest APK:** `expo/android/app/build/outputs/apk/release/eztrack.apk` (arm64 + armv7, about 45 MB, production API, release key). Built 2027-01-02 01:06 from `1ce0e44`. Server address and signature checked. **Not installed or opened on a phone yet.** Older APK: 2026-12-31 from `218647d`, on the phone A001T.

## 2. Done (this period)

### Platform and superadmin
- Superadmin panel: dashboard, gyms, plan tiers, settings, gym subscription control, maintenance notice and restrict mode.
- Trial: 7 days, then read-only. Purge after 7 more days.
- Read-only mode returns HTTP 423 on writes. Web and mobile show banners.
- Superadmin account is in the DB. It was created from `SUPERADMIN_USERNAME` / `SUPERADMIN_PASSWORD_HASH` in the root `.env` and on Render.

### Plan checkout with coupons (Phase 2, no payment gateway yet)
- Superadmin creates coupons: percent or flat, plan limits, total and per-gym limits, validity dates, months granted.
- Gym owner: Subscription page on web and mobile. A 100% coupon activates the plan at once. A price above zero returns "Online payment is coming soon".
- Mobile: Subscription is in the side menu (owner only), in Settings, and opens from the access banner.

### Billing and invoice PDF (web and mobile)
- One Confirm button, then a "Bill saved" modal with Download and WhatsApp.
- Invoice PDF shows: member photo, all member fields (full phone and address, Aadhaar last 4 only), membership details per bill type (Admission, Re-admission, Renewal), price breakup (plan, admission or re-admission fee, PT, extra charges, Discount line), summary, terms.
- Font size is 1.5x. When the gym has no address, phone or logo, the PDF shows demo text and a "YOUR LOGO" box.
- The admission validity date is not on the invoice. Renewal shows Next Due.
- Receipt number uses the invoice id (API returns `latestInvoiceId`). It matches the Invoices page.

### Mobile only
- WhatsApp: see section 2b (image and message). If WhatsApp and WhatsApp Business are both installed, the user picks one.
- Invoice screen: round icon buttons (Download, WhatsApp, Delete, Close).
- No internet: red "No internet connection" bar on login; login stops at once when offline; login time limit 30 s; the offline bar says "No internet connection".

### Fixes
- Web: a write after a new tab or browser restart got CSRF 403. The app now refreshes the session and sends the request again.
- Web: the duplicate-member check got 422 (numbers sent as numbers). Fixed.
- Web: Members list and 4 other raw fetches now send the Bearer token (browsers that block cross-site cookies showed empty lists).
- Web: the READ_ONLY message stays on screen. A generic error toast no longer replaces it.

## 2d. Bills in Khata, discounts, Renewal fix (2026-12-30)

Rules: `KHATA_BILLS_PLAN.md`. The invoice is the only record of a bill. Khata balance = GAVE - GOT entries + due of the linked bills.

- **Khata**: filter All / Supplement / Member. Old entries are Supplement. Unpaid admission, renewal and re-admission bills are Member. Unpaid protein bills are Supplement. A payment in Khata changes the bill, and a payment in Finance changes Khata.
- **Discount**: in the billing forms and when an old due is paid (Finance, Pending Balances, Khata "You got"). A discount is never a due. A protein bill can have an additional amount.
- **Migration 018**: adds `Invoice.khataCustomerId` and `KhataEntry.category`, and links the unpaid bills that exist. A customer with the same name and no phone gets a new Khata customer. A downgrade and a second upgrade make double customers: do not downgrade.
- **Web Renewal and Re-admission fix** (`99136e0`, live 01:49): API dates are dd/MM/yyyy (use `parseApiDate`), stored phones have +91. The readmission discount percent is now taken off the admission fee. Before, the code charged that percent.
- **Mobile**: same features and fixes, and an empty Paid field blocks the save. **Not in an APK yet.** The old APK saves an empty Paid field as fully paid.
- Phone test (Expo Go, local backend): `khata.yaml` 95 steps passed, filters passed, "You got" on a member due passed. The other phone tests are done, see section 2e.
- For the next phone test: log in on the phone as `owner_khphone` first (local database `eztrack_khata_phone`; the plan prices are in this gym). The seed script and the password file are in the session scratchpad and can be gone; then make a new gym.
- **Live since 2026-12-30 02:36** (`69a3421`). The server started with the new code, so migration 018 ran. The website has the new version. Live Khata numbers are not checked in the live app: the user must look at them.
- No backup of the live database exists from before migration 018.

**The user will check these later (not done on 2026-12-30). Ask for the result at the start of the next session.**
- [ ] Refresh the website on each computer that has it open.
- [x] The old Khata entries are all under Supplement (read-only check, 2026-12-31).
- [x] Double dues: none (read-only check, 2026-12-31, see section 2f).
- [x] "Readmission Discount (%)" is the percent to take off the admission fee (user confirmed the rule on 2026-12-30).
- [ ] Before the update to the new APK, on each phone with a build older than 2026-12-31: type 0 in "Paid" when a customer pays nothing.

**Next steps, in order**
1. Done: the live Khata check. There are no double dues.
2. Done: the user confirmed the "Readmission Discount (%)" rule.
3. Done: phone test of section 2e.
4. Done: the new APK (2026-12-31 v2) is on the phone. `main` and `mobile` are at the same commit.
5. Open points: were any of the 8 Khatabook bills with extra money skipped at the import; the branch Phone and WhatsApp fields contain two numbers each; the user checks the live GST page, bills and signatory name.
   - **Old Khata import:** it uses the same rule (name and phone together). The same number with another name asks "Same person" or "New customer". "New customer" keeps the number. Code: `_CustomerRegistry` in `backend/services/khata_import/matching.py`.
   - **WhatsApp templates:** "Send for verification" sends up to 4 templates at the same time. After a timeout, the website loads the status again for up to 90 seconds.
   - These two changes were pushed to `main` on 2027-01-02 17:55 (`fe6ecb0`). The website has them (checked). The API answers 200, but its version is not proved: nothing in the API shows the commit. Check "Events" in Render. No migration and no new APK were necessary.
6. Later: daily database backups, paid Render plan, Razorpay after KYC, CI, own domain.

## 2e. Phone test and mobile fixes (2026-12-30, later session)

- Phone test (Expo Go, local gym KHATAPHONE, login `owner_khataphone`): admission, renewal, re-admission and protein with a discount and part payment PASS. Empty "Paid" blocks the save in all four forms. Discount payments in Finance and Pending Balances PASS. Khata filters and balance PASS. An offline bill syncs one time only.
- **Fixed in the code and pushed to `webapp` and `main` (`704dfbf`, docs `e0fc920`). Tested on the phone, NOT in an APK.** The push had no backend or website change. After it, the API and the website answered 200. The deploy status was not checked. Sonnet review: no blocking issues.
  - Finance loads the invoice list again on each focus. Before, a new bill showed only after a pull down.
  - Khata bill rows have an "Open bill" link. It opens the bill in Finance.
  - A stopped save scrolls to the highest wrong field and shows the message of that field (`useScrollToField.js`).
  - A gym with no plan shows "No plans yet. Add a plan in Settings first."
- `expo/.maestro/billing-discount.yaml`: all bill and payment steps passed in one run (178 steps). The last step (close the window with Back) passed only in a separate short test. Run the full file one time more. Names must have letters only, and each run needs new names and phones.
- Known limit: "Open bill" puts a new copy of the tabs on top of Khata, as the side menu does. Back returns to Khata.
- **Phone test of the four fixes: PASS (2026-12-30, Expo Go, local backend).** `billing-discount.yaml` passed in full (179 steps, exit 0). "Open bill" needs 4 Back presses to return to Khata. The scroll in Re-Admission is not proved, because the wrong field was possibly already on the screen.
- Test files, outside the repo, in `C:/Users/KushagneeMohanta/AppData/Local/Temp/claude/s/`: `640727834352/scratchpad/khata_phone_env.sh` (backend variables), `khata_phone_owner.env` in the same folder (login for KHATAPHONE), `855516597023/scratchpad/ph.py` (fast phone driver; do not run it together with Maestro).
- Local gym with no plan: `owner_noplan` / `OwnerPass123` in `eztrack_khata_phone`. It has 205 unpaid bills "Bulk 001" to "Bulk 205". KHATAPHONE member 21 had a plan "Old Plan" that is not in Settings.
- Last names and phones used in tests: "Zb ... Ac", up to 9000000215. Use new ones.
- The user wants fast phone tests: fill all fields at once and test only what changed.
- Cloudflare: the user moved it to a different account on 2026-12-30 and made the password change. Rule from the user: push only, do not run deploy commands. Check production about 1 minute after a push to `main`. Edit the production database only when the user says so.

## 2f. List order, Pending Balances and plan checks (2026-12-30, last session)

- **Server and web:**
  - Bills, expenses and pending balances have a stable order. Bills and expenses of one day show the newest first. Before, the order was random and a page could skip or repeat a row.
  - Pending Balances loads all bills. Before, web and mobile showed a maximum of 50 with no message. The server default is now 200, which also helps the old APK.
  - A deleted plan (member or Personal Training) that is added again shows again. Before, it stayed hidden.
- **Mobile (needs a new APK):**
  - Re-Admission has no invented plans when the gym has none.
  - Renewal and Re-Admission stop the save when the plan or duration of the old member is not in Settings. Before, a bill of 0 rupees was possible.
  - Pending Balances loads all pages.
- Checks: 396 backend tests passed after the first fix. After the other changes, only the related tests ran (47 passed, user decision). The web build passes. The Playwright suite was not run. Phone check PASS. Sonnet review: no blocking issues.
- Known limits: the Finance title "Invoices (50)" counts the loaded bills only. A due that is paid while more than 200 rows load can hide one row until the next refresh.
- **Offline photo (mobile, needs a new APK):** New Admission, Renewal and Re-Admission lost the photo when the save was queued offline, and hid a failed upload. `api.postWithPhoto` now queues the bill and the photo together. In the sync list, "Discard" on a photo row removes only the photo. Before, it also removed the bill that was not sent.
  - Phone test (Expo Go, local backend, fake local photo storage): admission online, admission offline and re-admission offline PASS. Discard of a photo PASS. Renewal offline with a photo was not tested. In one run the first tap on save did nothing and the second one worked; the cause is not known (possibly the test driver and the terms switch).
  - A STAFF user cannot upload a member photo (403), so the photo row fails for that user.
- **Khata colours and dashboard card (2026-12-31).** "You will get" is red and "You will give" is green (web and mobile). The dashboard has a "You Will Get" card for owner and manager. The user asked for no tests: only a review and a parse check were done. The new steps in `13-khata.spec.js` were not run. The mobile part is in `EZTRACK-2026-12-31-v2.apk`, not in `EZTRACK-2026-12-31.apk`.
- **Double sales in the live Khata: checked 2026-12-31 (read-only), none.** The live database has no bills yet, and no old entry is there twice. Some customer names are there more than once. The user confirmed that they are different people: do not merge them. The live database is reachable only when `ZTNATunnelService` is off.
- **Next:** the user installs the new APK and checks it.

## 2g. My Account and new staff rules (2026-12-31)

- **My Account (web and mobile)**: a list with Gym name, Username, Email and Password. Each row opens its own page (user request: no clutter). Web: `MyAccount.jsx`, opened from the sidebar footer. Mobile: `MyAccountScreen.jsx` and `MyAccountEditScreen.jsx`, opened from the user card in the drawer and in Settings.
- API: `backend/routers/account.py`, prefix `/api/auth/account`. The primary owner can change all four. All other users can change only their password. An email change needs an OTP that goes to the new email. A password change stops all other sessions (an access token can live for up to 30 minutes).
- The gym name is the account name only. The menu and the invoices show the branch name from Settings.
- **Staff rules (from QB-project)**: the list shows the primary owner first (`GET /api/staff?includeOwner=true`; old apps do not send this and get the old list). A MANAGER can add, archive and restore STAFF. Only an OWNER can change roles, delete permanently and use bulk delete. Nobody can archive or change the role of the own account. Photo and document changes now also check the rank.
- No migration. The database head stays `018_khata_bills`.
- Tests: backend 411 passed, then 118 account, login and access tests passed after the last backend change. Playwright 30 of 30, then 6 of 6 after the new layout. Phone (Expo Go) PASS, `my_account.yaml` PASS.
- Known limits: the wrong-password limit (5 in 15 minutes) counts per server worker, so about 10 tries are possible. The browser Back button does not return from an edit page to the list.
- Mobile layout rule: Android resizes the window for the keyboard. A `KeyboardAvoidingView` with a fixed footer adds the space again and hides the fields.
- **Live since 2026-12-31 23:20** (`218647d` on `main`, `webapp`, `mobile`). The API routes and the website code are checked live without a login. My Account is not checked with a real login: the user must open it on the website and in the APK.
- The user does not want a phone number for the owner account.
- **OTP emails (2027-01-01)**: production sends from `onboarding@resend.dev`. Resend delivers from it only to the email of the Resend account, and refuses all others (403 in the Resend logs). My Account now shows "The email could not be sent" (503) and removes the OTP, so the user can try again at once. 415 backend tests pass.
- **Registration stays blocked on purpose (user decision)**: signup needs the email OTP, so new users cannot register now. Signup and Reset Password still show the general "OTP sent" text, so that nobody can find out which emails exist.
- **Warning:** a verified domain in Resend plus a new `RESEND_FROM_EMAIL` on Render opens registration to everyone. The user wants this together with Razorpay. If email is necessary before that, add a signup switch first.

## 2h. WhatsApp through Fast2SMS, and settings defaults (2027-01-01 and 2027-01-02)

Plan: `FAST2SMS_WHATSAPP_PLAN.md` (flows, edge cases, releases). It replaces the Meta Tech Provider route, which is paused. The user wants to apply for it in about April or May 2027, so the credit fields stay in the code.

### Status

| Part | Status |
|---|---|
| Release 1a: connection, encrypted API key, superadmin templates, verification, test message, delivery reports | Live (`94e736b`) |
| Settings defaults only in the backend, minimum value 1 | Live (`94e736b`), mobile in `1ce0e44` |
| Seven superadmin templates, one "Message Templates" section for the owner, manual share with these texts | Live (`1bdcc0b`) |
| Mobile: backend settings, new share texts, no PDF on WhatsApp, 8 s start limit | Pushed (`1ce0e44`), in the new APK, APK not installed |
| Web bill on WhatsApp as image + text | Live (`1452148`) |
| Release 1b: proof with the real RMG account | **Not started. It waits for the user** |
| Release 2: automatic bills | Built, not live (section 0) |
| Release 3: automatic plan alerts | Not built. It needs the paid Render plan |
| Release 4: superadmin WhatsApp for subscription alerts | Not built. It needs a second number and account |

### Decisions by the user

- Each gym owner connects their own Fast2SMS account in Settings > WhatsApp. The account that exists now belongs to the gym RMG. The superadmin gets a separate one later.
- Only the superadmin writes templates. The owner only sends them for verification. There is no owner editor.
- The list has 7 templates: Admission, Re-Admission, Renewal, Protein, Plan Expiry Alert, Plan expiry, Plan Expiry Grace. Test message, Bill and Bill without image are removed.
- Manual share uses the published superadmin text, whatever the approval status is. Only automatic sends need approval. Without a published text, the saved text of the gym is used.
- **Message form:** bills = image + text. Payment reminders (pending balance) = image + text on mobile, because the image shows the amount. Plan expiry alerts = text only. A PDF is never sent on WhatsApp. It is only for invoice download. (The web payment reminder is text only, as before.)
- Three plan alerts: before, on the day, grace. The interval is 3 days and read-only. An alert on or after the due date is not sent: the expiry message replaces it. Time: 10:00 in the gym time zone. Language: English.
- RMG has 7 alert days and 7 grace days (changed in production with permission).
- The API key is only in the encrypted database table. The user enters it. Never put it in `.env`, chat, files or logs.
- Day values, limits and the invoice start number are 1 or more. Fees, discount and GST percent can be 0. PUT gives 422 for other values.
- The backend is the only owner of settings defaults (`backend/core/gym_settings_defaults.py`, read with `effective_setting`). Web and mobile have no copies. Bills wait for the settings and do not guess.
- Test each template one time only (small balance), and only to the permitted numbers. The numbers are not in the repo: ask the user.
- Tests must be quick: do each step once, and do not repeat similar steps.

### How it works now

- **Templates:** migration `020`. Manual texts: `backend/services/whatsapp/manual_templates.py`. The server fills `{gymPhone}` from the default branch. Without a phone, it removes that sentence.
- **Web bill share:** `frontend/src/webapp/utils/billImage.js` makes a PNG from the bill PDF (`pdfjs-dist` 5.5, loaded on click). `whatsappShare.js` and `useBillShare.js` do the share. A phone browser shares the image and text. A computer copies the image, opens WhatsApp Web with the text, and the user presses Ctrl+V. After 20 s without an image, only the text goes. Do not upgrade `pdfjs-dist` to 5.6.83 - 6.2.107 (npm audit GHSA-hq66-cqwq-w95j).
- **Mobile share:** the native module makes the image. If it fails, the chat opens with the text only and a toast shows.
- **Mobile settings:** `expo/src/services/gymSettings.js` (8 s limit, saved copy). Without any settings, bills stop with a message.
- **Mobile start:** with a server that does not answer, the app opens with the saved session. Late answers cannot restore an old session.
- **Receipt number fix:** a bill response returns the bill that was just made, also when its date is earlier than an older bill (`_attach_latest_invoice`, `just_billed`).

### Not tested

- A real Fast2SMS connection, verification, send and delivery report.
- The WhatsApp buttons in the new APK (Expo Go has no image module), and the block of a supplement sale without settings.
- Web bill image: real paste in WhatsApp Web, real phone browser, Safari, a bill with terms, and a bill with more than one page.
- Phone check in Expo Go passed: login, supplement sale, gender picker, invoice detail, start with a silent server (8 to 13 s), recovery, logout.

### Cautions

- **Production database:** it uses the Supabase transaction pooler (port 6543). Never use a session `SET` or `set_session(readonly=True)`. It leaked a read-only mode to live connections on 2027-01-01 and was reset. Use `BEGIN; SET TRANSACTION READ ONLY; ...; ROLLBACK`. Change production data only when the user says so for that change.
- Do not use `{daysLeft}`, `{expiryDate}` or `{receiptNumber}` in the four billing texts until all phones that send bills have the new APK. The old APK cannot fill them.
- Fast2SMS error 999 means that the account needs one recharge of Rs 100 or more. The user does the recharge.
- WhatsApp can class the friendly billing texts as Marketing (about Rs 0.95 in place of Rs 0.25).

### Open decisions for the user

1. GST: bills save the tax as 0 on web and mobile, also when GST is on (not new). Add it on top, show it as included, or leave it?
2. New products get their own low-stock limit of 5, so the gym limit applies only to products with an empty limit. Suggestion: a new product uses the gym limit.
3. The PDF download button in the window after a bill: it stays now. The user can ask to have it only on the Invoices page.

### Decisions on 2027-01-02 (they replace open decisions 1 and 2)

- **Low stock:** only the gym setting decides. There is no limit for each product. `ProteinStock.StockThreshold` is not used. No data change.
- **GST:** included in the price, calculated after the discount. Each bill type has its own percent (Admission, Re-Admission, Renewal, Protein). Each bill saves its percent, so old bills do not change.
- **Automatic bills (Release 2):** approved. See section 11 of `FAST2SMS_WHATSAPP_PLAN.md`.
- Order of work: low stock, GST, automatic bills.
- The new APK is on the phone A001T and opens signed in as RMG. Its WhatsApp buttons are not tested: no live member has a permitted test number.

### Test speed (user decision, 2027-01-02)

- For this release, run only the browser tests that the change affects.
- After the release, make the Playwright suite faster on the local computer:
  1. Log in one time and use the saved login again (`storageState`).
  2. Run 2 or 3 workers, each with its own test gym. Keep the specs that change platform settings in one separate worker.
  3. Run on the finished build, not on `next dev`. `next start` does not work with `output: 'export'`: use a static file server for `out/`.
  4. Replace the fixed waits (`waitForTimeout`) with waits for an item.
  5. Move checks that need no browser to code tests or server tests.
  6. Measure the time before and after.
- Do not use GitHub computers (GitHub Actions) for the tests. The user does not want them now.
- Server tests: use `backend/scripts/run_tests_fast.sh`. It starts a separate temporary Postgres with `fsync=off` on port 9432, with one new database for each part. It needed about half the time for each test. Never change `fsync` on the main local Postgres.
- Minimize the Antigravity window during tests. It used about 2.5 of the 4 processor cores to draw the screen.
- Two test workers must not share one gym: spec 09 failed with 400 in a group and passed alone. The login limit (10 in 60 seconds) also stops fast reruns of spec 21.
- Keep the laptop on the charger and awake during tests. On 2027-01-02 it went to sleep for 33 minutes.

### Known small faults (not fixed)

- The bill image route sets the private `request._form` of Starlette (`routers/whatsapp.py`). `requirements.txt` has no version for FastAPI. Test the bill send again after an upgrade.
- `backend/routers/automation.py`: the overdue bulk reminder uses the Plan Expiry Grace text ("membership ended") for unpaid bills. No screen calls it. Correct it before a button uses it.
- `{gymPhone}` always uses the default branch.
- `AddMemberModal.jsx`: the manual period map does not have `Quaterly` and `HalfYearly`.
- Mobile: the member search for a renewal needs the server. Dashboard and list requests have no time limit.

## 2a. Open work (2026-12-16, committed on `webapp`, not pushed)

Phone A001T (serial 00258665D009228), demo account on production. The user allows tests on it. `adb install -r` works on this phone.

- Phone check of the APK: Subscription menu PASS. Invoice round icons PASS (they are at the bottom of the modal; scroll). Download opens the share sheet with the PDF: PASS. PDF receipt `EZT-...`: PASS.
- Bug 1 (backend, fixed, not deployed): admission PDF showed "Type: Other". Cause: `editReason` is "New Admission ..." but `map_invoice_response` needed the exact text "Admission". Fix: `_detect_invoice_type` in `backend/routers/invoices.py` (start-of-text match on the reason, then the item description). Test: `backend/tests/test_invoice_type_detect.py` (12 cases pass; checked by extracting the function).
- Bug 2 (mobile, fixed, new APK installed on the phone and checked): the Finance list showed `#INV-xxxx`, the PDF `EZT-xxxx`. The list now uses the gym invoice prefix. Search with the label works.
- Sonnet review: no blocking issues. Its finding 1 is fixed. Finding 2 (an edited Protein invoice becomes "Other") is older and still open.
- New Maestro flow `expo/.maestro/invoice_receipt_and_icons.yaml`: PASS on the phone (18 of 18 steps). To run it on the installed app, use a copy with `appId: com.eztrack.mobile` (the file uses Expo Go). It does not clear app data.
- **Expo Go**: use it for screen changes. Build an APK only for changes in `expo/modules/eztrack-whatsapp` and for the release.
- WhatsApp and PDF actions on the invoice screen now wait for the member data (without it there is no number). Checked on the phone.
- To do: ask the user before a push to `main` (deploys). Then check on the phone that a new admission PDF shows "Type: Admission".
- WhatsApp: the test number 9000000001 has no WhatsApp account. WhatsApp then shows the last open chat without the PDF (nothing is sent). Ask the user for a real number to test. Do not message real contacts.
- Test data "Zz Apktest Phone": already gone (checked 2026-12-29).

## 2b. Bills, WhatsApp images, signature, logo (2026-12-28, pushed to `main`)

- **Bill created by**: the PDF (web and mobile) shows the creator. It uses the existing `Invoice.lastEditedBy` field (user decision: no new column). The backend now saves the logged-in person at creation. A payment or an edit does not change it. The API returns `createdBy` and `latestInvoiceCreatedBy`.
- **Signature**: `Branch` fields `authorizedSignatory` and `signatureImage` (migration `016_branch_signature`). Set them only in Settings > Branch Details (web and mobile). The PDF reads them from the branch details. Bills do not store a branch, so all bills use the default branch. One bill PDF was checked after this move. The changed backend, Playwright and Maestro signature tests were not run (user decision).
- **WhatsApp (mobile)**: every bill and reminder goes as a PNG image with the message as its caption, in one intent (user decision). The local module `expo/modules/eztrack-whatsapp` changes the PDF to a PNG (1600 px wide). The message has no links. The PDF stays for Download and Print only. Reason: WhatsApp ignores the text that comes with a PDF.
- **Payment reminder (mobile)**: Billing > Pending > Remind sends a due card image and a message (`expo/src/services/paymentReminder.js`). The web reminder stays text only, because a browser cannot attach a file to WhatsApp.
- Fixed on 2026-12-29, see 2c (older web faults): `AdminSettings.jsx` uses `handleInputChange` (GST on), `proteinDefaults` and `handleProteinDefaultChange`, which do not exist. `webappSidebar.jsx` and `MobileSidebar.jsx` use `Activity` without an import.
- **Terms on bills (web and mobile)**: each bill prints the terms for its own type (`termsForBill` in both PDF generators). The mobile bill screen loads the latest terms before it makes the bill. A type with no terms prints none, so set terms for all four types in Settings > Terms.
- **Bill layout (web and mobile, user design 2026-12-28)**: joined member lines (Name and Client #, Mobile / WhatsApp when equal, Gender and Age, Type and Plan), one summary bar (two rows for more than 5 values), terms in 3 columns.
- **Logo upload**: the web app converts the logo to a PNG (max 800 px) before the upload and shows the reason from the server. The server deletes the old logo only after the new one is saved. The cause of the user fault on the live site is not confirmed: if it occurs again, read the new message ("Image storage is not available" means that the storage settings on Render are wrong).
- **Later (Phase 3)**: when a gym has the WhatsApp API and credits, send the image and message through the API. With no credits, use the phone share.
- Checks: 310 backend tests pass, `next build` passes, migration 016 works up and down. Sonnet review: findings fixed.
- Phone test (local backend): one member reminder, one supplement reminder and one bill (invoice screen) were sent with image and message. All three were delivered. Before the image change, the invoice and renewal PDFs were delivered too.
- **Deployed 2026-12-28** (commit `23a7c8b` on `main`, `webapp`, `mobile`). The live server and website have the new code. The production APK is on the phone and opens at the sign-in screen. The admission and protein bills were sent with their own terms before the deploy, on the local test gym. The new bill layout and the logo fix were pushed later on the same day. Not checked yet: a bill in the live gym, and the new layout on the phone.
- Web tests: Playwright 17 passed before the signature moved to the branch (new: `11-invoice-signature.spec.js`). For the suite, the backend needs `SUPERADMIN_USERNAME` and `SUPERADMIN_PASSWORD_HASH`.
- New Maestro flows: `invoice_whatsapp_image.yaml` (stops before Send; not run after the change to image) and `settings_branch_signature.yaml` (not passed yet). They need an installed local-API build, not Expo Go. Maestro can remove `adb reverse`; add tcp:9000 again.
- **Expo Go**: use it for screen changes. Build an APK only for changes in `expo/modules/eztrack-whatsapp` and for the release.
- WhatsApp and PDF actions on the invoice screen now wait for the member data (without it there is no number). Checked on the phone.
- To do: ask the user before a push to `main`.
- Known limit: the web PDF does not print Odia or Hindi letters.
- **Warning:** Metro keeps `EXPO_PUBLIC_API_URL` in its cache. After a local-API APK build, use an empty `TEMP` folder for the production build. Then check that `assets/index.android.bundle` contains `eztrack.onrender.com` and not `localhost:9000`.
- For a faster local APK build, add `-x lintVitalAnalyzeRelease -x lintVitalReportRelease -x lintVitalRelease`. Do not run the backend tests during a build (the CPU is full and the tests time out).

## 2c. Web faults and Expo Go (2026-12-29)

- **Rule from the user:** test the phone in Expo Go only, with the local backend. Do not test on the installed APK.
- Web: the GST tab failed when GST was on (`handleInputChange` does not exist). It now uses `handleChange`. The unreachable protein defaults block is removed. The two sidebars import `Activity`. New test: `12-settings-gst.spec.js`.
- Mobile: the app crashed at start in Expo Go, because `whatsappShare.js` imported `react-native-share`. It now loads that library only when the native WhatsApp module exists.
- Mobile: the PDF share failed in Expo Go ("Not allowed to read file under given URL"). `printHtmlToCacheFile` in `invoicePdf.js` makes the PDF again as base64 when the copy fails. The payment reminder uses it too.
- Checks: Playwright 11 and 12 pass, the web build passes, Sonnet found no blocking issues. In Expo Go, `login_owner`, `invoice_receipt_and_icons` and `settings_branch_signature` pass. The PDFs of one admission bill and one protein bill show the new layout, the correct terms, the signatory and the creator.
- APK check (2026-12-29, live gym, user approved): one admission bill was sent on WhatsApp as an image with the message, and WhatsApp showed "Delivered". The bill shows the real logo, signature image and 9 terms in 3 columns.
- Not tested: the payment reminder after the change, and a protein bill from the live gym.
- With exactly 4 terms, the bill shows 2 + 2 and the third column is empty. This is normal for the 3-column layout.
- The user uploaded the branch logo and signature on the live website with success.
- Local setup: Expo Go 58.0.7 is on the phone. Set all storage, email and superadmin variables to blank or local values before you start the backend, because it also reads the root `.env` (production values).

## 2d. Khata and Migration (2026-12-29)

- Plan and rules: `MIGRATION_PLAN.md`. Web only: `Khata.jsx`, `Migration.jsx`, `webapp/migration/`. Server: `routers/khata.py`, `routers/migration.py`, `services/khata_import/`, Alembic `017_khata_migration` (new tables only).
- Khata: OWNER and MANAGER. Migration: OWNER only, always visible. Steps: customers, stock, sales, transactions, check and import. Undo is possible until the data is used or changed.
- Balance = sum of "You gave" minus sum of "You got". Old sales never change the balance, invoices or income reports.
- The database keeps the parsed rows, not the uploaded files. Unknown customers in bills or entries become new customers.
- Product prices: a price edit failed in the old code (`background_tasks` was not defined), and `SellingPrice` could become 0. Both are corrected (`test_proteins.py`).
- Settings page: a late answer no longer removes unsaved changes. After a failed load, Save is not available.
- Tests: all 366 backend tests pass (run in 4 parts, one local database for each part). Playwright 13 and 14 cover Khata and Migration. Many logins in one Playwright run can reach the login limit (429); run the failed spec again alone.
- The real export files were imported in a temporary local database: all totals and all 92 customer balances agree. Expect about 10 bills that need a customer choice.
- Real files and notes are outside the repo (`EZTRACK-import` in the user folder). Never commit them. `.migration_ref/` is local only.
- Live check (2026-12-29): the new server and website are live, and the Khata and Migration routes answer. Not checked: live pages with a real login, and a live import. Some requests to `pages.dev` addresses fail from the user computer; the API has no failures.
- Mobile Khata page: tested on the phone in Expo Go with the local backend. `expo/.maestro/khata.yaml` passes (82 steps). Sonnet reviewed the code, and the findings are fixed (closing a form during a save, late answers, false zero totals, a save with no server answer, commas in the amount).
- `adb` can stop answering after a Maestro run. Use `timeout` on each command. Restart the adb server only if this session started it.
- Next: the user exports new files and imports them in the live Migration tab (owner login).

## 3. Next steps (in order)

**Next goal: finish Release 1b (proof with the real RMG account), then build Release 2 (automatic bills).**

**Start here in the next session:**

Ask the user for the result of these steps. Only the user can do steps 1 to 4:
1. Superadmin > WhatsApp: check and publish the seven templates. All seven were unpublished on 2027-01-02 00:40.
2. Install the new APK (the user did not answer yet if we install it over USB). Check the WhatsApp button on one bill and on one payment reminder: image and text show together.
3. Live web on a computer: open one bill, tap WhatsApp, and press Ctrl+V in the chat. The image must appear.
4. Fast2SMS: make an API key (WhatsApp and Webhooks: full access, Wallet: view). Sign in as RMG, open Settings > WhatsApp, enter the key, and send the templates for verification.

Then we do:
5. After the approval, send each template one time to a permitted number. Answer the open items marked **[T]** in the plan: webhook ID and secret, `amount_debited`, image upload, and template category.
6. Build Release 2 (plan section 9): the Manual / Automatic switch, automatic bill image + text, and the send status in the bill window on web and mobile.
7. Build Release 3: three plan alerts and opt-out. Move Render to the paid plan first.
8. Build Release 4: superadmin connection and subscription alerts.

**Older checks that are still open:** the user checks the Khata colours and the "You Will Get" dashboard card on the live website. Do not make a new bill for a sale that is already in the old Khata: use "You got" in Khata.

Older plan (after WhatsApp, or when the user asks):

1. **User check of the latest APK** (phone): WhatsApp opens with image + message, round icons on the invoice screen, Subscription in the side menu, receipt number starts with `EZT-`.
2. **User setup** (by the user, in the live gym): address, phone and signatory name in Settings > Branch Details (logo and signature are done). Terms for all four bill types in Settings > Terms (the user says that the terms are saved).
3. **Clean test data in production**: done on 2026-12-29 (user approved). All members, bills, payment records and audit log entries were deleted, with no backup. The gym, logins, settings, prices, terms, templates, subscription and staff account stay. The next member gets Client # 1.
4. **Maestro flows** (`expo/.maestro/`): convert the phone checks into scripts: admission bill with photo and discount, PDF download, WhatsApp, invoice icons, coupon flow, Subscription menu. Run them with Haiku.
5. **Phone test of other bill types**: Renewal, Re-admission, Supplement bill PDF, and re-download from the Invoices page (web and phone).
6. **Before real gyms use the app**:
   - Razorpay after the user's PAN/KYC is done. It goes in the checkout step that now returns "Online payment is coming soon".
   - Render paid plan (the free plan sleeps; the first login after idle can pass the 30 s limit).
   - Daily database backups.

## 4. Things to know

- **APK build** (local, no EAS login on this computer):
  `cd expo/android && NODE_ENV=production ./gradlew.bat assembleRelease -PreactNativeArchitectures=arm64-v8a,armeabi-v7a`
  - Do not run `expo prebuild`. The `android/` folder has hand edits that git does not track: release signing (`keystore.properties`, `eztrack-release.keystore`) and the WhatsApp `<queries>` entries in `AndroidManifest.xml`.
  - `adb install -r` works on the test phone (A001T). If a phone blocks it, push the APK to `/sdcard/Download/` and the user installs it.
  - In Git Bash, set `MSYS_NO_PATHCONV=1` before `adb` commands with `/sdcard` paths.
- **Phone tests**: wrap every adb call in `timeout 30`. The phone locks during long runs; ask the user to keep it unlocked. Phone tests on the installed APK use production; the user must log in by hand.
- **Production web checks**: `frontend/tests/prod/billing-pdf.mjs` runs on production with a saved login session (the user logs in once with `frontend/tests/prod/save-login.mjs`). Keep the session file outside the repo.
- **Agent roles** (on 2027-01-01 the user asked for Sonnet in place of agy, for that session only): agy codes (read/edit only, no shell), Haiku tests, Sonnet reviews, Opus plans and does the final check. agy does not test (each shell command needs approval).
- **Untracked local files** (user's own, do not commit): `.claude/settings.local.json`, `VPS_DOCKER_BENCHMARK_REPORT.md`, `backend/scratch/`.
