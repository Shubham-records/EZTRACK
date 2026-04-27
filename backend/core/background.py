"""
core/background.py — DB-backed background job tracker
======================================================
Jobs are stored in PostgreSQL (BackgroundJob table) so state is visible
across all uvicorn workers. The in-process asyncio.Task still runs on the
worker that created it, but any worker can query job status.

Usage in routers:
    from core.background import create_job, update_job, fail_job, complete_job

    job_id = await create_job(db, gym_id, "bulk_create_members", total=len(items))
    asyncio.create_task(_bg_worker(job_id, ...))
    return {"jobId": job_id, ...}

Frontend polls:
    GET /api/jobs/{job_id}  → { status, progress, total, result, error }
"""

import logging
import uuid
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

logger = logging.getLogger(__name__)


async def create_job(db: AsyncSession, gym_id: str, job_type: str, total: int = 0) -> str:
    """Insert a new pending job into the DB; return the job UUID string."""
    from models.jobs import BackgroundJob
    job = BackgroundJob(
        id=uuid.uuid4(),
        gymId=str(gym_id),
        jobType=job_type,
        status="pending",
        progress=0,
        total=total,
    )
    db.add(job)
    await db.commit()
    job_id = str(job.id)
    logger.info("Job %s created: type=%s total=%d gym=%s", job_id, job_type, total, gym_id)
    return job_id


async def update_job(db: AsyncSession, job_id: str, progress: int, status: str = "running") -> None:
    """Update progress on an active job."""
    from models.jobs import BackgroundJob
    await db.execute(
        update(BackgroundJob)
        .where(BackgroundJob.id == job_id)
        .values(progress=progress, status=status, updatedAt=datetime.now(timezone.utc))
    )
    await db.commit()


async def complete_job(db: AsyncSession, job_id: str, result: dict) -> None:
    """Mark a job as completed with its result."""
    from models.jobs import BackgroundJob
    now = datetime.now(timezone.utc)
    await db.execute(
        update(BackgroundJob)
        .where(BackgroundJob.id == job_id)
        .values(status="completed", result=result, completedAt=now, updatedAt=now)
    )
    await db.commit()
    logger.info("Job %s completed: %s", job_id, result)


async def fail_job(db: AsyncSession, job_id: str, error: str) -> None:
    """Mark a job as failed with an error message."""
    from models.jobs import BackgroundJob
    now = datetime.now(timezone.utc)
    await db.execute(
        update(BackgroundJob)
        .where(BackgroundJob.id == job_id)
        .values(status="failed", error=error, completedAt=now, updatedAt=now)
    )
    await db.commit()
    logger.error("Job %s failed: %s", job_id, error)


async def get_job(db: AsyncSession, job_id: str, gym_id: str):
    """Retrieve a job by ID, scoped to gym_id for tenant isolation. Returns None if not found."""
    from models.jobs import BackgroundJob
    result = await db.execute(
        select(BackgroundJob).where(
            BackgroundJob.id == job_id,
            BackgroundJob.gymId == str(gym_id),
        )
    )
    return result.scalars().first()


def job_to_dict(job) -> dict[str, Any]:
    """Serialize a BackgroundJob row to a JSON-safe dict for API responses."""
    if job.status == "completed":
        pct = 100.0
    elif job.total > 0:
        pct = round(job.progress / job.total * 100, 1)
    else:
        pct = 0.0
    return {
        "jobId": str(job.id),
        "jobType": job.jobType,
        "status": job.status,
        "progress": job.progress,
        "total": job.total,
        "percentComplete": pct,
        "result": job.result,
        "error": job.error,
        "createdAt": job.createdAt.isoformat() if job.createdAt else None,
        "updatedAt": job.updatedAt.isoformat() if job.updatedAt else None,
        "completedAt": job.completedAt.isoformat() if job.completedAt else None,
    }
