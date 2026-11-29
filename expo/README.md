# EZTRACK Mobile (Expo) - iOS & Android

A mobile application for **EZTRACK Gym Management System**, built with React Native and Expo SDK 52.

---

## 📱 Features

- **Cross-Platform**: Runs natively on both **iOS** and **Android** (and compatible with web).
- **Authentication**:
  - Owner login (`username` + `password`).
  - Staff login with Gym Slug auto-verification (`gym_slug` + `username` + `password`).
  - Silent token refresh using refresh tokens stored in secure async storage.
- **Executive Dashboard**:
  - Real-time KPI Stat Cards: Active Members, Today's Collection, Month's Collection, Expiring Members, Pending Balance, Net Profit, Low Stock.
  - Action Required alerts (expiring memberships, overdue balances, low inventory).
  - Quick action shortcuts (Admission, POS, Expenses).
  - Pull-to-refresh telemetry updates.
- **Mobile Navigation & Drawer**:
  - Bottom Tab Navigator for main navigation (Dashboard, Members, Billing, Finance, Settings).
  - Slide-out **MobileDrawer** sidebar (accessible via top-left hamburger menu) providing quick access to all gym modules matching the desktop EZTRACK sidebar experience.
- **Members Management**:
  - Search by member name, phone number, or receipt number.
  - Filter pills: All, Active, Expired, Due Soon.
  - Member cards with status badges and quick action buttons (Direct Phone Call, WhatsApp greeting).
  - Member detail inspection & Add Member modal form with interactive field validation.
- **Billing & POS**:
  - **New Admission**: Collect fees, select plan duration, assign payment mode (Cash, UPI, Card).
  - **Renewal**: Member search, current expiry preview, duration extension, invoice generation.
  - **Supplement POS**: Fast product lookup, stock validation, customer checkout.
- **Supplements / Inventory**:
  - Product cards displaying brand, flavour, weight, stock count, and profit margins.
  - Low-stock and out-of-stock badges.
  - Add Supplement modal form.
- **Finance (Invoices & Expenses)**:
  - Invoice search & status filtering (Paid, Partial, Unpaid).
  - One-tap balance collection on unpaid/partial invoices.
  - Expense tracking by category (Rent, Maintenance, Utilities, Salary, Equipment) with add expense form.
- **BMI & Diet Calculator**:
  - Imperial and Metric unit toggle.
  - Interactive BMI calculation with color-coded classification (Underweight, Normal, Overweight, Obese).
  - Daily calorie targets calculated via Mifflin-St Jeor equation (Fat Loss, Maintenance, Muscle Gain).
- **Settings & Network Switcher**:
  - Dynamic API Base URL configuration: switch between Android emulator (`http://10.0.2.2:8000`), iOS simulator (`http://localhost:8000`), local WiFi LAN (`http://192.168.x.x:8000`), or production cloud backend directly from the app.
  - "Test Ping" tool to verify connection to the FastAPI server.
  - Dark / Light mode toggle.
  - Profile and Gym details.

---

## 🛠️ Project Structure

```
expo/
├── App.js                     # Root app entry point (Providers & Navigators)
├── app.json                   # Expo application configuration (iOS & Android)
├── package.json               # Dependencies and scripts
├── babel.config.js            # Babel preset for Expo
├── assets/                    # App icons, splash screens, logos
└── src/
    ├── services/
    │   └── api.js             # Robust API client with auto-refresh & AsyncStorage
    ├── context/
    │   ├── AuthContext.js     # User session, gym info, login & logout
    │   ├── ThemeContext.js    # Dark/light mode theme provider
    │   └── ToastContext.js    # Native floating toast notification banner
    ├── theme/
    │   └── colors.js          # EZTRACK design tokens (#20b2aa brand color)
    ├── components/
    │   ├── Header.jsx         # Universal mobile top bar with drawer button
    │   ├── MobileDrawer.jsx   # Slide-out sidebar navigation matching desktop
    │   ├── StatCard.jsx       # Metric cards with icons and trend arrows
    │   ├── Input.jsx          # Accessible text input with delayed error display
    │   ├── Button.jsx         # Custom buttons (primary, outline, danger)
    │   ├── Badge.jsx          # Semantic status badges
    │   └── Modal.jsx          # Responsive bottom/center modal sheets
    ├── navigation/
    │   ├── AppNavigator.jsx       # Root stack (Auth vs Authenticated tabs)
    │   └── MainTabNavigator.jsx   # Bottom tab bar (Dashboard, Members, Billing, etc.)
    └── screens/
        ├── auth/
        │   └── LoginScreen.jsx          # Owner and Staff login
        ├── dashboard/
        │   └── DashboardScreen.jsx      # Telemetry & KPI stats
        ├── members/
        │   └── MembersScreen.jsx        # Member list, search, WhatsApp & call
        ├── billing/
        │   └── BillingScreen.jsx        # Admission, renewal & supplement sales
        ├── supplements/
        │   └── SupplementsScreen.jsx    # Inventory cards & product manager
        ├── finance/
        │   └── FinanceScreen.jsx        # Invoices and Expense manager
        ├── bmi/
        │   └── BmiCalculatorScreen.jsx  # BMI and diet nutrition targets
        ├── staff/
        │   └── StaffScreen.jsx          # Staff directory and role badges
        └── settings/
            └── SettingsScreen.jsx       # API URL switcher, theme, logout
```

---

## 🚀 Getting Started

### 1. Install Dependencies
```bash
cd expo
npm install
```

### 2. Start the Expo Development Server
```bash
npx expo start
```

### 3. Run on Device / Simulator
- **Android Emulator**: Press `a` in the terminal (ensure Android Studio emulator is running).
- **iOS Simulator**: Press `i` in the terminal (macOS only with Xcode installed).
- **Physical Device**:
  1. Install **Expo Go** from Google Play Store or Apple App Store.
  2. Scan the QR code displayed in the terminal.
  3. Ensure your phone and development machine are connected to the same Wi-Fi network.
  4. In the app's **Settings** screen, update the Backend URL to your machine's local IP (e.g. `http://192.168.1.50:8000`).

---

## 🌐 Connecting to the Backend

By default:
- **Android Emulator**: Connects to `http://10.0.2.2:8000` (points to `localhost:8000` on your host PC).
- **iOS Simulator**: Connects to `http://localhost:8000`.
- **Physical Device**: Set your PC's IP address (e.g. `http://192.168.X.X:8000`) in the app's **Settings** tab.
