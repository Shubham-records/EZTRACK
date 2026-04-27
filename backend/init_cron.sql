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

-- Verify the jobs were created:
-- SELECT * FROM cron.job;
-- ==============================================================================
