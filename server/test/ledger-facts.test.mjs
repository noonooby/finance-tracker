// Facts from the ledger file (rates, limits, balances, credit score). Run: npm run test:scenarios
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-facts-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.NODE_ENV = 'development';
process.env.DEV_USER = 'facts@test.local';
const require = createRequire(import.meta.url);
const { server, importHistory, userFor, db } = require(path.join(here, '..', 'server.js'));
test.after(() => { try { server.close(); } catch (e) { /* never listened */ } fs.rmSync(tmp, { recursive: true, force: true }); });

const card = { key: 'card1', institution: 'Bank', name: 'Visa', kind: 'credit_card', currency: 'CAD', balance: -50, balance_date: '2026-12-01' };
const chq = { key: 'chq', institution: 'Bank', name: 'Chequing', kind: 'chequing', currency: 'CAD', balance: 10, balance_date: '2026-12-02' };
const loc = { key: 'loc1', institution: 'Bank', name: 'LOC', kind: 'loan', currency: 'CAD', balance: 500, original_principal: 6000, matures: '2030-01-01', opened: '2025-01-01', balance_date: '2026-12-02' };
const base = { accounts: [chq, card, loc], lines: [] };
const rowsOf = (uid, t) => db.prepare('SELECT data FROM rows WHERE tbl = ? AND user_id = ?').all(t, uid).map((x) => JSON.parse(x.data));
const find = (uid, t, key) => rowsOf(uid, t).find((r) => r.external_key === key);
const setRow = (uid, t, r) => db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(r), t, String(r.id), uid);
const f = (account, field, value, date, extra = {}) => ({ account, field, value, unit: '%', source: 'raw/x.csv', date, ...extra });

test('facts: fill card, bank and loan fields and keep dates', () => {
  const uid = userFor('f1@test.local');
  importHistory(uid, { ...base, facts: [f('card1', 'purchase_rate', 20.99, '2026-11-01'), f('card1', 'cash_advance_rate', 22.99, '2026-11-01'), f('card1', 'points_balance', 1200, '2026-11-01', { unit: 'points' }),
    f('chq', 'overdraft_limit', 500, '2026-11-01', { unit: '$' }), f('loc1', 'credit_limit', 5000, '2026-11-01', { unit: '$' }), f('loc1', 'rate', 7.5, '2026-11-01')] });
  const c = find(uid, 'credit_cards', 'card1');
  assert.equal(c.interest_rate, 20.99); assert.equal(c.cash_rate, 22.99); assert.equal(c.points_balance, 1200);
  assert.equal(c.fact_dates.interest_rate, '2026-11-01'); assert.equal(c.fact_values.interest_rate, 20.99);
  assert.equal(find(uid, 'bank_accounts', 'chq').overdraft_limit, 500);
  const l = find(uid, 'loans', 'loc1'); assert.equal(l.credit_limit, 5000); assert.equal(l.interest_rate, 7.5);
});

test('facts: newest date wins; an older one does not overwrite', () => {
  const uid = userFor('f2@test.local');
  importHistory(uid, { ...base, facts: [f('card1', 'purchase_rate', 20, '2026-11-01')] });
  importHistory(uid, { ...base, facts: [f('card1', 'purchase_rate', 19, '2026-10-01')] });
  assert.equal(find(uid, 'credit_cards', 'card1').interest_rate, 20);
  importHistory(uid, { ...base, facts: [f('card1', 'purchase_rate', 21, '2026-12-01')] });
  assert.equal(find(uid, 'credit_cards', 'card1').interest_rate, 21);
});

test('facts: a value the owner typed stays', () => {
  const uid = userFor('f3@test.local');
  importHistory(uid, { ...base, facts: [f('card1', 'purchase_rate', 20, '2026-11-01')] });
  setRow(uid, 'credit_cards', { ...find(uid, 'credit_cards', 'card1'), interest_rate: 18 });
  importHistory(uid, { ...base, facts: [f('card1', 'purchase_rate', 22, '2026-12-01')] });
  assert.equal(find(uid, 'credit_cards', 'card1').interest_rate, 18);
  // owner's field dated before the fact: ledger wins
  setRow(uid, 'credit_cards', { ...find(uid, 'credit_cards', 'card1'), field_updated: { interest_rate: '2026-11-15' } });
  importHistory(uid, { ...base, facts: [f('card1', 'purchase_rate', 23, '2026-12-02')] });
  assert.equal(find(uid, 'credit_cards', 'card1').interest_rate, 23);
});

test('facts: a rate the file already filled (file_rate) is not fought', () => {
  const uid = userFor('f4@test.local');
  importHistory(uid, base);
  const c = find(uid, 'credit_cards', 'card1');
  setRow(uid, 'credit_cards', { ...c, interest_rate: 19, file_rate: 19 });
  importHistory(uid, { ...base, facts: [f('card1', 'purchase_rate', 20, '2026-11-01')] });
  assert.equal(find(uid, 'credit_cards', 'card1').interest_rate, 20);
  setRow(uid, 'credit_cards', { ...find(uid, 'credit_cards', 'card1'), interest_rate: 15, file_rate: 19, fact_values: {} });
  importHistory(uid, { ...base, facts: [f('card1', 'purchase_rate', 25, '2026-12-01')] });
  assert.equal(find(uid, 'credit_cards', 'card1').interest_rate, 15);
});

test('facts: unknown fields are kept under ledger_facts; credit score goes to credit_scores', () => {
  const uid = userFor('f5@test.local');
  const facts = [f('chq', 'monthly_fee_waiver', 4000, '2026-11-01', { unit: '$', note: 'min balance' }), f('credit', 'credit_score', 728, '2024-04-16', { unit: null, note: 'Equifax latest' })];
  importHistory(uid, { ...base, facts });
  importHistory(uid, { ...base, facts });
  assert.deepEqual(find(uid, 'bank_accounts', 'chq').ledger_facts.monthly_fee_waiver, { value: 4000, unit: '$', source: 'raw/x.csv', date: '2026-11-01', note: 'min balance' });
  const s = rowsOf(uid, 'credit_scores');
  assert.equal(s.length, 1); assert.equal(s[0].score, 728); assert.equal(s[0].date, '2024-04-16'); assert.equal(s[0].bureau, 'Equifax'); assert.equal(s[0].source, 'ledger');
});

test('facts: the ledger push passes facts through', () => {
  const { differing } = require(path.join(here, '..', 'ledger-sync.js'));
  const out = differing({ accounts: [chq], lines: [{ id: 'l1', date: '2026-12-01', account: 'chq', description: 'X', amount: -1 }], facts: [f('chq', 'overdraft_limit', 1, '2026-11-01')] }, { accounts: [], lines: [] });
  assert.equal(out.facts.length, 1);
});

// Overdrafts from the ledger (2026-12-04, owner: "The over draft in tangerine see if it is visible too"): the ledger sends what each
// bank account's overdraft is (a sentence with its source), the limit a bank states, and the fee the bank publishes for using it.
test('facts: an overdraft marks the bank account, takes the published fee and shows its sentence', async () => {
  const uid = userFor('f-od@test.local');
  const said = 'Overdraft: yes, limit not known yet (overdraft fees on 2026-07-01, 2026-08-18).';
  importHistory(uid, { ...base, facts: [f('chq', 'overdraft', said, '2026-12-04', { unit: null, source: 'data/accounts.json overdraft note' }), f('chq', 'overdraft_use_fee', 5, '2026-12-04', { unit: '$' })] });
  const c = find(uid, 'bank_accounts', 'chq');
  assert.equal(c.allows_overdraft, true);
  assert.equal(c.overdraft_use_fee, 5);
  assert.equal(c.ledger_facts.overdraft.value, said);
  const lib = fs.mkdtempSync(path.join(tmp, 'lf-'));
  for (const n of fs.readdirSync(path.join(here, '..', '..', 'src', 'utils')).filter((x) => x.endsWith('.js'))) fs.writeFileSync(path.join(lib, n.replace('.js', '.mjs')), fs.readFileSync(path.join(here, '..', '..', 'src', 'utils', n), 'utf8').replace(/from '\.\/(\w+)'/g, "from './$1.mjs'"));
  const { ledgerFacts } = await import(path.join(lib, 'ledgerFacts.mjs'));
  assert.ok(ledgerFacts(c).includes(said), JSON.stringify(ledgerFacts(c)));
});

test('facts: an overdraft the owner turned off here stays off', () => {
  const uid = userFor('f-od2@test.local');
  importHistory(uid, base);
  const c = find(uid, 'bank_accounts', 'chq');
  setRow(uid, 'bank_accounts', { ...c, allows_overdraft: false, field_updated: { ...(c.field_updated || {}), allows_overdraft: '2026-12-05T10:00:00Z' } });
  importHistory(uid, { ...base, facts: [f('chq', 'overdraft', 'Overdraft limit $500.00 (statement, 2026-11-03).', '2026-11-03', { unit: null })] }, { replace: true, addNew: true });
  assert.equal(find(uid, 'bank_accounts', 'chq').allows_overdraft, false);
});
