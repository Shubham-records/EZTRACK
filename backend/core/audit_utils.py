# core/audit_utils.py
"""
Centralized audit logging utility.
Call after every state-changing operation on core entities.
Does NOT commit — caller commits as part of their transaction.

SEC-13: SENSITIVE_FIELDS are redacted to '[REDACTED]' in compute_diff()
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
    "medicalConditions", "Gender"
})


from core.config import settings

def log_audit(
    db, 
    gym_id: str,
    entity_type: str,
    entity_id: str,
    action: str,
    changes: dict,
    user_name: str,
    ip_address: Optional[str] = None,
):
    """
    Push one row to the AuditLog. 
    On Vercel: db.add(entry) immediately.
    On VPS: Push to async queue.
    """
    from models import AuditLog

    # SEC-13: Scrub sensitive fields
    safe_changes = _scrub_sensitive(changes)

    # SEC-NEW-08: fallback to context var if not explicitly provided
    if ip_address is None:
        ip_address = request_ip_var.get()

    entry = AuditLog(
        gymId=gym_id,
        entityType=entity_type,
        entityId=entity_id,
        action=action,
        changes=safe_changes,
        userName=user_name,
        ipAddress=ip_address,   # SEC-NEW-08: populated when request context is available
    )
    
    # Check if running on Vercel
    if settings.is_vercel:
        # PB-VERCEL: Bypass queue — no background worker in serverless
        try:
            db.add(entry)
            # We don't commit here — caller commits. 
            # This is safe as long as the caller is using the same session.
        except Exception as exc:
            logger.error(f"Failed to add audit log on Vercel: {exc}")
    else:
        # WA-02/P2-6: Non-blocking persistent queue insertion for dedicated workers (VPS)
        from models import AuditQueue
        try:
            queue_entry = AuditQueue(
                payload={
                    "gymId": gym_id,
                    "entityType": entity_type,
                    "entityId": entity_id,
                    "action": action,
                    "changes": safe_changes,
                    "userName": user_name,
                    "ipAddress": ip_address,
                }
            )
            # Add to the current active transaction. 
            # If the transaction rolls back, this rollbacks with it safely.
            db.add(queue_entry)
        except Exception as exc:
            logger.error(f"Failed to persistently queue audit log: {exc}")


async def audit_worker():
    """
    WA-02/P2-6: Background worker that processes the persistent audit queue using
    PostgreSQL FOR UPDATE SKIP LOCKED. Runs safely alongside multiple concurrent workers 
    without duplicating inserts or dropping logs on shutdown.
    """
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
                # 1. Fetch up to 500 queue entries FOR UPDATE SKIP LOCKED (BN-5)
                stmt = select(AuditQueue).with_for_update(skip_locked=True).limit(500)
                result = await session.execute(stmt)
                entries = result.scalars().all()
                
                if not entries:
                    # Nothing in queue, sleep slightly to yield CPU
                    await asyncio.sleep(2)
                    continue
                    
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
                        createdAt=entry.createdAt # Preserve origin timestamp
                    ))
                session.add_all(audit_logs)
                
                # 3. Delete processed queue items
                for entry in entries:
                    await session.delete(entry)
                    
                await session.commit()
                
        except asyncio.CancelledError:
            break
        except Exception as exc:
            logger.error(f"Error flushing audit logs via DB DB-Queue: {exc}")
            await asyncio.sleep(5)


def _scrub_sensitive(changes: dict) -> dict:
    """Replace values of sensitive fields with '[REDACTED]'."""
    if not changes:
        return changes
    scrubbed: dict[str, Any] = {}
    for key, value in changes.items():
        if key in SENSITIVE_FIELDS:
            scrubbed[key] = "[REDACTED]"
        elif isinstance(value, dict) and ("from" in value or "to" in value):
            # Diff format: { "from": old, "to": new }
            scrubbed[key] = {"from": "[REDACTED]", "to": "[REDACTED]"}
        else:
            scrubbed[key] = value
    return scrubbed


def compute_diff(old_dict: dict, new_dict: dict, fields: Optional[list] = None) -> dict:
    """
    Compute a diff between two dicts for audit logging.

    Args:
        old_dict: Previous state (e.g. from __dict__ before update).
        new_dict: New state.
        fields:   Optional list of field names to compare. If None, compares all keys.

    Returns:
        Dict of changed fields: { "field": { "from": old_value, "to": new_value } }
        Sensitive fields are automatically redacted.
    """
    diff: dict[str, Any] = {}
    keys = fields if fields else set(list(old_dict.keys()) + list(new_dict.keys()))

    for key in keys:
        if isinstance(key, str) and key.startswith('_'):
            continue
        old_val: Any = old_dict.get(key)
        new_val: Any = new_dict.get(key)
        # Convert non-serializable types to strings for JSON storage
        if hasattr(old_val, 'isoformat'):
            old_val = old_val.isoformat()
        if hasattr(new_val, 'isoformat'):
            new_val = new_val.isoformat()
        if old_val != new_val:
            if key in SENSITIVE_FIELDS:
                diff[key] = {"from": "[REDACTED]", "to": "[REDACTED]"}
            else:
                diff[key] = {"from": old_val, "to": new_val}

    return diff


async def ensure_audit_partitions():
    """
    SW-02: Ensure that PostgreSQL partitions for AuditLog exist for the current
    and next month. This is a lightweight check run on startup that prevents
    INSERT failures when the month rolls over.
    """
    from core.database import async_engine
    from sqlalchemy import text
    from datetime import datetime, timedelta

    # Targets: current month and next month
    now = datetime.now()
    # next month is roughly now + 32 days
    next_month_date = now.replace(day=28) + timedelta(days=7)
    
    targets = [now, next_month_date]
    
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
