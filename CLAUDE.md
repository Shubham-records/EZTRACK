## Git workflow & deployment (read before any commit/push)

- **Branches — only these exist:**
  - `main` — production. Pushing to `main` auto-deploys: frontend (Next.js) to **Cloudflare Pages**, backend (FastAPI, `backend/Dockerfile`) to **Render**.
  - `webapp` — web app + backend work. Branch from `main`.
  - `mobile` — Expo app (`expo/`) work.
  - Do not create other branches.
- **Flow:** commit on `webapp` or `mobile` → push it → merge into `main` → push `main` (this deploys). Keep `mobile` current by merging `main` into it.
- **Commit/PR messages:** do NOT add `Co-Authored-By` lines or any "generated with/by Claude / Antigravity / AI" attribution.
- **Database migrations run automatically on Render deploy:** the Docker CMD runs `python scripts/migrate.py` (Alembic `upgrade head`) before uvicorn. If it fails the container exits and Render keeps the previous deploy. It refuses to run on a DB without an `alembic_version` table. New migrations go in `backend/alembic/versions/` and must chain from the current head (`alembic heads` → single head).
- Before deploying a migration that adds a unique constraint, run `python backend/scripts/report_login_duplicates.py` against production (read-only).

## Testing

- Backend tests: `cd backend && TEST_DATABASE_URL=postgresql://ez:ez@localhost:5432/eztrack_test venv/Scripts/python.exe -m pytest tests -q` (local Postgres; the suite truncates tables — never point it at a real DB). Negative/adversarial suite: `tests/test_negative_auth.py`.
- Web UI checks: `agent-browser` CLI against a local stack (backend on :8000 with a throwaway DB, `NEXT_PUBLIC_API_URL=http://localhost:8000 npx next dev`).
- Mobile checks: phone over `adb`, `adb reverse tcp:8000 tcp:8000` and `tcp:8081`, run Expo with `EXPO_PUBLIC_API_URL=http://localhost:8000` (expo/.env points at production — never test against it).
- Mobile QA artefacts (screenshots, access matrix, web-vs-mobile feature parity) live in `docs/ui-screenshots/mobile/` (gitignored).

## Auth model (current)

- Single `POST /api/auth/login {identifier, password}`; identifier = username or email. Role/gym come from the DB, never from the client. No gym slugs.
- Every username and email is globally unique across owners and staff via the `LoginIdentity` table (`backend/core/identity.py`).
- Authorization: gym owner = token without `userId`; users are ranked OWNER > MANAGER > STAFF and may only modify lower ranks (`routers/staff.py`). Tenant isolation is enforced in queries (`gymId` filter), not DB RLS.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. When the answer is under a Markdown heading, `graphify section "<heading>"` prints that section's text, so the .md need not be opened. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.
