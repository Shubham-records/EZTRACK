# EZTRACK Mobile Maestro E2E Flows

These Maestro flows test the EZTRACK Expo app against a **local** backend on a physical Android phone connected over `adb` (never against production).

## Prerequisites

1. **Start the local backend** on port `9000` with a throwaway test database (see `CLAUDE.md`):
   - Ensure test accounts exist (`OWNER`, `STAFF` with no branch access for `login_staff_access_denied.yaml`, etc.).
2. **Connect phone via `adb` and forward ports**:
   ```powershell
   adb devices
   adb reverse tcp:9000 tcp:9000
   adb reverse tcp:9081 tcp:9081
   ```
3. **Start Expo pointing to the local backend**:
   ```powershell
   cd expo
   $env:EXPO_PUBLIC_API_URL="http://localhost:9000"
   npx expo start
   ```
   *(Do not edit `expo/.env`, which points at production.)*
4. **Install Maestro CLI** (`maestro --version`). Note that `appId` is set to `com.eztrack.mobile` (development build). If running inside Expo Go (`host.exp.exponent`), open the app in Expo Go first or adjust `appId` / remove `clearState: true` when testing in Expo Go.

## Running All Flows

Pass the required environment variables with `-e`:

```powershell
maestro test expo/.maestro/ `
  -e OWNER_IDENTIFIER=owner_e2e `
  -e OWNER_PASSWORD=OwnerPassword1 `
  -e STAFF_IDENTIFIER=mobile_staff_e2e `
  -e STAFF_PASSWORD=MobileStaff1_pass `
  -e TARGET_STAFF_USERNAME=mobile_staff_e2e `
  -e FORGOT_IDENTIFIER=mobile_staff_e2e `
  -e OTP=123456 `
  -e NEW_PASSWORD=MobileStaff2_pass `
  -e MEMBER_NAME="Maestro Test Member" `
  -e MEMBER_MOBILE=9876543210 `
  -e PENDING_NAME="Maestro Pending User" `
  -e PENDING_AMOUNT=1000
```

## Running Individual Flows

- **Owner login**:
  ```powershell
  maestro test expo/.maestro/login_owner.yaml -e OWNER_IDENTIFIER=owner_e2e -e OWNER_PASSWORD=OwnerPassword1
  ```
- **STAFF RBAC & access denied**:
  ```powershell
  maestro test expo/.maestro/login_staff_access_denied.yaml -e STAFF_IDENTIFIER=mobile_staff_e2e -e STAFF_PASSWORD=MobileStaff1_pass
  ```
- **Forgot password (OTP from `DEV_LOG_OTP` in local backend log)**:
  ```powershell
  maestro test expo/.maestro/forgot_password.yaml -e FORGOT_IDENTIFIER=mobile_staff_e2e -e OTP=<6-digit-otp> -e NEW_PASSWORD=MobileStaff2_pass
  ```
- **Staff archive & restore**:
  ```powershell
  maestro test expo/.maestro/staff_archive_restore.yaml -e OWNER_IDENTIFIER=owner_e2e -e OWNER_PASSWORD=OwnerPassword1 -e TARGET_STAFF_USERNAME=mobile_staff_e2e
  ```
- **Add member**:
  ```powershell
  maestro test expo/.maestro/member_add.yaml -e OWNER_IDENTIFIER=owner_e2e -e OWNER_PASSWORD=OwnerPassword1 -e MEMBER_NAME="Maestro Member" -e MEMBER_MOBILE=9876543210
  ```
- **Add pending balance & record payment**:
  ```powershell
  maestro test expo/.maestro/pending_payment.yaml -e OWNER_IDENTIFIER=owner_e2e -e OWNER_PASSWORD=OwnerPassword1 -e PENDING_NAME="Maestro Pending" -e PENDING_AMOUNT=1000
  ```
- **Logout**:
  ```powershell
  maestro test expo/.maestro/logout.yaml -e OWNER_IDENTIFIER=owner_e2e -e OWNER_PASSWORD=OwnerPassword1
  ```
- **My Account password change** (use a test account only): `maestro test expo/.maestro/my_account.yaml -e OWNER_IDENTIFIER=owner_e2e -e OWNER_PASSWORD=OwnerPassword1 -e WRONG_PASSWORD=WrongPassword1 -e NEW_PASSWORD=OwnerPassword2`
