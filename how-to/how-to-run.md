# How to Run EZTRACK

## Prerequisites

- Python 3.12+ with venv (already set up at `backend/venv`)
- Node.js 18+ with npm
- Supabase project with credentials in `backend/.env`

---

## First-time DB setup

Only needed after a DB drop/recreate or fresh clone:

```bash
cd backend
python scripts/reset_db.py --yes
venv\Scripts\alembic upgrade head
```

See [how-to-migrate.md](how-to-migrate.md) for details.

---

## Backend

```bash
cd backend
venv\Scripts\activate
python main.py
```

Runs at: **http://localhost:8001**

Required `.env` keys (in `backend/.env`):

```
DATABASE_URL=postgresql://...
JWT_SECRET_KEY=...
ENCRYPTION_KEY=...   # must be exactly 64 hex chars
```

---

## Frontend

```bash
cd frontend
npm install       # first time only
npm run dev
```

Runs at: **http://localhost:3000**

---

## Running Both Together

**Terminal 1 — Backend:**
```bash
cd backend
venv\Scripts\activate
python main.py
```

**Terminal 2 — Frontend:**
```bash
cd frontend
npm run dev
```
