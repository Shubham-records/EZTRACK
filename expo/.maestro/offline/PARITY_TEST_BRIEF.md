# Parity phone test brief (Haiku): batches 1–5a

Repo root: c:\Users\KushagneeMohanta\Desktop\xyz\EZTRACK. Read CLAUDE.md "Running locally" and "Testing".
- Do NOT edit expo/src, backend/ or frontend/. Do NOT commit.
- You may add or edit files under expo/.maestro/ only.
- Report only what you actually observed (UI dump text, DB rows, backend log lines). Never guess.

## Setup (EZTRACK uses only 9xxx ports)
- Ports 3000, 8000, 8001 and 8081 belong to another project. Never touch them.
- Backend: port 9000, DB eztrack_e2e. The env is in scratchpad e2e_env.ps1 if present. Owner owner_e2e, password E2e-Owner-Pass1 (scratchpad seed_owner.py).
- Expo: from expo/, run `npx expo start --port 9081 --clear` with EXPO_PUBLIC_API_URL=http://localhost:9000.
- Phone: device 00258665D009228. Run `adb reverse tcp:9000 tcp:9000` and `adb reverse tcp:9081 tcp:9081`. Open exp://127.0.0.1:9081 in Expo Go.
- Offline means `adb reverse --remove tcp:9000`. Online means adding it back.
- Prefer `uiautomator dump` text to screenshots. Use testIDs (resource-id).
- Web reference: read the web page code in frontend/src/webapp/ to know the expected fields. You do not need to run the web app.
- If the phone gets a call or adb hangs: stop and report. Do not kill adb.
- If the app shows a red error screen at any point, record the exact error text and the screen, and continue with other screens where possible.

## Checks (PASS/FAIL with evidence each)
1. **Startup.** The app opens and the owner logs in with no red screen.
2. **New Admission (Billing).**
   - Plan type and period options come from the pricing matrix (compare with DB / GET /api/settings/pricing/member-matrix).
   - Admission fee defaults from settings.
   - Extra days auto-fill the extra amount.
   - The total and the pending balance calculate correctly.
   - Payment mode has CASH, UPI, CARD and BANK.
   - Gender, Age, Whatsapp, Address, Aadhaar, height, weight, the joining date (date picker opens) and the auto next-due and expiry dates are present.
   - Terms appear, the agree switch is present, and the duplicate check works (use an existing mobile number).
   - Submit online, then check the member and invoice in the DB: Billtype='Admission', paymentMode as chosen, paidAmount, and status PARTIAL if partially paid.
3. **Renewal and Re-Admission.**
   - Plan type, period, dates, extra days, PT, receipt number, paid amount and pending balance, and terms are present.
   - Submit one of each online and check the DB.
4. **Supplement POS.**
   - Product search works. Add 2 different products to the cart, use + and -, and apply a discount.
   - Set payment status PARTIAL with a paid amount, a payment mode, Whatsapp and remarks.
   - Submit, then check the DB: one invoice with both items, and stock reduced for each product.
5. **Members.**
   - The list shows photo or initials, the next due date and Whatsapp.
   - Filters work, including Archived.
   - Open a member: every detail field shows.
   - Edit a member (change Address) and confirm in the DB.
   - Add a photo from the gallery (push a test image first with `adb push` to /sdcard/Pictures and run a media scan if needed). Confirm the member's imageUrl is set in the DB.
   - Delete a member, then confirm it is soft-deleted in the DB and shows under Archived.
6. **Members offline.**
   - Offline: edit a member and add a photo to an existing member, and both get queued.
   - Online: both sync exactly once (DB).
7. **Invoices (Finance).**
   - The list has pagination and filters.
   - Invoice detail shows the breakdown and the payment history.
   - "Print/Share PDF" opens the share sheet (a PDF is produced).
   - The WhatsApp button opens WhatsApp or the chooser with the message. Do not actually send anything: press Back.
   - Delete one test invoice and confirm in the DB.
8. **Expenses.**
   - Categories come from the server. The reference field and the summary cards are present.
   - Add an expense with a receipt photo, then check the DB for the expense and its receipt URL.
   - Delete an expense.
   - Offline: add an expense with a receipt. Online: it syncs once, with the receipt.
9. **Supplements.**
   - Add a product with every field (LandingPrice, ExpiryDate, Year and Month, Remark, photo). TotalPrice and ProfitAmount are auto-calculated.
   - Product detail shows every field. Edit it, then delete it, and check the DB.
   - Filters work.
   - Dashboard stock alerts show the low-stock threshold and the expiry info.
10. **Settings (owner).**
    - Open each of the 10 sections.
    - Change the member pricing for one plan and period and save. Open New Admission and check the price uses the new value.
    - Add a Term for Admission and check it shows on the Admission form.
    - Edit a WhatsApp template and check the preview updates.
    - Offline: open Settings and check the offline banner shows and saving is blocked.
11. **Staff and Audit Logs.**
    - Staff KPI cards are present.
    - Add a staff user with a photo, then check the DB.
    - Audit Logs open for the owner, with working filters, and a row expands to show the diff.
12. **Maestro regression.** Run login_owner.yaml, offline/form_validation_and_back.yaml and offline/phase2_online_billing.yaml. Update the flows' selectors only if the new UI changed them (for example renamed testIDs), and note each change.

## Cleanup
- Stop only your processes (backend on 9000, Expo on 9081, maestro/java).
- `adb reverse --remove tcp:9000` and `--remove tcp:9081`.
- Make sure wifi and data are on.

## Final answer
- A table of check → PASS/FAIL with one line of evidence each.
- A list of app bugs: screen, steps, the exact error or wrong value, and the file if known.
- The Maestro status and the files changed.
- Cleanup confirmation.
