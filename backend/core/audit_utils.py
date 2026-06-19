# core/audit_utils.py
"""
Centralized audit logging utility.
Call after every state-changing operation on core entities.
Does NOT commit — caller commits as part of their transaction.

SEC-13: SENSITIVE_FIELDS are redacted to '[REDACTED]' in _scrub_sensitive()
        so Aadhaar/phone never appear in AuditLog.changes JSON.

SEC-NEW-08: log_audit() now accepts an optional `ip_address` parameter.
            Callers that have access to the Request object should pass
            request.client.host so the ipAddress column is populated.
            For internal/background calls where no request is available,
            ip_address remains None (acceptable — documented gap).
"""
import logging
import asyncio
from typing import Optional, Any
from sqlalchemy.orm import Session
from sqlalchemy.ext.asyncio import AsyncSession
import contextvars

logger = logging.getLogger(__name__)

# WA-02/P2-6: Database-backed Asynchronous Audit Queue
# Buffers audit entries in a fast PostgreSQL table and flushes them to the 
# partitioned AuditLog periodically, completely removing the INSERT penalty
# and partition-routing overhead from the main business transaction. 
# Replaces the fragile in-memory asyncio.Queue.

# SEC-NEW-08: Context variable to store the originating IP address
request_ip_var = contextvars.ContextVar("request_ip", default=None)

# SEC-13: Fields that must never appear in audit log diffs
SENSITIVE_FIELDS = frozenset({
    "Aadhaar", "AadhaarHash", "password", "Mobile", "Whatsapp",
    "cardNumber", "cvv", "bankAccount", "Email", "Address",
    "EmergencyContactName", "EmergencyContactNumber", "Dob",
    "phone", "email", "address", "DateOfBirth", "bloodGroup",
    "medicalConditions", "Gender",
    # SEC-MEDIUM: Added fields that carry PII or correlation risk
    "clientNumber", "MembershipReceiptnumber", "Remark",
})
# SEC-09: lowercase mirror for case-insensitive matching
_SENSITIVE_LOWER = frozenset(f.lower() for f in SENSITIVE_FIELDS)

# MED-23: Regex for Aadhaar-format sequences in free-text fields.
# Matches 12 consecutive digits or groups of 4 separated by dashes/spaces: 1234-5678-9012
import re as _re
_AADHAAR_RE = _re.compile(r'\b(\d{4}[-\s]?\d{4}[-\s]?\d{4})\b')


def log_audit(
    db,
    gym_id: str,
    entity_type: str,
    entity_id: str,
    action: str,
    changes: dict,
    user_name: str,
    ip_address: Optional[str] = None,
    background_tasks: Optional[Any] = None,
):
    """
    Push one row to AuditQueue. The audit_worker flushes it to AuditLog.
    If background_tasks is provided, offloads the DB insert to avoid blocking the HTTP thread.
    Otherwise, runs inline (e.g. for bulk background jobs).
    """
    # SEC-13: Scrub sensitive fields
    safe_changes = _scrub_sensitive(changes)

    # SEC-NEW-08: fallback to context var if not explicitly provided
    if ip_address is None:
        ip_address = request_ip_var.get()

    from models import AuditQueue
    payload = {
        "gymId": str(gym_id) if gym_id else None,
        "entityType": entity_type,
        "entityId": str(entity_id) if entity_id else None,
        "action": action,
        "changes": safe_changes,
        "userName": user_name,
        "ipAddress": ip_address,
    }

    if background_tasks is not None:
        async def _bg_log_audit():
            from core.database import AsyncSessionLocal
            try:
                async with AsyncSessionLocal() as bg_db:
                    queue_entry = AuditQueue(payload=payload)
                    bg_db.add(queue_entry)
                    await bg_db.commit()
            except Exception as exc:
                logger.error(f"Failed to background queue audit log: {exc}")
        background_tasks.add_task(_bg_log_audit)
    else:
        try:
            queue_entry = AuditQueue(payload=payload)
            db.add(queue_entry)
        except Exception as exc:
            logger.error(f"Failed to queue audit log inline: {exc}")


# HIGH-W-03: counters exposed via /health and audit_worker_stats()
_audit_drained_total: int = 0
_audit_queue_lag_ms: float = 0.0

def audit_worker_stats() -> dict:
    return {"drained_total": _audit_drained_total, "queue_lag_ms": round(_audit_queue_lag_ms, 1)}


async def audit_worker():
    """
    WA-02/P2-6: Background worker that processes the persistent audit queue using
    PostgreSQL FOR UPDATE SKIP LOCKED. Runs safely alongside multiple concurrent workers
    without duplicating inserts or dropping logs on shutdown.
    HIGH-W-03: batch=2000, sleep=0.5s when busy, exposes lag metric.
    """
    global _audit_drained_total, _audit_queue_lag_ms
    import time
    from core.database import async_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.future import select
    from models import AuditQueue

    AsyncSessionLocal = sessionmaker(
        autocommit=False, autoflush=False, bind=async_engine, class_=AsyncSession
    )

    while True:
        try:
            async with AsyncSessionLocal() as session:
                # 1. Fetch up to 2000 queue entries using atomic claim (BN-HIGH-4)
                from sqlalchemy import text
                stmt = text("""
                    UPDATE "AuditQueue"
                    SET "processingAt" = NOW()
                    WHERE id IN (
                        SELECT id FROM "AuditQueue"
                        WHERE "processingAt" IS NULL
                        ORDER BY "createdAt"
                        LIMIT 2000
                        FOR UPDATE SKIP LOCKED
                    )
                    RETURNING id, payload, "createdAt"
                """)
                result = await session.execute(stmt)
                entries = result.all()

                if not entries:
                    _audit_queue_lag_ms = 0.0
                    await asyncio.sleep(2)
                    continue

                # Track lag using the oldest unprocessed entry's timestamp
                from datetime import timezone
                import datetime as _dt
                oldest_ts = min((e.createdAt for e in entries), default=None)
                if oldest_ts:
                    if oldest_ts.tzinfo is None:
                        oldest_ts = oldest_ts.replace(tzinfo=timezone.utc)
                    _audit_queue_lag_ms = (_dt.datetime.now(timezone.utc) - oldest_ts).total_seconds() * 1000

                # 2. Insert into main partitioned AuditLog table
                from models import AuditLog
                audit_logs = []
                for entry in entries:
                    p = entry.payload
                    audit_logs.append(AuditLog(
                        gymId=p.get("gymId"),
                        entityType=p.get("entityType"),
                        entityId=p.get("entityId"),
                        action=p.get("action"),
                        changes=p.get("changes"),
                        userName=p.get("userName"),
                        ipAddress=p.get("ipAddress"),
                        createdAt=entry.createdAt  # Preserve origin timestamp
                    ))
                session.add_all(audit_logs)

                # 3. Batch-delete processed queue items in one statement (BN-W01)
                from sqlalchemy import delete
                ids = [entry.id for entry in entries]
                await session.execute(delete(AuditQueue).where(AuditQueue.id.in_(ids)))

                await session.commit()
                _audit_drained_total += len(entries)

                # Drain more quickly when the queue is non-empty
                await asyncio.sleep(0.5)

        except asyncio.CancelledError:
            break
        except Exception as exc:
            logger.error(f"Error flushing audit logs via DB DB-Queue: {exc}")
            await asyncio.sleep(5)


def _scrub_sensitive(changes: dict) -> dict:
    """Replace values of sensitive fields with '[REDACTED]'.
    WA-2: Also caps the number of keys to 50 to prevent accidental full-snapshot
    serialization (e.g. passing member.__dict__ instead of a diff dict).
    MED-23: Regex-strips 12-digit sequences (with or without dashes) from all
    string values so free-text fields like PaymentEvent.notes cannot leak Aadhaar
    numbers even when the key name is not in SENSITIVE_FIELDS.
    """
    def _scrub_value(value):
        """Recursively apply Aadhaar regex to string values and serialize UUIDs."""
        import uuid
        if isinstance(value, uuid.UUID):
            return str(value)
        if isinstance(value, str):
            return _AADHAAR_RE.sub('[AADHAAR-REDACTED]', value)
        if isinstance(value, dict):
            return {k: _scrub_value(v) for k, v in value.items()}
        if isinstance(value, list):
            return [_scrub_value(item) for item in value]
        return value

    if not changes:
        return changes
    scrubbed: dict[str, Any] = {}
    for key, value in list(changes.items())[:50]:   # WA-2: cap to 50 fields
        safe_key = str(key)
        if (isinstance(safe_key, str) and safe_key.lower() in _SENSITIVE_LOWER) or safe_key in SENSITIVE_FIELDS:
            # Redact at both the scalar and diff-format levels
            if isinstance(value, dict) and ("from" in value or "to" in value):
                scrubbed[safe_key] = {"from": "[REDACTED]", "to": "[REDACTED]"}
            else:
                scrubbed[safe_key] = "[REDACTED]"
        else:
            # MED-23: Apply Aadhaar regex scrub to all non-sensitive string values
            scrubbed[safe_key] = _scrub_value(value)
    return scrubbed



async def ensure_audit_partitions():
    """
    SW-02: Ensure that PostgreSQL partitions for AuditLog exist for the current
    month and the next TWO months. Pre-creating two months ahead prevents INSERT
    failures on a deploy that happens near month-end when next-next partition is
    missing. Idempotent (CREATE TABLE IF NOT EXISTS) — safe to call repeatedly.
    Scheduled nightly via pg_cron (see init_cron.sql) so partitions are always
    ready well in advance of the rollover.
    """
    from core.database import async_engine
    from sqlalchemy import text
    from datetime import datetime, timedelta

    # Targets: current month + next 2 months
    now = datetime.now()
    m1 = now.replace(day=28) + timedelta(days=7)   # ≈ next month
    m2 = m1.replace(day=28) + timedelta(days=7)    # ≈ month after next

    targets = [now, m1, m2]
    
    try:
        async with async_engine.connect() as conn:
            for date in targets:
                # SEC-VULN-09: PostgreSQL DDL does not support parameterized bounds or identifiers.
                # To prevent maintenance hazards or future injection vectors, we rigorously
                # cast all inputs to int before formatting the raw string.
                safe_year = int(date.year)
                safe_month = int(date.month)
                
                start_date = f"{safe_year}-{safe_month:02d}-01"
                
                end_year = safe_year + 1 if safe_month == 12 else safe_year
                end_month = 1 if safe_month == 12 else safe_month + 1
                end_date = f"{end_year}-{end_month:02d}-01"
                
                # Table names in Postgres are case-sensitive if quoted
                partition_name = f"AuditLog_{safe_year}_{safe_month:02d}"
                
                sql = f"""
                    CREATE TABLE IF NOT EXISTS "{partition_name}" 
                    PARTITION OF "AuditLog"
                    FOR VALUES FROM ('{start_date}') TO ('{end_date}');
                """
                await conn.execute(text(sql))
                await conn.commit()
    except Exception as exc:
        # Non-fatal during startup; if the table isn't partitioned yet or 
        # doesn't exist, we don't want to crash the whole API.
        logger.warning("SW-02: Could not ensure AuditLog partitions: %s", exc)
