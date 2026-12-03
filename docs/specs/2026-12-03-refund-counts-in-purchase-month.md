# A refund counts in the month of the purchase it reverses (2026-12-03)

Approved by the owner on 2026-12-02 ("Approved, run more passes and fix it"), after the ledger dashboard took the same rule.

## Rule
The ledger ties a refund to its purchase (`refund_of_uid`, `refund_kind` on the refund row of the export).
A refund counts on the purchase's day when the purchase row is in the file, has the same category and is dated before the refund.
Otherwise it counts on its own day. The line's own date stays the day the money came back; balances, lists and card rewards keep using it.

## What changes
- Server: the file's links are worked out once for the whole file (`history.refundDays`); a refund line keeps `counts_on` (only when it
  differs from its date), `refund_of` (the purchase's row id) and `refund_kind`. The export gives `counts_on` and `refund_of`; a push
  re-sends a row whose link the ledger added, changed or withdrew. A line the person changed is left as they made it, as always.
- Sums by period use one helper, `countDay(t)` (`src/utils/spending.js`): budgets and pace (`spentByCategory`), reports
  (`filterTransactions`, `groupByTimePeriod`), the year summary and its files (`yearSummary`), and the assistant's month figures.
- The line shows "Counted in <month>" under a refund that counts in another month.
- Not changed: the history list and its date filter (the day it came back), balances, statements, rewards by month.

## Plan (tests first)
1. Scenario test: purchase in October, refund in November, linked: October nets, November is untouched, the year summary follows,
   an unlinked or other-category refund keeps its day, a withdrawn link reaches the line on the next push.
2. `refundDays` + fields in `history.js`; compare in `ledger-sync.js`; export fields; push calls it on the whole file.
3. `countDay` and the four sum sites; assistant.
4. The note under the line.
5. Full tests, strict build, release, push the export, compare month totals with the ledger.
