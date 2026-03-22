# EZTRACK Future Migration & Scaling Strategy

This document outlines the roadmap for migrating EZTRACK from its initial **Supabase + Cloudflare** setup to more custom or cost-effective architectures like a **Self-Hosted VPS** or **Cloudflare D1**.

## Phase 1: Current State (Initial Deployment)
The current stack is chosen for its ease of use and zero upfront cost:
- **Backend**: Cloudflare Workers (Python/FastAPI)
- **Frontend**: Cloudflare Pages (Next.js)
- **Database**: Supabase PostgreSQL (Free Tier)
- **Storage**: Supabase Storage S3-Compatible (Free Tier)

---

## Phase 2: Scaling to a Custom VPS (Hostinger, AWS, DigitalOcean)
*If you need more control, specialized extensions (like `pgvector` or custom Postgres configs), or want to save money on Supabase's paid tiers.*

### 1. Database Migration (PostgreSQL)
Since Choice A uses standard PostgreSQL, this is a very straightforward process:
1.  **Requirement**: Standard `postgres` user on the new VPS.
2.  **Export**: Run `pg_dump -U postgres -h [supbase-host] -d postgres > eztrack_export.sql`
3.  **Import**: Run `psql -U postgres -h [vps-host] -d postgres < eztrack_export.sql`
4.  **Update**: Change `DATABASE_URL` in your `.env` to point to the new VPS IP.

### 2. Image Migration (Storage)
Since `core/storage.py` uses the standard S3-compatible protocol:
1.  **Copy**: Download all files from the Supabase "eztrack" bucket and upload them to your new storage (e.g., **MinIO** or **AWS S3**).
2.  **Update**: Change `STORAGE_ENDPOINT_URL`, `ACCESS_KEY`, and `SECRET_KEY` in your `.env`.
3.  **No Code Change**: No logic in your `storage.py` file needs to be rewritten because it follows the universal S3 standard.

---

## Phase 3: Moving to Cloudflare D1 (Serverless-Only)
*Recommended for building a purely serverless, zero-maintenance "Edge" application.*

### 1. Code Impact
Switching to D1 requires moving from PostgreSQL to **SQLite**, which is more involved than Phase 2:
- **`core/database.py`**: Must be modified to use the Cloudflare D1 driver instead of `asyncpg`.
- **`core/audit_utils.py`**: Current logic uses **PostgreSQL Table Partitions** for audit logs. Since SQLite doesn't support declarative partitioning, this must be refactored into a standard table or multiple tables.
- **Raw SQL**: Any raw SQL using Postgres features like `SET app.current_gym_id` must be removed or converted to `PRAGMA` or similar for SQLite.

### 2. Data Conversion
Converting live data from Postgres to SQLite usually requires a conversion script or a tool like `pg2sqlite`.

---

## Portability Summary
As long as the project remains on **Choice A (Postgres)**, the application is highly portable. You can move between almost any cloud provider in under an hour by simply updating your `.env`.
