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
    job_id: str = None,
    job_label: str = "bulk",
    batch_size: int = 100,
    inline: bool = False,
    db: Any = None,
) -> tuple[int, int]:
    """Run a bulk import.

    If inline=True, runs synchronously on the provided `db` session (no job tracking).
    Returns (created_count, failed_count).
    """
    from core.database import AsyncSessionLocal
    from core.background import update_job, complete_job, fail_job
    from sqlalchemy import text

    created_count = 0
    failed_count = 0

    if inline:
        if not db:
            raise ValueError("db session required when inline=True")
        for i in range(0, len(items), batch_size):
            batch = items[i : i + batch_size]
            try:
                async with db.begin_nested():
                    await batch_fn(db, batch)
                created_count += len(batch)
            except Exception as exc:
                logger.error("Inline %s batch %d failed: %s", job_label, i // batch_size, type(exc).__name__)
                failed_count += len(batch)
        return created_count, failed_count

    try:
        async with AsyncSessionLocal() as bg_db:
            await bg_db.execute(
                text("SELECT set_config('app.current_gym_id', :gym_id, true)"),
                {"gym_id": str(gym_id)},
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
                if job_id:
                    await update_job(bg_db, job_id, created_count + failed_count)
            await bg_db.commit()

        if job_id:
            async with AsyncSessionLocal() as fin_db:
                await complete_job(fin_db, job_id, {"count": created_count, "failed": failed_count})
                
        return created_count, failed_count

    except Exception as exc:
        logger.exception("BG %s job %s crashed", job_label, job_id)
        if job_id:
            async with AsyncSessionLocal() as err_db:
                await fail_job(err_db, job_id, str(exc))
        return created_count, failed_count
