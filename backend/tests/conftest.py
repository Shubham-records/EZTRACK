"""Pytest configuration and shared fixtures for EZTRACK backend tests."""

import os
from dataclasses import dataclass
from typing import AsyncGenerator
from uuid import uuid4

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.orm import sessionmaker

# ---------------------------------------------------------------------------
# Environment bootstrap (must happen BEFORE importing core.config / main)
# ---------------------------------------------------------------------------
_TEST_DB_URL = os.environ.get("TEST_DATABASE_URL", "").strip()


def _normalize_sync_pg_url(url: str) -> str:
    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://") :]
    if url.startswith("postgresql+asyncpg://"):
        url = "postgresql://" + url[len("postgresql+asyncpg://") :]
    return url


def _to_async_pg_url(url: str) -> str:
    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://") :]
    if url.startswith("postgresql://"):
        return url.replace("postgresql://", "postgresql+asyncpg://", 1)
    return url


if _TEST_DB_URL:
    os.environ["DATABASE_URL"] = _normalize_sync_pg_url(_TEST_DB_URL)
else:
    # Allow pytest --collect-only to import main.app even when .env is absent.
    os.environ.setdefault(
        "DATABASE_URL", "postgresql://test:test@localhost:5432/eztrack_test_unused"
    )

os.environ.setdefault("JWT_SECRET_KEY", "test-jwt-secret-key-at-least-32-chars")
os.environ.setdefault("ENCRYPTION_KEY", "0123456789abcdef" * 4)
os.environ.setdefault("SECURE_COOKIES", "false")

import core.database as core_database  # noqa: E402
import core.security as core_security  # noqa: E402
from core.database import Base, get_async_db  # noqa: E402
from core.csrf import generate_csrf_token  # noqa: E402
from core.security import create_access_token, get_password_hash  # noqa: E402
from main import app  # noqa: E402
from models import (  # noqa: E402
    Branch,
    Gym,
    GymSettings,
    GymSubscription,
    LoginIdentity,
    PlanTier,
    PlatformSetting,
    SuperAdmin,
    User,
    UserBranchAccess,
)

# Tests only: bcrypt uses its lowest cost. A hash at the default cost takes about 0.3 s.
# Production code does not change. A stored hash keeps its own cost, so verify still works.
core_security.pwd_context.update(bcrypt__rounds=4)


@dataclass
class GymContext:
    """Plain-value bundle for a seeded test gym, its owner, and staff accounts."""

    id: str
    gymname: str
    slug: str
    branch_id: str

    owner_username: str
    owner_email: str
    owner_password: str
    owner_token: str
    owner_headers: dict[str, str]

    staff_id: str
    staff_username: str
    staff_email: str
    staff_password: str
    staff_token: str
    staff_headers: dict[str, str]

    manager_id: str
    manager_username: str
    manager_email: str
    manager_password: str
    manager_token: str
    manager_headers: dict[str, str]

    inactive_staff_id: str
    inactive_staff_username: str
    inactive_staff_email: str
    inactive_staff_password: str


def make_csrf_headers(token: str) -> dict[str, str]:
    """Build headers + cookies passing CSRF both before and after the Phase 1 Bearer fix."""
    csrf = generate_csrf_token(token)
    return {
        "Authorization": f"Bearer {token}",
        "Cookie": f"access_token={token}; csrf_token={csrf}",
        "X-CSRF-Token": csrf,
    }


async def set_rls_gym(session: AsyncSession, gym_id: str) -> None:
    """Set RLS session variable when row-level security is active on the test DB."""
    await session.execute(
        text("SELECT set_config('app.current_gym_id', :gid, true)"),
        {"gid": str(gym_id)},
    )


def _clear_app_caches() -> None:
    """Clear in-process LRU caches and rate-limit buckets between tests."""
    import core.cache as cache_mod
    import core.dependencies as deps_mod
    import core.gym_access as gym_access_mod
    import core.platform_settings as ps_mod
    import core.rate_limit as rl_mod
    import core.subscription as sub_mod

    for mod, attr in (
        (deps_mod, "_gym_cache"),
        (deps_mod, "_user_role_cache"),
        (deps_mod, "_branch_access_cache"),
        (deps_mod, "_member_branch_cache"),
        (cache_mod, "_settings_cache"),
        (cache_mod, "_expense_cache"),
        (gym_access_mod, "_gym_access_cache"),
        (ps_mod, "_platform_settings_cache"),
        (sub_mod, "_plan_limit_count_cache"),
    ):
        obj = getattr(mod, attr, None)
        if obj is not None and hasattr(obj, "clear"):
            obj.clear()

    # Router-level caches (if present)
    try:
        from routers import members as members_router
        from routers import staff as staff_router

        for obj in (
            getattr(staff_router, "_staff_list_cache", None),
            getattr(members_router, "_member_list_cache", None),
            getattr(members_router, "_member_count_cache", None),
        ):
            if obj is not None and hasattr(obj, "clear"):
                obj.clear()
    except Exception:
        pass

    attempts = getattr(rl_mod, "_login_attempts", None)
    if attempts is not None:
        attempts.clear()

    limiter = getattr(rl_mod, "limiter", None)
    if limiter is not None:
        storage = getattr(limiter, "_storage", None)
        if storage is not None and hasattr(storage, "reset"):
            storage.reset()


@pytest.fixture(scope="session", autouse=True)
def require_test_database_url():
    """Skip the entire test suite cleanly if TEST_DATABASE_URL is not configured."""
    if not _TEST_DB_URL:
        pytest.skip("TEST_DATABASE_URL is not set; skipping DB-backed test suite.")


@pytest.fixture(scope="session")
async def test_engine(require_test_database_url):
    """Create schema on TEST_DATABASE_URL once per session.

    The pool keeps connections open in one test only. The test teardown closes them,
    because each test has its own event loop. A new Postgres connection is slow.
    """
    engine = create_async_engine(
        _to_async_pg_url(_TEST_DB_URL),
        pool_size=10,
        max_overflow=30,
        connect_args={
            "statement_cache_size": 0,
            "prepared_statement_cache_size": 0,
        },
    )
    async with engine.begin() as conn:
        await conn.execute(text("CREATE EXTENSION IF NOT EXISTS pg_trgm"))
        await conn.run_sync(Base.metadata.create_all)
    # The next user runs on a different event loop.
    await engine.dispose()

    yield engine
    await engine.dispose()


async def _empty_tables(engine) -> None:
    """Delete all rows and restart the used sequences.

    TRUNCATE of all tables makes new files for each table and index, which is slow.
    Only a few tables have rows after a test, so delete the rows from those tables.
    """
    # Children first, so that no foreign key blocks a delete.
    names = [f'"{t.name}"' for t in reversed(Base.metadata.sorted_tables)]
    if not names:
        return
    has_rows = " UNION ALL ".join(
        f"SELECT '{n}' WHERE EXISTS (SELECT 1 FROM {n})" for n in names
    )
    async with engine.begin() as conn:
        used = set((await conn.execute(text(has_rows))).scalars())
        for name in names:
            if name in used:
                await conn.execute(text(f"DELETE FROM {name}"))
        await conn.execute(
            text(
                "SELECT setval(format('%I.%I', schemaname, sequencename)::regclass,"
                " start_value, false) FROM pg_sequences WHERE last_value IS NOT NULL"
            )
        )


@pytest.fixture(autouse=True)
async def _isolate_test_state(test_engine, monkeypatch):
    """Ensure clean DB tables, caches, rate limiter, and DB overrides per test."""
    _clear_app_caches()

    # Disable slowapi rate limiting during tests so multi-request suites never hit 429
    import core.rate_limit as rl_mod

    if getattr(rl_mod, "limiter", None) is not None:
        monkeypatch.setattr(rl_mod.limiter, "enabled", False)

    session_factory = sessionmaker(
        autocommit=False,
        autoflush=False,
        bind=test_engine,
        class_=AsyncSession,
        expire_on_commit=False,
    )
    monkeypatch.setattr(core_database, "async_engine", test_engine)
    monkeypatch.setattr(core_database, "AsyncSessionLocal", session_factory)

    async def _override_get_async_db() -> AsyncGenerator[AsyncSession, None]:
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_async_db] = _override_get_async_db

    # Empty all application tables before each test for clean isolation
    await _empty_tables(test_engine)

    yield

    app.dependency_overrides.pop(get_async_db, None)
    _clear_app_caches()
    await test_engine.dispose()


@pytest.fixture
async def db_session(test_engine) -> AsyncGenerator[AsyncSession, None]:
    """Direct AsyncSession bound to TEST_DATABASE_URL for test setup/assertions."""
    session_factory = sessionmaker(
        autocommit=False,
        autoflush=False,
        bind=test_engine,
        class_=AsyncSession,
        expire_on_commit=False,
    )
    async with session_factory() as session:
        yield session


@pytest.fixture
async def client() -> AsyncGenerator[AsyncClient, None]:
    """HTTPX AsyncClient wired over main.app via ASGITransport."""
    async with AsyncClient(
        transport=ASGITransport(app=app),
        base_url="http://testserver",
    ) as ac:
        yield ac


async def _seed_gym(db: AsyncSession, label: str) -> GymContext:
    """Create a gym, default branch, settings, subscription, owner, and staff users."""
    tag = label.lower()
    gym_id = uuid4()
    branch_id = uuid4()

    owner_username = f"owner_{tag}"
    owner_email = f"owner_{tag}@example.com"
    owner_password = f"OwnerPass1_{tag}"
    slug = f"gym-{tag}-{str(gym_id)[:8]}"

    gym = Gym(
        id=gym_id,
        gymname=f"Gym {label.upper()}",
        email=owner_email,
        username=owner_username,
        password=get_password_hash(owner_password),
        slug=slug,
        isDeleted=False,
    )
    db.add(gym)
    await db.flush()

    await set_rls_gym(db, str(gym_id))

    branch = Branch(
        id=branch_id,
        gymId=gym_id,
        name=f"Main Branch {label.upper()}",
        displayName=f"Main Branch {label.upper()}",
        isActive=True,
        isDefault=True,
        isDeleted=False,
        email=owner_email,
    )
    db.add(branch)

    db.add(GymSettings(gymId=gym_id))
    db.add(
        GymSubscription(
            gymId=gym_id,
            plan="pro",
            status="active",
            maxBranches=5,
            maxMembers=200,
            maxStaff=20,
        )
    )

    # Active STAFF user
    staff_id = uuid4()
    staff_username = f"staff_{tag}"
    staff_email = f"staff_{tag}@example.com"
    staff_password = f"StaffPass1_{tag}"
    staff_user = User(
        id=staff_id,
        gymId=gym_id,
        username=staff_username,
        password=get_password_hash(staff_password),
        role="STAFF",
        email=staff_email,
        fullName=f"Staff {label.upper()}",
        isActive=True,
    )
    db.add(staff_user)

    # Active MANAGER user
    manager_id = uuid4()
    manager_username = f"manager_{tag}"
    manager_email = f"manager_{tag}@example.com"
    manager_password = f"ManagerPass1_{tag}"
    manager_user = User(
        id=manager_id,
        gymId=gym_id,
        username=manager_username,
        password=get_password_hash(manager_password),
        role="MANAGER",
        email=manager_email,
        fullName=f"Manager {label.upper()}",
        isActive=True,
    )
    db.add(manager_user)

    # Inactive STAFF user
    inactive_id = uuid4()
    inactive_username = f"inactive_{tag}"
    inactive_email = f"inactive_{tag}@example.com"
    inactive_password = f"InactivePass1_{tag}"
    inactive_user = User(
        id=inactive_id,
        gymId=gym_id,
        username=inactive_username,
        password=get_password_hash(inactive_password),
        role="STAFF",
        email=inactive_email,
        fullName=f"Inactive {label.upper()}",
        isActive=False,
    )
    db.add(inactive_user)
    await db.flush()

    db.add(UserBranchAccess(userId=staff_id, branchId=branch_id, gymId=gym_id))
    db.add(UserBranchAccess(userId=manager_id, branchId=branch_id, gymId=gym_id))

    db.add_all(
        [
            LoginIdentity(identifier=owner_username, kind="username", gymId=gym_id, userId=None),
            LoginIdentity(identifier=owner_email, kind="email", gymId=gym_id, userId=None),
            LoginIdentity(identifier=staff_username, kind="username", gymId=gym_id, userId=staff_id),
            LoginIdentity(identifier=staff_email, kind="email", gymId=gym_id, userId=staff_id),
            LoginIdentity(identifier=manager_username, kind="username", gymId=gym_id, userId=manager_id),
            LoginIdentity(identifier=manager_email, kind="email", gymId=gym_id, userId=manager_id),
            LoginIdentity(identifier=inactive_username, kind="username", gymId=gym_id, userId=inactive_id),
            LoginIdentity(identifier=inactive_email, kind="email", gymId=gym_id, userId=inactive_id),
        ]
    )
    await db.commit()

    owner_token = create_access_token(
        {"sub": str(gym_id), "gymId": str(gym_id), "role": "OWNER"}
    )
    staff_token = create_access_token(
        {
            "sub": str(gym_id),
            "gymId": str(gym_id),
            "userId": str(staff_id),
            "role": "STAFF",
        }
    )
    manager_token = create_access_token(
        {
            "sub": str(gym_id),
            "gymId": str(gym_id),
            "userId": str(manager_id),
            "role": "MANAGER",
        }
    )

    return GymContext(
        id=str(gym_id),
        gymname=gym.gymname,
        slug=slug,
        branch_id=str(branch_id),
        owner_username=owner_username,
        owner_email=owner_email,
        owner_password=owner_password,
        owner_token=owner_token,
        owner_headers={"Authorization": f"Bearer {owner_token}"},
        staff_id=str(staff_id),
        staff_username=staff_username,
        staff_email=staff_email,
        staff_password=staff_password,
        staff_token=staff_token,
        staff_headers={"Authorization": f"Bearer {staff_token}"},
        manager_id=str(manager_id),
        manager_username=manager_username,
        manager_email=manager_email,
        manager_password=manager_password,
        manager_token=manager_token,
        manager_headers={"Authorization": f"Bearer {manager_token}"},
        inactive_staff_id=str(inactive_id),
        inactive_staff_username=inactive_username,
        inactive_staff_email=inactive_email,
        inactive_staff_password=inactive_password,
    )


@pytest.fixture
async def gym_a(db_session: AsyncSession) -> GymContext:
    """Seed Gym A with owner, active staff, manager, and inactive staff."""
    return await _seed_gym(db_session, "a")


@pytest.fixture
async def gym_b(db_session: AsyncSession) -> GymContext:
    """Seed Gym B with owner, active staff, manager, and inactive staff."""
    return await _seed_gym(db_session, "b")
