# Plan: bills in Khata, Supplement and Member filter

Decisions by the user (2026-12-29):

- All data that is in Khata now is **Supplement**.
- Khata has a filter: All, Supplement, Member.
- A bill that is not fully paid goes into Khata by itself. Admission, renewal and re-admission are Member. Protein is Supplement.
- It works both ways. A payment on the bill lowers the Khata balance. A payment in Khata pays the oldest unpaid bill first.
- Unpaid bills that exist now also show in Khata.
- Additional money: the owner can charge more than the item price. The bill total is the full amount. There is no warning, in billing and in Migration.

## Main rule: one source of truth

- The `Invoice` stays the only record of a bill and its payments. Do not copy bill amounts into `KhataEntry`.
- Khata balance = sum GAVE minus sum GOT of `KhataEntry`, plus (`total` minus `paidAmount`) of each linked bill that is not deleted. The unpaid part of a bill is never below 0.
- Imported old sales (`KhataSale`) still never change a balance.
- Khata never changes income reports. A payment that Khata puts on a bill uses `process_invoice_payment`, so Finance and the dashboard count it one time.

## Database (Alembic `018`, chain from `017_khata_migration`)

- `KhataEntry.category`: String, not null, server default `SUPPLEMENT`. Values: `SUPPLEMENT`, `MEMBER`. All current rows become `SUPPLEMENT`.
- `Invoice.khataCustomerId`: nullable foreign key to `KhataCustomer.id`, `ON DELETE SET NULL`, with an index on (`gymId`, `khataCustomerId`).
- Backfill: link each bill that is not deleted and not fully paid. Create a `KhataCustomer` when none matches. The backfill only adds rows and links. It never changes or deletes other data. It can run again with no new result.
- The downgrade removes only the new columns.

## Linking a bill

- Service `services/khata_link.py`. Use it in the same transaction as the bill. It runs for `create_membership_invoice` type bills, `process_invoice_creation`, pending balances, bulk creation and a bill edit that makes a bill unpaid.
- Link only when the unpaid part is above 0. A bill that is linked stays linked after it is paid, so its history stays visible.
- Find the customer in this order, always in the same gym and not deleted:
  1. `KhataCustomer.memberId` = `Invoice.memberId`.
  2. The same phone (use the Khata phone normaliser), but only if exactly one customer has it and that customer has no other `memberId`. Then also set `memberId` for a member bill.
  3. No phone on the bill: the same name (trimmed, case ignored), but only if exactly one customer has it and that customer has no phone.
  4. If none matches, create a customer.
- A bill with no name and no phone and no member: use the name `Walk-in customer`.
- A failure in the link must not lose the bill. Log it, and let the bill save (use a savepoint).
- Two bills at the same time for one person must not make two customers. Use a lock for each gym, as the import does.

## Category of a bill

- `Protein` type, or a line with `proteinStockId`: SUPPLEMENT.
- Admission, Re-Admission, Renewal: MEMBER.
- Other: MEMBER if it has a `memberId`, else SUPPLEMENT.

## API changes (additive, the current mobile app must still work)

- `GET /api/khata/customers`: new query `category` = `all` (default), `supplement`, `member`. With a category, the balances, totals, last date and list use only that category. A customer is in a category when they have at least one entry or linked bill in it. A customer with no entry and no bill shows only in `all`. Each customer also has `supplementBalance` and `memberBalance`.
- `GET /api/khata/customers/{id}/entries`: same `category` query. Linked bills are part of the list:
  - One GAVE row for the bill total on the bill date. Source `BILL`, with `invoiceId`, bill number label and type.
  - One GOT row for each payment. Source `BILL_PAYMENT`. The sum of these rows for one bill is equal to `paidAmount`. If the payment events have another sum, correct it in the last row, or add one row "Paid on bill".
  - The running balance is correct over entries and bills together, also over pages.
  - Bill rows cannot be edited or deleted in Khata. The server answers 409: "This is a bill. Change it in Finance."
- `POST /api/khata/customers/{id}/entries`: new optional `category` (default `SUPPLEMENT`).
  - GOT: pay the unpaid linked bills of this category first, oldest `invoiceDate` first, then `createdAt`. Use `process_invoice_payment` with the same payment mode and note. Only the part that remains becomes a `KhataEntry`. All in one transaction, with the bills locked.
  - The answer has `appliedToBills`: a list of bill id, label and amount. If the full amount goes to bills, the answer still has the fields that the current app reads.
  - GAVE: no change, only the category.
- A customer with an open bill balance cannot be deleted. When a customer is deleted, keep the rule for open balances.
- Migration: entries get category `SUPPLEMENT`. Undo must not break when a bill is linked to an imported customer: such a customer counts as "used".
- Migration: a bill whose items total is less than the bill total is not a problem. Do not count it, do not show it in "problems only", and do not show a warning. The bill keeps its full total.

## Additional amount in billing

- Protein billing (web and mobile): an optional field "Additional amount", 0 or more. It is added to the total. The bill shows it as a line "Additional amount".
- The server already calculates the total from the lines, so the client sends one more line with no `proteinStockId`. It must not change stock.
- Admission, renewal and re-admission already let the owner type the total. Make sure that a total above the plan price gives no warning.

## Discount in billing (user, 2026-12-29)

- The owner and the staff can give a discount on each bill type. A discount is never a due and never goes into Khata.
- Total = plan or items + admission fee + PT + additional amount - discount. Due = total - paid.
- Protein billing has the field "Discount" now (web and mobile). Keep it.
- Admission, renewal and re-admission have no discount field now. A discount is only possible if the user types a lower total. Add a field "Discount (₹)", 0 or more, not above the sum before the discount (web and mobile).
  - When the discount changes, the total changes. When the user types a lower total by hand, the discount field shows the difference.
  - "Paid" follows the total as it does now, until the user types another paid amount.
  - Show a small summary near the pay fields: Subtotal, Discount, Total, Paid, Due.
- The server already makes the "Discount" line from `planListPrice` and the total. The forms must send `planListPrice`, so no server change is necessary. Check this for a bill with PT, extra charges and a discount together.
- The bill, the receipt PDF, the WhatsApp message and the invoice details show the discount amount.

## Discount when an old due is paid (user, 2026-12-29)

Example: the due is ₹500, the customer pays ₹450, and the owner or staff forgives ₹50. The due becomes 0.

- `POST /api/invoices/{id}/pay` and `/pending/{id}/pay`: new optional field `discount` (0 or more, default 0). `amount` can be 0 only if `discount` is above 0.
  - `discount` must not be above the due that remains after `amount`. If it is, answer 400: "Discount is more than the due."
  - The discount lowers `Invoice.total`, raises `Invoice.discount`, and adds one line "Discount" with a negative amount. `subTotal` does not change. The lines still sum to the total.
  - A discount is not a payment: no `PaymentEvent`, and it is not income. The status follows the new due.
  - The audit log records the discount and the user.
- `POST /api/khata/customers/{id}/entries` with GOT: new optional field `discount`, same rule against the due of the category. `amount` can be 0 only if `discount` is above 0.
  - Money first: `amount` pays the oldest bills, then the older Khata balance. Then `discount` lowers what remains, in the same order.
  - The part of the discount that goes to the older Khata balance is one more GOT entry with the note "Discount" and no payment mode.
  - The answer has `appliedToBills` with `amount` and `discount` for each bill.
- Forms: the pay form in Finance / Invoices, each other place that takes a payment on a due, and the "You got" form in Khata get the field "Discount (₹)". Show: Due, Paid now, Discount, Due after this payment.
- An old app version sends no `discount`, so nothing changes for it.

## Steps

1. Server: models, `018`, link service, Khata API, Migration rule, tests.
2. Web: category filter, bill rows, category in the entry form, additional amount, Migration text.
3. Mobile: the same, then a phone test in Expo Go.
4. Sonnet review for each step. Haiku tests. Test `018` upgrade, downgrade and upgrade on a local database with old data.
5. Push only when the server tests pass. Ask the user before the push, because `018` changes the production database.
