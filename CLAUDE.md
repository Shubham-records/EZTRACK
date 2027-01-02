> **Start of a new session:** read `SESSION_HANDOFF.md` (what is done, what is next, build and test notes). Update it at the end of each session.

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

## Agent roles

- **Normal case:**
  - **agy (Antigravity, Gemini "hydrogen high")**: implementation only. Run headless: `agy -p "<brief>" --model gemini-4-hydrogen-high --mode accept-edits`, with the brief inline (it cannot read files outside the repo). Its allow list (`~/.gemini/antigravity-cli/settings.json`) is ignored for shell commands in headless mode (only `command(*)` works, which is too broad), so agy runs with read/edit permission only and every brief must say: "Do not run any shell commands; use only file read/search/edit tools." Launch from PowerShell: `& "$env:LOCALAPPDATA\agy\bin\agy.exe" --mode accept-edits --model gemini-4-hydrogen-high --settings '{"permissions":{"allow":["read_file(*)"]}}' -p '<brief>'` (avoid apostrophes in the brief — they break PowerShell quoting). Sonnet's review then runs the checks agy cannot (syntax parse, pytest, graphify update). agy is preferred for coding to save Claude credits; Sonnet codes only when agy fails or its quota is low.
  - **Haiku**: all testing (phone over adb, agent-browser, running Maestro / Playwright / pytest and reporting).
  - **Sonnet**: code review.
- **When agy has 20% or less of its weekly quota left** (or is exhausted):
  - **Haiku**: all testing.
  - **Sonnet**: code review and implementation / fixes.
- **Opus** (main session): planning, orchestration, and the final check before commit/merge.

### Agent use (learned 2027-01-02)

- Start a new agent for each separate task. Give it a title that says what it does. Use SendMessage only to correct or continue the same task.
- Write a short, complete brief: goal, limits, setup details, checks, and the form of the report. Say that setup work is part of the task. An agent stopped early because a test plan was missing.
- Do not only wait for a report. If an agent works for more than 15 minutes, look at its log and its last step. Find out why it is slow.
- Check the free CPU and memory, then run tests and coding at the same time when they fit. Give each run its own ports, database and code copy. Hold a task only for a file conflict, a dependency or no free power.
- Ask the user for approval only for a push to `main`, a production data change, a live message, or a step that deletes data.
- Start agents without a question to the user. Give each brief a time limit, and check the agent every few minutes (files, database, log).
- Expo Go has no native image module. An online automatic WhatsApp bill, and the image of a phone share, need the APK.
- When you learn something that helps the next session, add it to this file or to `SESSION_HANDOFF.md` in the same session.

## Testing

- **Full backend suite, fast:** `backend/scripts/run_tests_fast.sh` (Git Bash). It uses a temporary Postgres on port 9432 and four parallel parts (about 3 minutes). Do not run it two times at once. Results: `%LOCALAPPDATA%\Temp\eztrack_fast_tests\summary.txt`.
- If tests are slow, find what uses the CPU first. An open Antigravity window used 2.5 of 4 cores. Minimize or close it, and keep the laptop on the charger.
- Playwright: two workers must not share one test gym. The login limit is 10 in 60 seconds, so wait 60 seconds before a rerun.
- To run the browser specs faster, use two stacks at the same time. Each stack needs its own database, backend port, static copy of `out/` and temp folder (`TEMP`, `TMP`), because the test state file is in the temp folder.
- `next start` does not work (`output: 'export'`). Use `next dev`, or a static file server for `out/`.
- Backend tests: `cd backend && TEST_DATABASE_URL=postgresql://ez:ez@localhost:5432/eztrack_test venv/Scripts/python.exe -m pytest tests -q` (local Postgres; the suite truncates tables — never point it at a real DB). Negative/adversarial suite: `tests/test_negative_auth.py`.
### UI testing policy: AI explores new features, scripts guard fixes

| Situation | Web | Mobile |
|---|---|---|
| **New feature** (first-time check, exploratory) | AI agent drives `agent-browser` | AI agent drives the phone over `adb` |
| **Fix / regression / re-check of existing flows** | **Playwright Test** scripts (no AI per run) | **Maestro** flows (no AI per run) |

- After a new feature passes its exploratory check, the agent **converts what it did into a Playwright test / Maestro flow** in the same change, so later fixes are re-checked by scripts, not by AI.
- When fixing a bug: run the existing scripts; add or update a script that reproduces the bug. Use an AI agent only to write/repair scripts or to investigate a failure.
- Prefer text over images: `agent-browser snapshot` / `uiautomator dump` before screenshots; add `testID` (RN) / `aria-label` or `data-testid` (web) to elements tests touch.
- Planned locations: `frontend/tests/e2e/` (Playwright), `expo/.maestro/` (Maestro). CI runs backend `pytest` + Playwright on pushes to `webapp`/`main`.

### Running locally
- Local stack: backend on :9000 (ports 8000/8001/8081/3000 belong to another project — EZTRACK uses only 9xxx) with a throwaway DB (e.g. `eztrack_e2e`), `DATABASE_URL`/`JWT_SECRET_KEY`/`ENCRYPTION_KEY` set as env vars, email keys blank.
- Web: set `ALLOWED_ORIGINS=http://localhost:9030` on the backend, then `NEXT_PUBLIC_API_URL=http://localhost:9000 npx next dev -p 9030` (Turbopack; `frontend/.babelrc` breaks `--webpack` mode).
- Mobile: phone over `adb`, `adb reverse tcp:9000 tcp:9000` and `adb reverse tcp:9081 tcp:9081`, run Expo with `EXPO_PUBLIC_API_URL=http://localhost:9000 npx expo start --port 9081`; remove only these two reverses afterwards (never `--remove-all`) (expo/.env points at production — never test against it).
- Dev servers started for tests leave orphan Node processes; free ports 9030/9081 when done; never stop anything on 3000/8000/8001/8081.
- Mobile QA artefacts (screenshots, access matrix, web-vs-mobile feature parity) live in `docs/ui-screenshots/mobile/` (gitignored).

## Auth model (current)

- Single `POST /api/auth/login {identifier, password}`; identifier = username or email. Role/gym come from the DB, never from the client. No gym slugs.
- The superadmin uses the same login page and route. The web sends `client: "web"`; without it a superadmin gets 403. The superadmin token has `scope: superadmin` and no `gymId`. Gym routes refuse it, and superadmin routes refuse gym tokens.
- Every username and email is globally unique across owners, staff and superadmins via the `LoginIdentity` table (`backend/core/identity.py`).
- Authorization: gym owner = token without `userId`; users are ranked OWNER > MANAGER > STAFF and may only modify lower ranks (`routers/staff.py`). Tenant isolation is enforced in queries (`gymId` filter), not DB RLS.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. When the answer is under a Markdown heading, `graphify section "<heading>"` prints that section's text, so the .md need not be opened. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.

## Writing rule: ASD-STE100 (Simplified Technical English)

All agents write in ASD-STE100. This applies to replies, briefs to other agents, commit messages, PR text, code comments, docs and UI help text.

- Use short sentences: 20 words or fewer for procedures, 25 words or fewer for descriptions.
- Write one instruction in each sentence. Use the imperative ("Run the tests.").
- Use the active voice. Use simple verb tenses (present, simple past, future).
- Use one word for one meaning. Use the same term for the same thing each time.
- Put a warning or caution before the step it applies to.
- Do not use idioms, slang, or "-ing" forms as nouns or adjectives when a simple form is possible.
- Keep paragraphs short: 6 sentences or fewer.
- Technical names (code, file paths, commands, product names) stay as they are.
