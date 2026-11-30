# Mobile App Changelog

## P0-1: Forgot Password / OTP Reset Flow
- Added [ForgotPasswordScreen.jsx](src/screens/auth/ForgotPasswordScreen.jsx) implementing the 3-step password recovery flow:
  1. `POST /api/auth/request_otp` with `{ identifier }` (displays generic confirmation message and preserves `otp_token`).
  2. `POST /api/auth/verify_otp` with `{ identifier, otp, otp_token }` (stores `reset_token`).
  3. `POST /api/auth/reset_password` with `{ identifier, password, reset_token }` (enforces 8+ chars, 1 uppercase, 1 digit; displays backend `detail` on error).
- Added a "Forgot password?" navigation link on [LoginScreen.jsx](src/screens/auth/LoginScreen.jsx).
- Registered the `ForgotPassword` screen in the unauthenticated stack in [AppNavigator.jsx](src/navigation/AppNavigator.jsx).

## P0-2: Role-Based Navigation, 403 States & Settings Restrictions
- Updated [AuthContext.js](src/context/AuthContext.js) to resolve `userRole`, `gymId`, `userId` (with JWT fallback), and `isPrimaryOwner`.
- Added reusable [AccessDenied.jsx](src/components/AccessDenied.jsx) displaying `"You do not have access to this"` instead of empty lists or `0`/`₹0` placeholders on HTTP 403.
- Updated [MainTabNavigator.jsx](src/navigation/MainTabNavigator.jsx), [MobileDrawer.jsx](src/components/MobileDrawer.jsx), and [AppNavigator.jsx](src/navigation/AppNavigator.jsx) to hide restricted routes for `STAFF` (`Members`, `Supplements`, `Staff`, `Settings`), matching the web app visibility rules.
- Updated [SettingsScreen.jsx](src/screens/settings/SettingsScreen.jsx) to restrict `Server & API Configuration` (Backend API Base URL controls) to `OWNER` only, and render access denied if `STAFF` opens Settings.
- Added explicit 403 handling across [DashboardScreen.jsx](src/screens/dashboard/DashboardScreen.jsx), [MembersScreen.jsx](src/screens/members/MembersScreen.jsx), [FinanceScreen.jsx](src/screens/finance/FinanceScreen.jsx), [SupplementsScreen.jsx](src/screens/supplements/SupplementsScreen.jsx), [StaffScreen.jsx](src/screens/staff/StaffScreen.jsx), and [BillingScreen.jsx](src/screens/billing/BillingScreen.jsx).

## P0-3: Staff Management CRUD & Rank Gating
- Updated [StaffScreen.jsx](src/screens/staff/StaffScreen.jsx):
  - Restricted Add Staff (`+` button and `POST /api/staff`) strictly to `OWNER`.
  - Added Active / Archived tabs (`GET /api/staff` and `GET /api/staff?archived=true`).
  - Added Edit modal (`PUT /api/staff/{id}`) for full name, phone, email, branch access (`GET /api/branch-details/all`), role change, and optional password reset, plus a dedicated Reset Password modal.
  - Added Archive (`DELETE /api/staff/{id}`), Restore (`POST /api/staff/{id}/restore`), and Permanent Delete for archived staff (`OWNER`-only).
  - Enforced rank-based gating mirroring backend `_assert_staff_authz` (`OWNER > MANAGER > STAFF`; primary owner unrestricted, others only lower rank and cannot assign a role `>=` their own) and surfaced backend 403/409/422 error details.

## P1-1: Billing Parity (Pending Balances & Re-Admission)
- Added [PendingBalancesTab.jsx](src/screens/billing/PendingBalancesTab.jsx) using `GET /api/invoices/pending`, `GET /api/invoices/pending/overdue`, `GET /api/invoices/pending/summary`, `POST /api/invoices/pending`, `POST /api/invoices/pending/{id}/pay`, and `GET /api/invoices/pending/{id}/whatsapp-link`.
- Added [ReAdmissionTab.jsx](src/screens/billing/ReAdmissionTab.jsx) using `GET /api/members/client/{client_number}`, `GET /api/settings/pricing/member-matrix`, `GET /api/settings`, `GET /api/settings/pricing/pt-matrix`, and `POST /api/members/re-admission`.
- Updated [BillingScreen.jsx](src/screens/billing/BillingScreen.jsx) with scrollable tabs (`Admission`, `Re-Admission`, `Renewal`, `Pending` for non-STAFF, `Supplement`) and route tab deep-linking.

## P1-2: Dashboard Action-Required Endpoint Fix
- Removed the 404 call to `/api/dashboard/action-required` in [DashboardScreen.jsx](src/screens/dashboard/DashboardScreen.jsx) and aligned with the web dashboard using `GET /api/dashboard/alerts` and `GET /api/dashboard/stock-alerts` (skipping stock alerts for `STAFF`).

## P1-3: Logout 422 Fix
- Added `logoutRequest` in [api.js](src/services/api.js) and updated `handleUnauthorized` and [AuthContext.js](src/context/AuthContext.js) `logout` to send `POST /api/auth/logout` with `{ refresh_token }` (omitting body if no refresh token is stored), `Authorization: Bearer <token>` only, and `credentials: 'omit'`.

## M2: Reviewer Findings Fixes
- **Route param clearing**: Updated [BillingScreen.jsx](src/screens/billing/BillingScreen.jsx) and [FinanceScreen.jsx](src/screens/finance/FinanceScreen.jsx) to clear `tab` and `action` route params via `navigation.setParams({ tab: undefined, action: undefined })` after consuming them so repeated quick actions re-trigger properly.
- **Finance `add_expense` deep-link gating**: Updated [FinanceScreen.jsx](src/screens/finance/FinanceScreen.jsx) to track `expensesLoaded` and avoid opening the Add Expense modal for `STAFF` or before the first `/api/expenses` load succeeds (and not on 403).
- **Staff assignable role options & cleanup**: Updated [StaffScreen.jsx](src/screens/staff/StaffScreen.jsx) so `ALL_ROLES` only includes `['STAFF', 'MANAGER']` (never `OWNER`), `assignableRoles` strictly filters roles below the caller's rank, `callerIsPrimaryOwner` relies on `isPrimaryOwner` from `AuthContext`, and removed the redundant role `if/else if` branch in `handleUpdateStaff`.
- **Non-blocking logout with timeout**: Updated [api.js](src/services/api.js) (`logoutRequest`, `handleUnauthorized`) and [AuthContext.js](src/context/AuthContext.js) (`logout`) to snapshot tokens, clear local auth storage and state first, and fire the logout request with a 5-second `AbortController` timeout.
- **Base64url JWT fallback & least privilege**: Updated [AuthContext.js](src/context/AuthContext.js) (`decodeJwtPayload`) to convert base64url (`-` -> `+`, `_` -> `/`) and pad before `atob`, and to treat `isPrimaryOwner` as `false` if JWT decoding fails.
- **Forgot password identifier input**: Updated [ForgotPasswordScreen.jsx](src/screens/auth/ForgotPasswordScreen.jsx) identifier input to use `keyboardType="default"` (allowing usernames) with `autoCapitalize="none"`.

## M4: Round 2 QA Fixes & Maestro E2E Flows
- **MemberCreate payload & `PlanPeriod` type fixes**:
  - Updated [MembersScreen.jsx](src/screens/members/MembersScreen.jsx) (`handleCreateMember`) and [BillingScreen.jsx](src/screens/billing/BillingScreen.jsx) (`handleSubmitAdmission`) to send `PlanPeriod` as a string matching `MemberCreate` (`backend/schemas/member.py`), normalize `Age`/`LastPaymentAmount`/`Remark`, and pass `paymentMode` matching `Billtype`.
  - Hardened [ReAdmissionTab.jsx](src/screens/billing/ReAdmissionTab.jsx) (`handleSubmit`) numeric/string coercions (`MembershipReceiptnumber`, `Age`, `height`, `weight`, `RenewalReceiptNumber`, `PlanPeriod`, `ptPlanPeriod`) to guard against `NaN` or mismatched types.
- **204 No Content / Empty Body Handling**:
  - Updated [api.js](src/services/api.js) with a shared `parseResponseBody` helper used by `apiFetch` and `uploadFile` to return `null` without calling `response.json()` on status `204`/`205`, `content-length: 0`, or empty body text (fixing the Metro/LogBox `SyntaxError` on staff archive).
- **UI & Layout Fixes**:
  - Fixed the `"Quaterly"` → `"Quarterly"` typo in [ReAdmissionTab.jsx](src/screens/billing/ReAdmissionTab.jsx) and replaced horizontal chip scrolling with wrapping rows (`flexWrap: 'wrap'`) so `"Daily"` and other chips do not clip or overflow.
  - Updated [Modal.jsx](src/components/Modal.jsx) to use `useSafeAreaInsets`, `KeyboardAvoidingView` (`padding`/`height`), `maxHeight: '88%'`, and `ScrollView` `contentContainerStyle` `paddingBottom`, plus bottom form padding in [PendingBalancesTab.jsx](src/screens/billing/PendingBalancesTab.jsx) and [StaffScreen.jsx](src/screens/staff/StaffScreen.jsx) so submit buttons in `Add Pending Balance` and `Add Staff Member` modals remain reachable.
  - Updated [Input.jsx](src/components/Input.jsx) to render `hint` text below the input container with wrapping line height so long hints (such as `Backend API Base URL` in [SettingsScreen.jsx](src/screens/settings/SettingsScreen.jsx)) wrap cleanly instead of truncating.
  - Updated [DashboardScreen.jsx](src/screens/dashboard/DashboardScreen.jsx) and [FinanceScreen.jsx](src/screens/finance/FinanceScreen.jsx) to suppress `(0)` count badges/chips when the section/tab is in an `AccessDenied` (`403`) state for `STAFF`.
- **Maestro E2E Test Suite (`expo/.maestro/`)**:
  - Added `testID` forwarding to [Input.jsx](src/components/Input.jsx) and [Button.jsx](src/components/Button.jsx), and added `testID` props to key controls across [Header.jsx](src/components/Header.jsx), [MobileDrawer.jsx](src/components/MobileDrawer.jsx), [LoginScreen.jsx](src/screens/auth/LoginScreen.jsx), [ForgotPasswordScreen.jsx](src/screens/auth/ForgotPasswordScreen.jsx), [StaffScreen.jsx](src/screens/staff/StaffScreen.jsx), [MembersScreen.jsx](src/screens/members/MembersScreen.jsx), [BillingScreen.jsx](src/screens/billing/BillingScreen.jsx), and [PendingBalancesTab.jsx](src/screens/billing/PendingBalancesTab.jsx).
  - Created Maestro flows in `expo/.maestro/`: `login_owner.yaml`, `login_staff_access_denied.yaml`, `forgot_password.yaml`, `staff_archive_restore.yaml`, `member_add.yaml`, `pending_payment.yaml`, `logout.yaml`, and [README.md](.maestro/README.md).

## M6: Role-Based UI Hiding (No In-Place AccessDenied Cards) & Maestro Suite
- **Hide restricted UI upfront & skip forbidden API calls**:
  - Updated [DashboardScreen.jsx](src/screens/dashboard/DashboardScreen.jsx) to hide `Overview & Metrics` and `Add Expense` quick action for `STAFF`, hide `Action Required` (expiries/overdue/stock chips and alerts list) for `STAFF` without branch access, and skip fetching `/api/dashboard/stats`, `/api/dashboard/alerts`, and `/api/dashboard/stock-alerts` upfront when the role/branch scope cannot access them. Unexpected 403s silently hide the affected section instead of showing `AccessDenied`.
  - Updated [FinanceScreen.jsx](src/screens/finance/FinanceScreen.jsx) to hide the `Invoices` tab and `Add Expense` controls for `STAFF`, hide the `Expenses` tab for `STAFF` without branch access, skip disallowed API calls upfront, and silently hide any section on unexpected 403 (keeping `AccessDenied` only when the whole screen is inaccessible via deep link).
  - Updated [MainTabNavigator.jsx](src/navigation/MainTabNavigator.jsx) and [MobileDrawer.jsx](src/components/MobileDrawer.jsx) to also hide `Finance` / `Invoices & Expenses` when a `STAFF` account has no branch access (neither Invoices nor Expenses available).
  - Updated [BillingScreen.jsx](src/screens/billing/BillingScreen.jsx), [PendingBalancesTab.jsx](src/screens/billing/PendingBalancesTab.jsx), and [StaffScreen.jsx](src/screens/staff/StaffScreen.jsx) to remove inline `AccessDenied` / rank-hint messages in favor of hiding restricted tabs, sections, and buttons.
