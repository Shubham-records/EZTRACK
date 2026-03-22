# Full Deployment Guide: Supabase + Vercel + Cloudflare Pages

This document outlines the exact roadmap and solutions we implemented to permanently deploy the EZTRACK backend and frontend.

## 1. Database Initialization (Supabase)
We encountered "Relation does not exist" and `DatatypeMismatch` schema bugs when trying to execute our latest `alembic` migrations.
- **The Fix**: We wrote a custom `reset_db.py` to completely drop the `public` schema and restart with a clean slate. We then ran a custom `init_db.py` which enabled the strict Postgres `pg_trgm` extension and generated all the foundational tables.
- **Transaction Block Bug**: Alembic crashed during `005_member_status_column.py` due to `CREATE INDEX CONCURRENTLY`. Since Alembic wraps migrations in transactions and Postgres prohibits `CONCURRENTLY` inside transactions, we removed the `CONCURRENTLY` keyword and migrations completed seamlessly exactly to `007`.

## 2. Backend Deployment (Vercel)
Originally, we attempted to deploy the Python backend directly to Cloudflare Workers using the new Python support. This failed entirely.
- **The Block**: Cloudflare's Python worker engine uses `Pyodide` (WebAssembly). WebAssembly blocks all C-extensions, meaning Python libraries like `bcrypt`, `psycopg2`, and `asyncpg` (which SQLAlchemy relies on to contact Supabase) will crash or fail to upload if mixed with 35MB of Windows Virtual Environments.
- **The Solution**: We instantly switched the backend to **Vercel** which supports native Python Serverless Functions exactly like a generic VPS!
- **Setup**: We created a simple `vercel.json` file pointing to `main.py`. The `.env` file from the local backend was permanently copied directly into Vercel's Environment Variables dashboard.

## 3. Frontend Bot Verification Loop (The "Captcha" Screen)
After the backend went live, integrating the Next.js Frontend threw us straight into the Cloudflare Bot "Security Verification" infinite Captcha loop.
- **The Cause**: Next.js automatically hides the backend API keys by routing requests using `next.config.mjs` `rewrites()`. Because Cloudflare's Edge Centers were firing HTTP traffic to Vercel's Edge Centers in the background, Vercel/Cloudflare's firewall instantly flagged it as a malicious Server-to-Server bot attack.
- **The Fix**: We deleted `rewrites()` and created a `FetchInterceptor.jsx` injected straight into the core layout! By forcing the user's *own physical web browser* to securely direct the `fetch()` API calls to the Vercel app natively, we proved human authenticity and completely bypassed the Firewall WAF challenge.

## 4. Cloudflare Pages Deployment (Next.js)
The frontend framework was explicitly meant for Cloudflare Pages, but trying to upload it via `npx @cloudflare/next-on-pages` using a standard Windows Terminal kept crashing (`spawn bash ENOENT`) because the Cloudflare tool requires Linux to assemble it.
- **The Solution (Static HTML Export)**: Since we safely eliminated the need for `rewrites()`, it allowed us to modify `next.config.mjs` to include `output: 'export'`. 
- By changing to a Static Export preset, Cloudflare was able to instantly pull the Github Commit, build the native Next.js site directly on its own Linux cluster using `npm run build`, extract the `out/` folder beautifully, and successfully host `eztrack.pages.dev` to the public internet!
