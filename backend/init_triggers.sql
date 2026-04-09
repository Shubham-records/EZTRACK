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


-- ------------------------------------------------------------------------------
-- 2. SCH-WEAK-08: ProteinStock Quantity Reconciliation Trigger
-- ------------------------------------------------------------------------------
-- Automatically updates "ProteinStock"."Quantity" whenever a "ProteinLot" 
-- is created, updated, or soft-deleted. Prevents inventory drift.
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION refresh_protein_stock_quantity()
RETURNS TRIGGER AS $$
DECLARE
    target_protein_id VARCHAR;
BEGIN
    IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND NEW."isDeleted" = TRUE) THEN
        target_protein_id := OLD."proteinId";
    ELSE
        target_protein_id := NEW."proteinId";
    END IF;

    -- Update the parent ProteinStock's Quantity based on all active lots
    UPDATE "ProteinStock"
    SET "Quantity" = COALESCE((
        SELECT SUM(quantity) 
        FROM "ProteinLot" 
        WHERE "proteinId" = target_protein_id AND "isDeleted" = FALSE
    ), 0)
    WHERE "id" = target_protein_id;

    RETURN NULL; -- AFTER triggers can return NULL
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_protein_stock_qty ON "ProteinLot";
CREATE TRIGGER trg_protein_stock_qty
AFTER INSERT OR UPDATE OR DELETE ON "ProteinLot"
FOR EACH ROW EXECUTE FUNCTION refresh_protein_stock_quantity();


-- ==============================================================================
-- Note: To keep member statuses perfectly accurate at exactly midnight,
-- you should run this simple SQL query daily via a cron job (e.g. pg_cron):
--
-- UPDATE "Member" SET "status_computed" = 'Expired'
-- WHERE "status_computed" = 'Active' AND "NextDuedate" < CURRENT_DATE;
-- ==============================================================================
