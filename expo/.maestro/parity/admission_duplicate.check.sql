-- Cancel on the duplicate modal must create nothing.
SELECT NOT EXISTS (SELECT 1 FROM "Member" m, _parity_mark k WHERE m."Name"='Dup Member' AND m."createdAt" >= k.t);
