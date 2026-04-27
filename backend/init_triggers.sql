-- ==============================================================================
-- EZTRACK PostgreSQL Triggers Initialization
-- ==============================================================================
-- Because you are recreating your database from scratch, run this SQL script 
-- AFTER SQLAlchemy has created all the tables.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. SCH-WEAK-04: Member status_computed Auto-Update Trigger
-- ------------------------------------------------------------------------------
-- Automatically updates "status_computed" whenever a Member's NextDuedate changes.
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION update_member_status_computed()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW."NextDuedate" IS NULL THEN
        NEW."status_computed" := 'Inactive';
    ELSIF NEW."NextDuedate" >= CURRENT_DATE THEN
        NEW."status_computed" := 'Active';
    ELSE
        NEW."status_computed" := 'Expired';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_member_status_computed ON "Member";
CREATE TRIGGER trg_member_status_computed
BEFORE INSERT OR UPDATE OF "NextDuedate" ON "Member"
FOR EACH ROW EXECUTE FUNCTION update_member_status_computed();


-- Section 2 (ProteinStock Quantity triggers) removed.
-- ProteinStock.Quantity is now maintained exclusively by _resync_protein_quantity()
-- in backend/routers/proteins.py.  Using a single application-level reconciler
-- (SELECT SUM ... FOR UPDATE inside the same transaction) prevents the triple-fire
-- that occurred when all three implementations ran on every ProteinLot mutation.
-- Migration 012_drop_protein_quantity_triggers.py drops the DB-side triggers from
-- any existing database.


-- ==============================================================================
-- 3. BN-10: Nightly member status sweep
-- ==============================================================================
-- Members whose NextDuedate passes midnight become Expired without any write
-- to their row (so the BEFORE UPDATE trigger never fires). This function
-- sweeps the whole table and is called by pg_cron nightly (see init_cron.sql).
-- ==============================================================================

CREATE OR REPLACE FUNCTION refresh_member_status_computed()
RETURNS void AS $$
BEGIN
    UPDATE "Member"
    SET "status_computed" = CASE
        WHEN "NextDuedate" IS NULL        THEN 'Inactive'
        WHEN "NextDuedate" >= CURRENT_DATE THEN 'Active'
        ELSE 'Expired'
    END
    WHERE "isDeleted" = FALSE
      AND "status_computed" IS DISTINCT FROM CASE
        WHEN "NextDuedate" IS NULL        THEN 'Inactive'
        WHEN "NextDuedate" >= CURRENT_DATE THEN 'Active'
        ELSE 'Expired'
    END;
END;
$$ LANGUAGE plpgsql;

-- To schedule via pg_cron on Supabase (run once in SQL editor after enabling
-- the pg_cron extension from the Supabase dashboard):
--
--   SELECT cron.schedule(
--     'refresh-member-status',
--     '0 1 * * *',
--     $$ SELECT refresh_member_status_computed(); $$
--   );
--
-- See also: init_cron.sql for the full pg_cron setup script.
-- ==============================================================================
