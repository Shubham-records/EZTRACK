# Migration and Khata plan

Approved by the user on 2026-12-29. Gyms can move their supplement customers, stock, old sales and credit entries from another app into EZTRACK.

## Decisions
- The side menu has a **Migration** tab for the OWNER. It always stays visible, because users can import more data later.
- Category: `supplement` is the default. `member` shows "Coming soon" and is disabled.
- Old data has the label "Old record". Do not show the name of the source app on records. Only the export instructions on the Migration page can name it.
- Old sales are separate from `Invoice`. They do not change income reports, analytics or dashboards.
- The ledger is the only source of the customer balance: balance = sum of GAVE minus sum of GOT. An unpaid old sale does not change the balance, because its credit is already a ledger entry.
- Imported stock is the stock of today. Old sales do not reduce it.
- File upload is on the web only. The phone app shows Khata data.
- The server does not store the uploaded files. It parses a file and keeps only the parsed rows of the draft.
- Nothing is saved in the live tables before the user confirms the preview.

## Data model (Alembic 017, chains from `016_branch_signature`)
- `MigrationJob`: id, gymId, category, status (DRAFT, IMPORTED, UNDONE), steps (JSON, parsed rows and totals of each step), result (JSON, counts and ids of created stock), createdBy, createdAt, updatedAt, importedAt, undoneAt.
- `KhataCustomer`: id, gymId, name, phone, notes, memberId (optional), migrationJobId (optional), sourceKey (optional), isDeleted, deletedAt, createdAt, updatedAt.
- `KhataEntry`: id, gymId, customerId, entryType (GAVE, GOT), amount (above 0), entryDate, note, paymentMode, source (MANUAL, OLD_RECORD), migrationJobId, sourceKey, createdBy, isDeleted, deletedAt, createdAt, updatedAt.
- `KhataSale`: id, gymId, customerId (optional), customerName, billNumber, saleDate, total, received, paymentMode, status, migrationJobId, sourceKey, createdAt.
- `KhataSaleItem`: id, saleId, name, quantity, price, amount, matchedBy (FILE, LINE_ORDER, USER).
- `sourceKey` is unique for each gym when it is not null. A second import of the same rows adds nothing.
- The entry key uses customer, date, type, amount and the occurrence number in the file. Two equal entries on one day are both kept.

## Migration steps (web)
1. Customers: name, phone.
2. Stock: product, quantity, prices. It creates `ProteinStock` and a `ProteinLot` in the same way as the supplements API.
3. Sales report: bills and items.
4. Customer transactions: GAVE and GOT entries.
5. Check: preview with totals, warnings and uncertain rows.
6. Import: one database transaction. If a total does not agree, nothing is saved.

- Each step accepts the original export file or our sample Excel file. Each step has a sample file to download and short export instructions.
- The user can skip a step and continue later (the draft is saved).
- The server checks each file at once and reports the row and the problem.
- Bills and items can be on separate sheets with no bill number. Items are then matched by line order. The preview marks the bills that do not fit, and the user corrects them.
- Undo removes one import. It is refused when the imported customers or stock were used after the import.

## Build order
1. Khata: models, migration, API and web page.
2. Migration: parsers, sample files, API and web steps.
3. Test with a real export on the local test database. The balance and all totals must be equal to the source.
4. Khata page in the phone app.
5. Live import, only after the user approves it.
