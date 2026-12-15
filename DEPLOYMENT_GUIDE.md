# EZTRACK Deployment Guide

Full reference for database setup, backend (Vercel), frontend (Cloudflare Pages), production config, and maintenance.

---

## 1. Database Setup (Supabase)

### Fresh reset (after DB drop or first deploy)

```bash
cd backend
python scripts/reset_db.py --yes
venv\Scripts\alembic upgrade head
```

`reset_db.py` drops and recreates the `public` schema (AUTOCOMMIT mode, so DDL is safe). `alembic upgrade head` applies all 10 migrations in order:

```
000_create_tables          ← pg_trgm extension + all base tables
001_unique_constraints     ← gym/user unique indexes
002_member_status_indexes  ← partial indexes for Active/Expired status
003_partition_auditlog     ← AuditLog partitioned by month (2026-03 → 2027-12)
004_rls_policies           ← Row Level Security on all data tables
005_member_status_column   ← status_computed column + trigger
006_optimized_dashboard_indexes
007_composite_hot_indexes
008_branch_soft_delete     ← isDeleted/deletedAt/deletedBy on Branch
009_trgm_brin_indexes      ← GIN indexes for member name/mobile search
```

### Apply migrations on an existing DB

```bash
cd backend
venv\Scripts\alembic upgrade head
```

### Known gotchas fixed in migrations

- `CREATE INDEX CONCURRENTLY` is banned inside Alembic migrations — Postgres rejects it inside a transaction block. All migrations use plain `CREATE INDEX`.
- UUID vs VARCHAR: AuditLog FK columns were corrected to `UUID` to match `Gym.id`.
- `PaymentEvent` has no `gymId` — its RLS policy joins through `invoiceId → Invoice.gymId`.
- `PricingConfig` no longer exists — replaced by `MemberPricing`, `PTPricing`, `ProteinPricing`.

---

## 2. Backend Deployment (Vercel)

### Why not Cloudflare Workers

Cloudflare's Python worker engine uses Pyodide (WebAssembly), which blocks all C-extensions. Libraries like `bcrypt`, `psycopg2`, and `asyncpg` crash or fail to upload. Do not attempt it.

### Vercel setup

1. Push `backend/` to GitHub.
2. Create a new Vercel project pointing to the repo root.
3. Vercel picks up `vercel.json` which routes everything to `main.py`.
4. Copy all keys from `backend/.env` into Vercel's **Environment Variables** dashboard.

### Environment variables (required)

| Variable | Notes |
|----------|-------|
| `DATABASE_URL` | Supabase pooler URL (`postgresql://...`) — backend auto-converts to `asyncpg://` |
| `JWT_SECRET_KEY` | Strong 256-bit random string |
| `ENCRYPTION_KEY` | Exactly 64 hex characters (32 bytes) — used for Aadhaar Fernet encryption |
| `ALGORITHM` | `HS256` |
| `ALLOWED_ORIGINS` | Comma-separated — never use `*` in production |
| `STORAGE_BACKEND` | `supabase` \| `r2` \| `s3` |
| `STORAGE_ENDPOINT_URL` | From Supabase Dashboard → Storage → S3 Connection |
| `STORAGE_ACCESS_KEY` | S3-compatible access key |
| `STORAGE_SECRET_KEY` | S3-compatible secret |
| `STORAGE_BUCKET` | `eztrack` |
| `STORAGE_REGION` | `ap-northeast-1` (Supabase) |
| `SMTP_USERNAME` | For OTP emails |
| `SMTP_PASSWORD` | App password (not account password) |

### Self-hosted (non-Vercel)

```bash
uvicorn main:app --host 0.0.0.0 --port 8000 --workers 4 --limit-concurrency 200 --timeout-keep-alive 5
```

Never use `--reload` in production. Use 1 worker per vCPU. With 4 workers and a pool of 10+20 connections each, run **PgBouncer in transaction mode** in front of Postgres to cap upstream connections.

---

## 3. Frontend Deployment (Cloudflare Pages)

### Why not Next.js rewrites()

Next.js `rewrites()` in `next.config.mjs` routes API calls from Cloudflare's edge to Vercel's edge — server-to-server traffic that Cloudflare/Vercel WAF flags as a bot attack, causing an infinite captcha loop.

**The fix:** `rewrites()` was deleted and a `FetchInterceptor.jsx` was injected into the core layout. This forces the user's own browser to call the Vercel API directly, proving human authenticity and bypassing the WAF challenge.

### Why static export (not `npx @cloudflare/next-on-pages`)

`@cloudflare/next-on-pages` requires Linux to assemble. Running it on Windows Terminal crashes with `spawn bash ENOENT`.

**The fix:** `next.config.mjs` uses `output: 'export'`. Cloudflare Pages pulls the GitHub commit, builds on its own Linux cluster (`npm run build`), serves the `out/` folder — no manual assembly needed.

### Cloudflare Pages setup

1. Connect the GitHub repo to Cloudflare Pages.
2. Build command: `npm run build`
3. Output directory: `out`
4. Set any required frontend env vars in the Cloudflare Pages dashboard.

---

## 4. Background Jobs (Cron)

### AuditLog partition maintenance

Migration 003 pre-creates monthly partitions through December 2027. Before that runs out, add a new migration with partitions for 2028+. Alternatively, set up a pg_cron job on Supabase to create partitions automatically 30 days in advance.

### Soft delete archiver (WA-03)

Soft-deleted rows older than 90 days are moved to `SoftDeleteArchives` to prevent index bloat on hot tables. Run weekly:

```bash
# Linux cron (Sunday 3 AM)
0 3 * * 0 cd /path/to/eztrack/backend && /path/to/venv/bin/python scripts/archive_soft_deletes.py
```

### Member status refresh

`status_computed` on `Member` is trigger-maintained on INSERT/UPDATE. For rows that cross the Active→Expired boundary at midnight without a write, run nightly:

```sql
SELECT refresh_member_status_computed();
```

Schedule via Supabase's pg_cron extension or an external cron.

---

## 5. Gym Slug & Subdomain Routing (Future Plan)

### Current State (Phase 1 — Slug-based staff login)

Each gym has a **slug** — a short, URL-safe identifier auto-generated from their gym name:

| Gym Name | Slug |
|---|---|
| Revolution Multi Gym | `revolution-multi-gym` |
| Iron Temple | `iron-temple` |

Staff log in at the main domain by entering their gym's slug + credentials. The slug replaces the internal UUID in all staff-facing flows.

**Slug rules:**
- Lowercase alphanumeric + hyphens only
- 3–50 characters
- Unique across all gyms
- Auto-generated from gym name at signup; owner can rename it from Settings

---

### Future State (Phase 2 — Subdomain Routing)

> [!IMPORTANT]
> **Requires a custom domain.** The `pages.dev` free subdomain does NOT support wildcard subdomains — Cloudflare controls that namespace. You need `eztrack.com` (or any custom domain like `eztrack.pages.dev`, `eztrack.app`) before this phase can be implemented.

#### Architecture

```
rmg.eztrack.com/login
    │
    ├─ DNS: *.eztrack.com → Cloudflare Pages (wildcard A/CNAME record)
    ├─ Cloudflare Pages: add *.eztrack.com wildcard domain in project settings
    ├─ Next.js middleware.js: reads host → extracts "rmg" → injects x-gym-slug header
    ├─ Login page: detects subdomain context → fetches gym info → shows staff login
    └─ Staff enters just [username] + [password] — no slug field needed
```

#### DNS Setup (one-time, in your DNS provider)

```
Type    Name    Value
CNAME   *       <your-cloudflare-pages-domain>.pages.dev
```

#### Next.js Middleware (`frontend/middleware.js`)

```js
import { NextResponse } from 'next/server';

const BASE_DOMAIN = process.env.NEXT_PUBLIC_BASE_DOMAIN; // e.g., "eztrack.com"

export function middleware(request) {
  const host = request.headers.get('host') ?? '';
  const subdomain = host.replace(`.${BASE_DOMAIN}`, '').split(':')[0];

  // Only process actual gym subdomains (not www, app, etc.)
  const isGymSubdomain = host.endsWith(`.${BASE_DOMAIN}`) && subdomain !== 'www';

  if (!isGymSubdomain) return NextResponse.next();

  const response = NextResponse.next();
  response.headers.set('x-gym-slug', subdomain);
  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
```

#### New Environment Variables Required (Phase 2)

| Variable | Example | Notes |
|---|---|---|
| `NEXT_PUBLIC_BASE_DOMAIN` | `eztrack.com` | Used in middleware + login page subdomain detection |

#### Backend Changes (Phase 2, already handled in Phase 1)
- `GET /api/auth/gym-by-slug/{slug}` — already exists after Phase 1
- `POST /api/auth/staff-login` with `gym_slug` — already exists after Phase 1
- No additional backend work needed

#### Staff Login Page Behaviour (Phase 2)

| URL | Behaviour |
|---|---|
| `eztrack.com/login` | Owner login only |
| `rmg.eztrack.com/login` | Auto-detects slug from subdomain; fetches gym name; shows "Login to Revolution Multi Gym"; staff enter only username + password |

#### Switching from `eztrack.pages.dev` to `eztrack.com`

Only **one env var** changes:
```
# Before (no subdomains possible)
NEXT_PUBLIC_BASE_DOMAIN=eztrack.pages.dev

# After (subdomains work)
NEXT_PUBLIC_BASE_DOMAIN=eztrack.com
```

All slug logic, API endpoints, and routing code stay identical.

---

## 6. Staff Login Flow Reference

### Current (Phase 1)
```
Staff → eztrack.pages.dev/login
     → clicks "Staff Member"
     → enters: [gym-slug] + [username] + [password]
     → page calls GET /api/auth/gym-by-slug/{slug} → shows gym name
     → POST /api/auth/staff-login { gym_slug, username, password }
```

### Future (Phase 2)
```
Staff → rmg.eztrack.com/login
     → page auto-detects slug from subdomain
     → calls GET /api/auth/gym-by-slug/rmg → shows "Login to Revolution Multi Gym"
     → enters: [username] + [password] only
     → POST /api/auth/staff-login { gym_slug: "rmg", username, password }
```
