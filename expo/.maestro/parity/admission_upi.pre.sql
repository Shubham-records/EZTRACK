-- Record when the run started; the check looks for a member created after this.
DROP TABLE IF EXISTS _parity_mark; CREATE TABLE _parity_mark AS SELECT now() AS t;
-- Members saved by earlier runs would trigger the duplicate modal (it matches on
-- name, mobile and WhatsApp): rename them and give them random numbers.
UPDATE "Member" SET "Name" = 'Retired Admission Run',
  "Mobile"   = '+918' || lpad((floor(random()*1e9))::bigint::text, 9, '0'),
  "Whatsapp" = '+918' || lpad((floor(random()*1e9))::bigint::text, 9, '0')
WHERE "Name" LIKE 'Upi Member%' OR "Address" = 'Upi Addr'
   OR "Mobile" LIKE '%9123400003' OR "Whatsapp" LIKE '%9123400003';
