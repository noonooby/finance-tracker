# A newer bank reading on the same day replaces the older one (spec and plan, 2026-12-04)

**Why.** The owner (relayed with standing approval): "I dont want anything hardcoded or set in stone i want everything to update automatically when new information comes". The app took a file balance only when its day was later than the one it held. The 12:51 push sent Dec 4 with old figures, so the bank's 12:01 and 13:xx readings of Dec 4 were refused: WS line of credit 6,593.12 owed, Scotia Chequing 6,023.00, Money Master 13.03.

**Rule.** Compare by the time the bank stated the figure, not by date only.
- The ledger export gives each confirmed balance its reading time, `balance_read_at` ("YYYY-MM-DD HH:MM", Toronto), when it knows it (bank page file or bank email).
- The import keeps it (`balance_read_at`) and remembers the file's (`file_balance_read_at`).
- An account with lines takes the file's balance when its day is later (as before), or when the day is the same and the file's reading time is later than the one the app holds (none counts as earliest).
- What protects work done here stays: a balance set here by hand, or a line entered here on or after that day, keeps the app's balance.
- The push check treats a same-day file reading older than the app's as "behind", not a difference.

**Plan (TDD).**
1. Test in `server/test/ledger-integration.test.mjs`: same day, later reading replaces; earlier reading does not; a reading with no time does not replace a timed one; a balance set by hand stays; the check is ok after each push. Run, watch it fail.
2. `server/history.js`: carry `balance_read_at`. `server/server.js` (account with lines): same-day later reading. `server/ledger-check.js`: same rule.
3. Run the whole server test suite.
4. Finance export (`scripts/export_expense.py`): `balance_read_at` from the bank read.
5. Deploy with DB backup, push, check the three accounts.
