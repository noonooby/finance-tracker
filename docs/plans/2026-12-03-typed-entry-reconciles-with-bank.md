# A typed entry reconciles with the bank's row: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a line typed in the app and the ledger's row for the same purchase end up as one line. The ledger's version wins once the two are matched.

**Architecture:**
- Finance (Python, NAS folder `personal-finance/finance`, not git) pairs each typed entry with one ledger row. It writes `data/app_links.json` (ledger id → app line id), asks a question when the pairing is unclear, and the export sends `app_line` on the paired line.
- The app (`server/server.js` importHistory) undoes the typed line (balances go back) and keeps the ledger's line, with the typed note carried over.

**Tech stack:** Python 3 (finance: `scripts/test_build.py` style `T(group, sign, name, ok, detail)`); Node 22 + node:sqlite (app: `node --test` scenario files).

**Spec:** `docs/specs/2026-12-03-typed-entry-reconciles-with-bank.md` (commit 347e384).

## Global constraints
- Never renumber ledger ids. The `id` and `external_id` of an existing line never change because of this work.
- Matching window: from 1 day before to 3 days after the entry's date. Same account, same direction.
- Amount: exact, or (same merchant) posted between 1.00× and 1.30× the typed amount (a tip), or within 4% (a currency conversion).
- Exact amounts are paired first, then the closest date. One-to-one on both sides.
- Category: the ledger's wins. If the ledger row is `Uncategorized…` and the entry has a category, the entry's (mapped through `app_edits.json` `category_map`) is used.
- Accounts only the app has (`Expense app: …`) are never matched. Undone, pending and adjustment entries are never matched (the pull already drops them).
- Finance work happens on a scratch copy and is swapped in all at once (the watcher builds the live folder on any change). Keep before-copies in `finance/reports/before-copies/2026-12-03-app-match/`.
- App work happens on branch `feat/typed-entry-reconciles` in a worktree off `fix/money-logic`. Release only with `tools/release.sh`.
- No emojis or build notes in any text the owner sees. Plain sentence-case copy.

## Review focus
1. Two identical coffees typed on the same day against two bank rows: each entry gets its own row (one-to-one), with no question and no double link.
2. The entry is typed after the bank's line already reached the app (bank first): one line remains, the ledger's, carrying the typed note. The account balance is back to what the file says.
3. An email row is matched, then the statement replaces it: the line keeps its id, and `app_line` is not sent again (the entry is gone from entries.csv).
4. A question is answered "None of these": the entry is then counted as its own row and is never asked about again.
5. `app_line` names a line that is already deleted, undone or an import line: it is ignored and the push still succeeds.

---

### Task 1 (finance): one shared amount and merchant rule

**Files:**
- Modify: `scripts/email_overlap.py` (add two functions)
- Modify: `scripts/build_ledger.py:263-278` (email purchases use them instead of their own `_ekey` and inline tolerance)
- Test: `scripts/test_build.py` (new group `K match rule`)

**Interfaces:**
- Produces:
  - `email_overlap.merchant_key(s: str) -> str`: the first 5 letters A–Z of the upper-cased text, with AMZN read as AMAZON (today's `_ekey`).
  - `email_overlap.loose_amount(posted: float, said: float) -> bool`: True when the signs match and either `abs(posted - said) <= 0.04 * abs(said)` or `abs(said) <= abs(posted) <= 1.3 * abs(said)`.

- [ ] Step 1: add tests to `K match rule`:
  - `loose_amount(-2.80, -2.52)` is True (an 11% tip);
  - `loose_amount(-3.30, -2.52)` is False;
  - `loose_amount(-10.39, -10.00)` is True (a 3.9% currency difference);
  - `loose_amount(2.52, -2.52)` is False;
  - `merchant_key('AMZN Mktp CA') == merchant_key('Amazon.ca')`.
- [ ] Step 2: run `python3 -I scripts/test_build.py .` on the scratch copy. Expect the new tests to fail (AttributeError).
- [ ] Step 3: add both functions. Replace `_ekey` and the inline tolerance in the email purchases block with them. Behaviour must stay the same.
- [ ] Step 4: rebuild the scratch copy. All tests pass, and `ledger/ledger.csv` is byte-identical to the build before the change (`cmp`).

### Task 2 (finance): the pairing itself, as pure code

**Files:**
- Create: `scripts/app_match.py`
- Test: `scripts/test_build.py` (new group `K app match`, synthetic rows only)

**Interfaces:**
- Consumes: Task 1's `merchant_key` and `loose_amount`.
- Produces: `app_match.pair(entries, rows, answers) -> (links, asks, alone)`.
  - `entries`: dicts with `app_id`, `account`, `date` (datetime.date), `amount` (float), `description`, `category`.
  - `rows`: ledger rows with `account`, `date`, `amount`, `description`.
  - `answers`: the `stage == 'app_match'` lines of answers.jsonl.
  - `links`: `{app_id: index into rows}`.
  - `asks`: a list of question dicts in the `questions.json` shape. `id='match:<app_id>'`, `kind='match'`, `money=abs(amount)`, and `options` are labels `"$2.52 TIM HORTONS on 2026-12-02"` plus `'None of these'`. The rule is `dict(stage='app_match', app_id=..., pick='{answer}', choices={label: [date, account, '%.2f' amount, description]})`.
  - `alone`: the app_ids with no candidate, or answered "None of these". These are counted as their own row, as today.
- Algorithm:
  - Candidates are rows on the same account, `-1 <= (row.date - entry.date).days <= 3`, the same sign, and an exact amount or `loose_amount` with the same `merchant_key`.
  - Pass 1 pairs exact amounts, closest date first, one-to-one.
  - Pass 2 pairs the remaining entries that have exactly one free loose candidate.
  - An entry left with 2 or more free candidates gets a question.
  - An answer whose `pick` is a choice label pairs the entry with the row that has that `[date, account, amount, description]`, if the row is still free. `'None of these'` puts the entry in `alone`. An answer that fits no row leaves the entry asked again under a new id `match:<app_id>:<n>`, the same way `refund:` questions are numbered.

- [ ] Step 1: tests, each on a tiny fixture:
  - exact on the same day links;
  - a +3 day gap links and +4 does not;
  - −1 links and −2 does not;
  - a tip with the same merchant links, and a tip at another merchant goes to `alone`;
  - currency within 4% links;
  - two identical entries and two identical rows give two links, no question;
  - one entry with two rows of the same exact amount on the same day gives the closest date (equal dates: the first row), no question;
  - one entry with two loose candidates gives one question with 3 options and no link;
  - the answer picking option 1 gives a link to that row;
  - the answer "None of these" puts the entry in `alone`;
  - an `Expense app: Cash` entry is never in `links` or `asks`.
- [ ] Step 2: run them. They fail (no module).
- [ ] Step 3: write `app_match.py` (module docstring in the house style: what it does and why).
- [ ] Step 4: run them. All pass.

### Task 3 (finance): wire it into the build and the export

**Files:**
- Modify: `scripts/build_ledger.py`
  - Move the APP_ROWS adding loop (today lines 241-252) after the email movements block, so it sees statement, website and email rows.
  - Call `app_match.pair`. A linked row gets `_app_line = app_id`, and rule 7 for its category. `alone` entries are added as today. Asked entries add nothing.
  - After the id stage, write `data/app_links.json` `{ledger id: app_id}` and `data/app_match_questions.json`.
  - Pop `_app_line` with the other private fields (~line 1463).
- Modify: `scripts/questions.py` (append the questions from `data/app_match_questions.json`, keeping the MAX order by money)
- Modify: `scripts/answers.py` (`fact_receipts`, or a sibling: an `app_match` answer gets a receipt, fitted=1 when its `app_id` is in `app_links.json` or `alone`, so it never shows as "had no effect")
- Modify: `scripts/export_expense.py` (a line whose ledger id is in `app_links.json` carries `app_line`)
- Test: `scripts/test_build.py` group `K app match`, on the scratch copy with a fixture `raw/expense-app/entries.csv` of 5 entries:
  - a coffee $2.52 matching the Rogers row that is exact;
  - the same with a $2.80 tip;
  - a cash entry;
  - one entry with two candidates;
  - one with no row.

- [ ] Step 1: tests:
  - every link points at a ledger row on the entry's account;
  - no ledger row is `expense-app/` for a linked or asked entry;
  - the export line for each linked id has `app_line` equal to the app_id;
  - the question is in `data/questions.json`;
  - after a fixture answer of option 1 and a rebuild, the link exists and the question is gone;
  - the existing static test (every `rows[-1][x] =` field is a column or popped) still passes;
  - ids of all rows that existed before are unchanged.
- [ ] Step 2: run them. They fail.
- [ ] Step 3: implement.
- [ ] Step 4: full scratch build: 47/47, research cases all pass, build tests all pass, page tests at the baseline (242/244). Then remove the fixture entries, rebuild, and check the ledger is byte-identical to the pre-task build apart from the new empty `app_links.json`.

### Task 4 (app): a pushed row with `app_line` takes the typed line's place

**Files:**
- Modify: `server/server.js` importHistory (before the `for (const r of p.rows)` loop at ~line 1154)
- Create: `server/test/ledger-typed-match.test.mjs`, added to `test:scenarios` in `package.json`

**Interfaces:**
- Consumes: the export line field `app_line` (string, the app transaction id), from Task 3.
- Produces: `out.reconciled` (count), plus `merged_into: <ledger line id>` on the undone typed line.

Behaviour:
- For each pushed row with `app_line`, look up that transaction. If it exists, its `source !== 'import'` and its status is active:
  - call `reverseInner(uid, id, { remove: true })`, so its balances go back and its status becomes `deleted`;
  - set `merged_into = r.id` on it;
  - put its `notes` onto `r.notes`, as the typed note first, joined with ` · `, when it differs;
  - then let the row go through the existing path (added when new, replaced when the import line is unchanged, `kept_yours` when it was edited here).
- Otherwise ignore `app_line`.
- Run inside the same db transaction (`reverseInner` has no transaction of its own).

- [ ] Step 1: tests, each using the existing scenario harness (`push` helper as in `rules.test.mjs:208`):
  - a typed line on a card, then a push with that row and `app_line`: one active line, the ledger's id, amount and date, the typed note kept, the card balance equal to before the typed line;
  - bank first: the push makes the import line, a typed line is added, and a second push with `app_line`: one active line;
  - `app_line` of an unknown id: the push succeeds, nothing is removed;
  - `app_line` of an import line: ignored;
  - a second identical push: no change (`reconciled` 0);
  - a typed line on a cash account with no `app_line`: untouched.
- [ ] Step 2: run in Docker:
  ```
  docker run --rm -v ~/code/finance-tracker-wt:/w -v ft_root_nm:/w/node_modules -v ft_server_nm:/w/server/node_modules -w /w node:22 npm run -s test:scenarios
  ```
  The new tests fail.
- [ ] Step 3: implement.
- [ ] Step 4: run the full `test:scenarios`. All pass, including the old ones.
- [ ] Step 5: commit on `feat/typed-entry-reconciles`.

### Task 5: both sides together, then live

- [ ] Step 1: run the existing probe (scratchpad `probe/probe.test.mjs`) against the worktree code. Use the export the scratch build made from the Task 3 fixture: typed lines are created in the throwaway DB with the fixture's app_ids, then the push. Expect one line per linked purchase, the question lines untouched, and the cash line kept.
- [ ] Step 2: merge into `fix/money-logic`, then run `bash tools/release.sh "A typed entry and the bank's row become one line"`. It runs the tests, backs up the DB, deploys and checks for 200.
- [ ] Step 3: swap the finance scripts into the NAS folder in one copy, with before-copies kept. Wait for the watcher run.
  - Expect `run ok`, the push accepted with 0 refused, and `app_links.json` empty (the owner has no typed entries now).
- [ ] Step 4: session note via `homelab-note`, a line in the finance README, and a reply to the CRA tax returns session.
