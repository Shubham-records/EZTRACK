-- ==============================================================================
-- EZTRACK pg_cron Setup Script
-- ==============================================================================
-- Run this AFTER enabling the pg_cron extension in Supabase:
--   Dashboard → Database → Extensions → pg_cron → Enable
--
-- Then run this file in the Supabase SQL editor (or via psql as superuser).
-- ==============================================================================

-- BN-10 / WA-1: Nightly member status sweep at 01:00 UTC
-- Catches members whose NextDuedate crossed midnight without any writes
SELECT cron.schedule(
    'refresh-member-status',
    '0 1 * * *',
    $$ SELECT refresh_member_status_computed(); $$
);

-- SW-4: Nightly RefreshToken cleanup
-- Removes expired tokens so the table doesn't grow unboundedly.
-- The application already does 5%-probabilistic cleanup on login,
-- but this guarantees daily cleanup regardless of traffic.
SELECT cron.schedule(
    'cleanup-refresh-tokens',
    '30 1 * * *',
    $$ DELETE FROM "RefreshToken" WHERE "expiresAt" < NOW(); $$
);

-- BackgroundJob cleanup: remove old completed/failed jobs older than 7 days
SELECT cron.schedule(
    'cleanup-background-jobs',
    '0 2 * * *',
    $$ DELETE FROM "BackgroundJob"
       WHERE status IN ('completed', 'failed')
         AND "updatedAt" < NOW() - INTERVAL '7 days'; $$
);

-- SW-02 / WA-audit: Nightly AuditLog partition pre-creation at 02:30 UTC
-- Pre-creates partitions for the current month and the next two months so
-- INSERT never fails due to a missing partition during a month rollover.
-- The application also calls ensure_audit_partitions() at startup, but
-- this cron guarantees the partitions are ready without requiring a deploy.
SELECT cron.schedule(
    'ensure-audit-partitions',
    '30 2 * * *',
    $$
    DO $$
    DECLARE
        t DATE;
        partition_name TEXT;
        start_dt TEXT;
        end_dt TEXT;
    BEGIN
        FOREACH t IN ARRAY ARRAY[
            DATE_TRUNC('month', NOW())::DATE,
            DATE_TRUNC('month', NOW() + INTERVAL '1 month')::DATE,
            DATE_TRUNC('month', NOW() + INTERVAL '2 months')::DATE
        ] LOOP
            partition_name := 'AuditLog_' || TO_CHAR(t, 'YYYY_MM');
            start_dt       := TO_CHAR(t, 'YYYY-MM-DD');
            end_dt         := TO_CHAR(t + INTERVAL '1 month', 'YYYY-MM-DD');
            EXECUTE format(
                'CREATE TABLE IF NOT EXISTS %I PARTITION OF "AuditLog" FOR VALUES FROM (%L) TO (%L)',
                partition_name, start_dt, end_dt
            );
        END LOOP;
    END;
    $$ LANGUAGE plpgsql;
    $$
);

-- WA-ARCHIVE: Nightly soft-delete archive at 03:00 UTC
-- Moves rows soft-deleted > 90 days ago from hot tables into SoftDeleteArchives,
-- then hard-deletes them. This prevents tombstone bloat in GIN trigram indexes
-- (ix_member_name_trgm, ix_member_mobile_trgm) and other partial indexes.
-- Each CTE is a single atomic archive-then-delete per table.
SELECT cron.schedule(
    'archive-soft-deletes',
    '0 3 * * *',
    $cron$
    DO $fn$
    DECLARE
        cutoff TIMESTAMP WITH TIME ZONE := NOW() - INTERVAL '90 days';
    BEGIN
        -- Archive soft-deleted Members
        WITH archived AS (
            INSERT INTO "SoftDeleteArchives" ("gymId", "originalTable", "originalId", "payload", "deletedAt")
            SELECT "gymId", 'Member', id::text, row_to_json(m)::text, "deletedAt"
            FROM "Member" m
            WHERE "isDeleted" = true AND "deletedAt" < cutoff
            RETURNING "originalId"
        )
        DELETE FROM "Member" WHERE id::text IN (SELECT "originalId" FROM archived);

        -- Archive soft-deleted Invoices
        WITH archived AS (
            INSERT INTO "SoftDeleteArchives" ("gymId", "originalTable", "originalId", "payload", "deletedAt")
            SELECT "gymId", 'Invoice', id::text, row_to_json(i)::text, "deletedAt"
            FROM "Invoice" i
            WHERE "isDeleted" = true AND "deletedAt" < cutoff
            RETURNING "originalId"
        )
        DELETE FROM "Invoice" WHERE id::text IN (SELECT "originalId" FROM archived);

        -- Archive soft-deleted Expenses
        WITH archived AS (
            INSERT INTO "SoftDeleteArchives" ("gymId", "originalTable", "originalId", "payload", "deletedAt")
            SELECT "gymId", 'Expense', id::text, row_to_json(e)::text, "deletedAt"
            FROM "Expense" e
            WHERE "isDeleted" = true AND "deletedAt" < cutoff
            RETURNING "originalId"
        )
        DELETE FROM "Expense" WHERE id::text IN (SELECT "originalId" FROM archived);

        -- Archive soft-deleted ProteinStock
        WITH archived AS (
            INSERT INTO "SoftDeleteArchives" ("gymId", "originalTable", "originalId", "payload", "deletedAt")
            SELECT "gymId", 'ProteinStock', id::text, row_to_json(p)::text, "deletedAt"
            FROM "ProteinStock" p
            WHERE "isDeleted" = true AND "deletedAt" < cutoff
            RETURNING "originalId"
        )
        DELETE FROM "ProteinStock" WHERE id::text IN (SELECT "originalId" FROM archived);
    END;
    $fn$ LANGUAGE plpgsql;
    $cron$
);

-- MED-S-17: Monthly AuditLog partition cleanup at 04:00 UTC on the 1st of each month.
-- Detaches and drops partitions older than 13 months (keeps 12 full months + current).
-- DETACH removes the partition from the inheritance tree; DROP reclaims disk space.
-- Idempotent — skips months where the partition does not exist.
SELECT cron.schedule(
    'cleanup-audit-partitions',
    '0 4 1 * *',
    $cron$
    DO $fn$
    DECLARE
        partition_name TEXT;
        t DATE;
    BEGIN
        FOR t IN
            SELECT generate_series(
                DATE_TRUNC('month', NOW()) - INTERVAL '24 months',
                DATE_TRUNC('month', NOW()) - INTERVAL '13 months',
                INTERVAL '1 month'
            )::DATE
        LOOP
            partition_name := 'AuditLog_' || TO_CHAR(t, 'YYYY_MM');
            IF EXISTS (
                SELECT 1 FROM pg_inherits i
                JOIN pg_class c ON c.oid = i.inhrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relname = partition_name AND n.nspname = 'public'
            ) THEN
                EXECUTE format('ALTER TABLE "AuditLog" DETACH PARTITION %I', partition_name);
                EXECUTE format('DROP TABLE %I', partition_name);
                RAISE NOTICE 'Dropped audit partition: %', partition_name;
            END IF;
        END LOOP;
    END;
    $fn$ LANGUAGE plpgsql;
    $cron$
);

-- Verify the jobs were created:
-- SELECT * FROM cron.job;
-- ==============================================================================

-- AuditQueue drain trigger for Vercel
-- Extracts from AuditQueue and inserts to AuditLog every 5 minutes.
CREATE INDEX IF NOT EXISTS "ix_AuditQueue_createdAt" ON "AuditQueue"("createdAt");

SELECT cron.schedule(
    'drain-audit-queue',
    '*/5 * * * *',
    $$
    WITH drained AS (
        DELETE FROM "AuditQueue"
        WHERE id IN (
            SELECT id FROM "AuditQueue"
            ORDER BY "createdAt" ASC
            LIMIT 2000
        )
        RETURNING payload, "createdAt"
    )
    INSERT INTO "AuditLog" (
        "gymId", "entityType", "entityId", "action", 
        "changes", "userName", "ipAddress", "createdAt"
    )
    SELECT 
        (payload->>'gymId')::uuid,
        payload->>'entityType',
        payload->>'entityId',
        payload->>'action',
        payload->'changes',
        payload->>'userName',
        payload->>'ipAddress',
        "createdAt"
    FROM drained;
    $$
);
