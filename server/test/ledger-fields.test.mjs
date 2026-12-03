// Ledger fields the import used to drop: rates, limit source, rupee originals, loan dates, income by account key.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-ledgerfields-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.NODE_ENV = 'development';
const require = createRequire(import.meta.url);
const S = require(path.join(root, 'server', 'server.js'));
const { plan } = require(path.join(root, 'server', 'history.js'));
test.after(() => { try { S.server.close(); } catch (e) { /* never listened */ } fs.rmSync(tmp, { recursive: true, force: true }); });
const rows = (uid, tbl) => S.db.prepare('SELECT data FROM rows WHERE tbl = ? AND user_id = ?').all(tbl, uid).map((r) => JSON.parse(r.data));
const acc = (o) => ({ institution: 'B', currency: 'CAD', balance: 100, balance_date: '2026-12-01', ...o });

const file = () => ({ lines: [], accounts: [
  acc({ key: 'f-chq', name: 'Chq', kind: 'chequing', rate: 0.5, confirmed_date: '2026-12-01' }),
  acc({ key: 'f-card', name: 'Card', kind: 'credit_card', credit_limit: 5000, limit_source: 'statement', rate: 19.99 }),
  acc({ key: 'f-loan', name: 'Loan', kind: 'loan', rate: 6.5, original_principal: 20000, matures: '2030-01-01', opened: '2025-01-01' }),
  acc({ key: 'f-inr', name: 'Bank (India)', kind: 'savings', currency: 'INR', region: 'india', original_balance: 7000, original_currency: 'INR', rate_date: '2026-12-02', balance_read_date: '2026-12-02' }),
], schedule_note: 'Pay days with autopay flags' });

test('plan carries the ledger fields into the account rows', () => {
  const p = plan(file(), 'uidfields1', new Map());
  const v = Object.fromEntries(p.accounts.map((a) => [a.key, a.values]));
  assert.equal(v['f-chq'].interest_rate, 0.5); assert.equal(v['f-chq'].file_rate, 0.5); assert.equal(v['f-chq'].confirmed_date, '2026-12-01');
  assert.equal(v['f-card'].limit_source, 'statement');
  assert.equal(v['f-loan'].file_rate, 6.5); assert.equal(v['f-loan'].original_principal, 20000);
  assert.equal(v['f-loan'].matures, '2030-01-01'); assert.equal(v['f-loan'].opened, '2025-01-01');
  assert.equal(v['f-inr'].original_balance, 7000); assert.equal(v['f-inr'].original_currency, 'INR');
  assert.equal(v['f-inr'].rate_date, '2026-12-02'); assert.equal(v['f-inr'].balance_read_date, '2026-12-02');
});

test('import keeps a rate typed here and follows the ledger otherwise', () => {
  const uid = S.userFor('lf1@test.local');
  S.importHistory(uid, file(), { replace: true });
  const get = (k) => rows(uid, k === 'f-chq' ? 'bank_accounts' : k === 'f-loan' ? 'loans' : 'credit_cards').find((r) => r.external_key === k);
  assert.equal(get('f-chq').interest_rate, 0.5);
  // the ledger changes: follows it
  const f2 = file(); f2.accounts[0].rate = 0.75; f2.accounts[2].rate = 7; f2.accounts[2].matures = '2031-01-01';
  S.importHistory(uid, f2, { replace: true });
  assert.equal(get('f-chq').interest_rate, 0.75); assert.equal(get('f-loan').interest_rate, 7); assert.equal(get('f-loan').matures, '2031-01-01');
  // typed by hand: stays
  S.db.prepare("UPDATE rows SET data = json_set(data, '$.interest_rate', 3.3) WHERE tbl = 'loans' AND user_id = ?").run(uid);
  const f3 = file(); f3.accounts[2].rate = 8;
  S.importHistory(uid, f3, { replace: true });
  assert.equal(get('f-loan').interest_rate, 3.3); assert.equal(get('f-loan').file_rate, 8);
});

test('income schedule that names its account by key is imported', () => {
  const f = file();
  f.schedules = [{ id: 'pay1', name: 'Pay', kind: 'income', payee: 'Employer', amount: 1000, every: 'biweekly', next: '2026-12-10', pay_accounts: { 'f-chq': 1000 } },
    { id: 'pay2', name: 'Pay2', kind: 'income', payee: 'Other', amount: 500, every: 'monthly', next: '2026-12-11', pay_account: 'f-chq' }];
  const p = plan(f, 'uidfields2', new Map());
  assert.equal(p.pay.length, 2, JSON.stringify(p.problems));
  assert.equal(p.pay[0].deposit_account_id, p.accounts.find((a) => a.key === 'f-chq').id);
});

test('a schedule with no usable amount is named in the problems, not dropped silently', () => {
  const f = file();
  f.schedules = [{ id: 'fee0', name: 'Odd fee', kind: 'fee', amount: 0, every: 'monthly', next: '2026-12-10' }];
  const p = plan(f, 'uidfields3', new Map());
  assert.ok(p.problems.some((x) => /fee0/.test(x)));
});

test('ledger: a plan with a planned amount and nothing required is a planned bill, not a due one', () => {
  const p = plan({ accounts: [{ key: 'flex-1', institution: 'Flexiti', name: 'Flexiti 1', kind: 'loan', currency: 'CAD', balance: 4364.04, balance_date: '2026-12-02' }], lines: [],
    schedules: [{ id: 'flexiti-1', kind: 'bnpl', name: 'Flexiti plan', payee: 'Flexiti', account: 'flex-1', amount: 485, amount_kind: 'planned', required: 0, every: 'monthly', next: '2026-12-09', until: '2027-08-09' }] }, 'u1');
  const b = p.bills.find((x) => x.name === 'Flexiti plan');
  assert.ok(b, p.problems.join('; '));
  assert.equal(b.planned, true);
  assert.match(b.notes, /Planned/);
});

test('ledger: a bill already here becomes planned when the file marks it so', () => {
  const uid = S.userFor('planned-upd@test.local');
  const f = (kind) => ({ accounts: [{ key: 'flex-2', institution: 'Flexiti', name: 'Flexiti 2', kind: 'loan', currency: 'CAD', balance: 900, balance_date: '2026-12-02' }], lines: [],
    schedules: [{ id: 'flexiti-2', kind: 'bnpl', name: 'Flexiti two', payee: 'Flexiti', account: 'flex-2', amount: 100, amount_kind: kind, required: 0, every: 'monthly', next: '2026-12-09' }] });
  S.importHistory(uid, f('fixed'));
  S.importHistory(uid, f('planned'));
  const b = S.db.prepare("SELECT data FROM rows WHERE tbl = 'bills' AND user_id = ?").all(uid).map((r) => JSON.parse(r.data)).find((x) => x.name === 'Flexiti two');
  assert.equal(b.planned, true);
});
test('ledger: an account with lines follows a newer balance day from the file, unless a line was entered here after its balance', () => {
  const uid = S.userFor('lined-newer@test.local');
  const acct = (balance, day) => ({ key: 'ln-chq', institution: 'Bank', name: 'Lined chequing', kind: 'chequing', currency: 'CAD', balance, balance_date: day });
  const l1 = { id: 'ln1', date: '2026-11-20', account: 'ln-chq', description: 'SHOP', amount: -10, currency: 'CAD', category: 'Groceries' };
  const l2 = { id: 'ln2', date: '2026-11-30', account: 'ln-chq', description: 'SHOP 2', amount: -5, currency: 'CAD', category: 'Groceries' };
  S.importHistory(uid, { accounts: [acct(100, '2026-11-27')], lines: [l1] });
  S.importHistory(uid, { accounts: [acct(95, '2026-12-01')], lines: [l1, l2] }, { replace: true, addNew: true });
  const get = () => S.db.prepare("SELECT data FROM rows WHERE tbl = 'bank_accounts' AND user_id = ?").all(uid).map((r) => JSON.parse(r.data)).find((x) => x.external_key === 'ln-chq');
  assert.equal(Number(get().balance), 95);
  assert.equal(get().balance_as_of, '2026-12-01');
  // a purchase entered here after that day: the next newer file balance does not overwrite it
  S.insertRow(uid, 'transactions', { type: 'expense', amount: 7, date: '2026-12-02', description: 'typed here', payment_method: 'bank_account', payment_method_id: get().id, status: 'active' });
  S.importHistory(uid, { accounts: [acct(80, '2026-12-03')], lines: [l1, l2] }, { replace: true, addNew: true });
  assert.equal(Number(get().balance), 95);
});
