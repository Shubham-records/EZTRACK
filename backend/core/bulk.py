"""
core/bulk.py — Background bulk-import engine
=============================================
MED-D-01: Extracted from three routers (members, invoices, proteins) that all
used the same AsyncSessionLocal + begin_nested + update_job/complete_job/fail_job
scaffolding. Each caller provides a batch_fn callback with domain-specific logic.
"""

import logging
from typing import Callable, Any

logger = logging.getLogger(__name__)


async def bulk_runner(
    items: list,
    batch_fn: Callable,
    *,
    gym_id: str,
    job_id: str,
    job_label: str,
    batch_size: int = 100,
) -> None:
    """Run a bulk import in the background.

    Iterates items in batches of batch_size. For each batch, opens a savepoint
    (begin_nested), calls batch_fn(bg_db, batch), and updates job progress.
    Handles complete_job / fail_job lifecycle automatically.

    batch_fn(bg_db, batch) — async callable; does all db.add() + db.flush()
    for one batch inside the already-opened savepoint. Must raise on failure so
    the savepoint is rolled back and the batch is counted as failed.
    """
    from core.database import AsyncSessionLocal
    from core.background import update_job, complete_job, fail_job
    from sqlalchemy import text

    created_count = 0
    failed_count = 0
    try:
        async with AsyncSessionLocal() as bg_db:
            await bg_db.execute(
                text("SET app.current_gym_id = :gym_id"), {"gym_id": str(gym_id)}
            )
            for i in range(0, len(items), batch_size):
                batch = items[i : i + batch_size]
                try:
                    async with bg_db.begin_nested():
                        await batch_fn(bg_db, batch)
                    created_count += len(batch)
                except Exception as exc:
                    logger.error(
                        "BG %s batch %d failed: %s", job_label, i // batch_size, type(exc).__name__
                    )
                    failed_count += len(batch)
                await update_job(bg_db, job_id, created_count + failed_count)
            await bg_db.commit()

        async with AsyncSessionLocal() as fin_db:
            await complete_job(fin_db, job_id, {"count": created_count, "failed": failed_count})

    except Exception as exc:
        logger.exception("BG %s job %s crashed", job_label, job_id)
        async with AsyncSessionLocal() as err_db:
            await fail_job(err_db, job_id, str(exc))
