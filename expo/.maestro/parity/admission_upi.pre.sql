-- Record when the run started; the check looks for a member created after this.
DROP TABLE IF EXISTS _parity_mark; CREATE TABLE _parity_mark AS SELECT now() AS t;
-- A member saved by an earlier run would trigger the duplicate modal; give it a random mobile.
UPDATE "Member" SET "Mobile" = '+918' || lpad((floor(random()*1e9))::bigint::text, 9, '0') WHERE "Mobile" = '+919123400003';
