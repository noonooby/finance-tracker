# A typed entry reconciles with the bank's row (2026-12-03)

Approved by the owner on 2026-12-03. Covers the finance ledger (NAS: personal-finance/finance) and this app.

## Intent
The owner rarely types an entry, but when they do (a $2 coffee, say), it must never become a second line. The typed line stands
until Finance has the same purchase from an email, the bank's website or a statement. From then on the two are one line, and
Finance's version wins: the bank's amount, date and description replace what was typed. The goal is reconciliation, so that Finance
and Expense never double-count or miss anything.

## Today (found 2026-12-03)
- The app's push (`importHistory`, addNew) never compares with typed lines, so the bank's row is added beside the typed one, in either order.
- The ledger (`build_ledger.py`, APP_ROWS) adds a typed entry as its own row only when no bank row on the same account has the same
  amount within 3 days. It no longer sends app entries back (fixed 2026-12-03), and nothing links the two.

## Rules
1. **Match:** each typed or picture entry on an account the ledger has is paired with at most one ledger row on that account (statement,
   export, website or email row), and each ledger row with at most one entry. Same direction (out or in). The amount is either:
   - the same, or
   - at the same merchant, a posted amount up to 30% more (a tip), or within 4% (a currency conversion).

   The ledger row is dated from 1 day before to 3 days after the entry. The exact amount and the closest date are paired first. The
   tip and currency rules are the email-receipt ones (`build_ledger.py`, the email purchases section): shared, not copied.
2. **One fit:** the ledger row is sent with `app_line = <the app's line id>`. The entry adds no ledger row of its own.
3. **Several fits, or a loose fit with no merchant match:** one question in To sort out (questions.json, answered in the app). It lists
   the candidates, plus "None of these". Until it is answered, nothing is linked, the typed line stays, and the ledger counts the entry
   once (it does not add its own row while candidates exist). The answer becomes an answers.jsonl line (stage `app_match`) that the
   next build applies.
4. **No fit:** the typed line stays as it is. The ledger counts it as today. Cash and other accounts only the app has stay app-only.
5. **In the app:** a pushed row with `app_line` that names an active typed or picture line replaces it. The ledger row's line (its id,
   external id(s), amount, date, description, category) is kept, the typed line is removed, and its note is carried onto the line.
   Both orders: if the bank row's line is already there, the typed line is removed and its note carried over. If the typed line is
   gone or was undone, `app_line` is ignored.
6. **Afterwards:** the line follows the ledger like any imported line. When an email row gives way to the statement, the id is handed
   over, so it stays one line.
7. **Category (owner-approved call):** Finance's category wins, unless the ledger row is uncategorized and the typed entry had one;
   then the typed category is used.

## Non-goals
- No matching across accounts, and no splitting of one bank row over two typed entries.
- No change to how pending holds, email rows and statement rows relate (already one line).

## Anti-goals
- Never two lines for one purchase. Never a typed entry silently lost when no bank row came. Never renumbering ledger ids.

## Tests (both sides)
Typed then bank, and bank then typed: one line each. Pending to posted, and email to statement or website: one line. Tip, currency and a
1 to 3 day gap: one line. Two candidates: a question, and no link until it is answered. Cash: kept. Full build, page tests and app tests
pass before anything goes live.
