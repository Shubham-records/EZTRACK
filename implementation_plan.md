# Analytics & Dashboard Data Fetching Improvements

Fix data fetching patterns, default filters, and empty-state UX across Analytics and Dashboard.

## User Review Required

> [!IMPORTANT]
> **Backend page_size cap**: Currently backend endpoints cap `page_size` at 500. For analytics we need all records. Two options:
> - **Option A (recommended)**: Raise cap to 5000 for invoices/expenses/proteins. For members, keep at 500 since analytics doesn't need raw member rows for most computations.
> - **Option B**: Add a separate `page_size=0` meaning "return all" — but this risks large memory spikes if a gym has tens of thousands of records.
>
> I recommend **Option A** with cap=5000, since gyms at this stage won't have more than a few thousand invoices. If you grow past that, we'd build dedicated aggregation endpoints.

> [!WARNING]
> **Dashboard still fetches raw invoices/expenses for the Sankey chart (Income vs Expense)**. This is fine for now since it filters by date range (current month by default), but long-term a backend aggregation endpoint would be better. This plan keeps that as-is but fixes error handling.

---

## Proposed Changes

### Backend — Page Size Cap

#### [MODIFY] [invoices.py](file:///d:/EZTRACK/backend/routers/invoices.py)
- Raise `page_size` max from `500` to `5000` (line 95)

#### [MODIFY] [expenses.py](file:///d:/EZTRACK/backend/routers/expenses.py)
- Raise `page_size` max from `500` to `5000` (line 45)

#### [MODIFY] [proteins.py](file:///d:/EZTRACK/backend/routers/proteins.py)
- Raise `page_size` max from `500` to `5000` (at the similar cap line)

#### [MODIFY] [members.py](file:///d:/EZTRACK/backend/routers/members.py)
- Already fixed `UnboundLocalError` (pending push by user)
- Keep members cap at `500` (analytics uses member status/demographics, not all raw rows)

---

### Frontend — Analytics.jsx

#### [MODIFY] [Analytics.jsx](file:///d:/EZTRACK/frontend/src/webapp/Analytics.jsx)

**1. Change default filter from `'all'` to `'thisMonth'`** (line 42)
```diff
-   dateRange: 'all', // 'thisMonth', 'thisQuarter', 'thisYear', 'all'
+   dateRange: 'thisMonth', // 'thisMonth', 'thisQuarter', 'thisYear', 'all'
```

**2. Fix data fetching — use `page_size=5000` via headers**
- Change `'X-Page-Size': '1000'` to `'X-Page-Size': '5000'` in all 4 fetch calls
- Remove `/api/invoices/pending` call (returns 404 — endpoint doesn't exist). Pending data is derived from invoices that have `balance > 0`.

**3. Fix empty-state error handling** (line 485-486)
- The `catch` block shows "Failed to load analytics" even when the real issue is 0 data
- Add proper response status checks: if response is 200 but data is empty array, show "No data yet" instead of an error
- Move error toast to only fire on actual network/server errors (non-200 responses)

**4. Apply date range filter to ALL computed data**
- Currently only the protein leaderboard respects the `filters.dateRange`
- Add a `useEffect` that re-processes `rawData` whenever `filters` change, applying date/status/plan filters to member counts, revenue, expenses, etc.

---

### Frontend — dashboard.jsx

#### [MODIFY] [dashboard.jsx](file:///d:/EZTRACK/frontend/src/webapp/dashboard.jsx)

**1. Fix fetch page size**
- Change `'X-Page-Size': '1000'` to `'X-Page-Size': '5000'` for invoices and expenses

**2. Fix empty-state handling**
- When invoices/expenses return 200 with empty `data` array, don't treat as error
- The Sankey chart already handles empty state ("No income/expense flow to display") — just ensure the data extraction doesn't fail silently

---

## Verification Plan

### Manual Verification
1. **Default filter test**: Open Analytics page → verify "This Month" is selected in the filter dropdown by default (not "All Time")
2. **Empty gym test**: Log in with a fresh gym that has zero members/invoices → verify the page shows proper empty states ("No data yet" style) instead of error toasts
3. **Dashboard test**: Open Dashboard → verify Income vs Expense Sankey loads. Change dates → verify chart updates
4. **Data correctness**: If gym has data, verify stat cards on Analytics show numbers matching current month only (not all-time totals)
