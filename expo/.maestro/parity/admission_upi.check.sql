SELECT EXISTS (SELECT 1 FROM "Member" m, _parity_mark k WHERE m."Name"='Upi Member' AND m."createdAt" >= k.t);
