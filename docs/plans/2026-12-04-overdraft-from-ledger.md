# Overdraft from the ledger (2026-12-04)

Owner, relayed by the CRA tax returns session under the standing go-ahead: "The over draft in tangerine see if it is visible too".
Ledger spec: Infra/Sessions/2026-12-04-finance-overdraft-visible-PLAN.md.

## App side
- The ledger sends facts on a bank account:
  - `overdraft`: a sentence with its source;
  - `overdraft_limit`: when a bank page or statement states one;
  - `overdraft_use_fee`: the fee the bank publishes.
- `overdraft_use_fee` joins the bank_accounts fact map. The newest date wins, and an owner-typed value stays.
- An `overdraft` or `overdraft_limit` fact sets `allows_overdraft` on the account, unless the owner turned it off here (`field_updated.allows_overdraft`).
- `ledgerFacts()` shows the `overdraft` sentence under the account.

## Tests
`server/test/ledger-facts.test.mjs`: "an overdraft marks the bank account, takes the published fee and shows its sentence" (seen failing first), and "an overdraft the owner turned off here stays off".
