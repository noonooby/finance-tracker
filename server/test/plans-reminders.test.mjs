// Plans and reminders: contribution room, what month end takes off, whole-day counts across a clock change, and reminder edges.
// No server is opened. Run: npm run test:scenarios
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const require = createRequire(import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-plans-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
for (const f of ['server.js', 'money.js', 'helpers.js', 'finance.js', 'spending.js', 'categoryRules.js', 'plans.js', 'room.js', 'issues.js', 'merchants.js', 'lines.js', 'cards.js', 'accounts.js', 'ledger.js']) {
  const src = fs.readFileSync(path.join(root, 'src', 'utils', f), 'utf8').replace(/from '\.\/(\w+)'/g, "from './$1.mjs'");
  fs.writeFileSync(path.join(tmp, f.replace('.js', '.mjs')), src);
}
const load = (f) => import(pathToFileURL(path.join(tmp, f)));
const F = await load('finance.mjs'), R = await load('room.mjs'), M = await load('money.mjs'), PL = await load('plans.mjs'), S = await load('spending.mjs');
const push = require(path.join(root, 'server', 'push.js'));
const TODAY = new Date(2026, 11, 3);

// ---------- contribution room ----------
test('room: trades inside a TFSA and a plan moved in are not money put in or taken out', () => {
  const inv = [{ id: 'a', kind: 'TFSA' }, { id: 'b', kind: 'TFSA' }];
  const tx = [
    { id: 1, type: 'transfer', date: '2026-03-01', amount: 500, transfer_to: 'investment', to_account_id: 'a', payment_method: 'bank_account', ledger_category: 'Transfer: TFSA contribution' },
    { id: 2, type: 'transfer', date: '2026-03-02', amount: 900, transfer_to: 'investment', to_account_id: 'a', payment_method: 'outside', ledger_category: 'Investment activity: Buy' },
    { id: 3, type: 'transfer', date: '2026-03-03', amount: 700, transfer_to: 'investment', to_account_id: 'b', payment_method: 'outside', ledger_category: 'Transfer: Registered plan moved in from Other Bank' },
    { id: 4, type: 'transfer', date: '2026-03-04', amount: 300, transfer_to: 'bank_account', payment_method: 'investment', payment_method_id: 'a', ledger_category: 'Investment activity: Sell' },
  ];
  assert.deepEqual(R.movements('TFSA', inv, tx).map((m) => m.amount), [500]);
});

test('room: a LIRA is its own kind, not RRSP room', async () => {
  const { importHistory, userFor, db } = (() => { process.env.DB_PATH = path.join(tmp, 'k.db'); process.env.NODE_ENV = 'development'; return require(path.join(root, 'server', 'server.js')); })();
  const uid = userFor('lira@test.local');
  importHistory(uid, { accounts: [{ key: 'l1', institution: 'Bank', name: 'LIRA 77', kind: 'investment', currency: 'CAD', balance: 10, balance_date: '2026-12-02' },
    { key: 'r1', institution: 'Bank', name: 'RRSP 88', kind: 'investment', currency: 'CAD', balance: 10, balance_date: '2026-12-02' }], lines: [] });
  const kinds = Object.fromEntries(db.prepare("SELECT data FROM rows WHERE tbl = 'investments' AND user_id = ?").all(uid).map((r) => JSON.parse(r.data)).map((a) => [a.external_key, a.kind]));
  assert.deepEqual(kinds, { l1: 'LIRA', r1: 'RRSP' });
  const { server } = require(path.join(root, 'server', 'server.js'));
  try { server.close(); } catch (e) { /* never listened */ }
});

// ---------- month end ----------
const base = { incomeSchedules: [], bills: [], transactions: [] };
test('month end: a loan, card statement and bill the ledger saw paid are taken off nothing', () => {
  const loans = [{ id: 'l', name: 'Car', balance: 5000, payment_amount: 400, next_payment_date: '2026-12-10', frequency: 'monthly', ledger_dues: [{ date: '2026-12-10', status: 'paid', paid: 400, paid_on: '2026-12-09' }] }];
  const creditCards = [{ id: 'c', name: 'Visa', balance: 900, due_date: '2026-12-15', statement_due: '2026-12-15', statement_balance: 800, statement_status: 'paid', statement_paid: 800 }];
  const bills = [{ id: 'b', name: 'Gym', key: 'gym', status: 'active', amount: 50, frequency: 'monthly', next_date: '2026-12-20', payment_method: 'bank_account', ledger_dues: [{ date: '2026-12-20', status: 'paid', paid: 50 }] }];
  const m = F.monthEnd({ ...base, liquid: 1000, loans, creditCards, bills }, TODAY);
  assert.equal(m.going, 0);
  const u = F.upcoming({ loans, creditCards, bills, transactions: [] }, TODAY, 30);
  assert.ok(u.filter((x) => x.kind === 'loan').every((x) => x.paid && !x.cash && x.amount === 0));
});

test('month end and the weeks ahead agree: estimated next statements and late unpaid dues count in both', () => {
  const creditCards = [
    { id: 'a', name: 'Paid then estimated', balance: 2000, due_date: '2026-12-05', statement_due: '2026-12-05', statement_status: 'paid', statement_balance: 1500, next_estimate: { due: '2026-12-28', amount: 1800, statement_date: '2026-12-02' } },
    { id: 'b', name: 'Self paid', balance: 1000, due_date: '2026-12-12', minimum_payment: 35 },
    { id: 'c', name: 'Late', balance: 700, due_date: '2026-11-28', minimum_payment: 25 },
  ];
  const m = F.monthEnd({ ...base, liquid: 5000, loans: [], creditCards }, TODAY);
  const u = F.upcoming({ creditCards, loans: [], bills: [] }, TODAY, 28).filter((x) => x.cash).reduce((s, x) => s + x.amount, 0);
  assert.equal(m.going, u);
  assert.equal(m.going, 1800 + 35 + 25);
  assert.equal(m.estimated, true);
});

test('month end: a loan charged to a credit card is not cash going out', () => {
  const loans = [{ id: 'l', name: 'Phone plan', balance: 900, payment_amount: 100, next_payment_date: '2026-12-10', frequency: 'monthly', connected_payment_source: 'credit_card' }];
  assert.equal(F.monthEnd({ ...base, liquid: 1000, loans, creditCards: [] }, TODAY).going, 0);
});

// ---------- whole days across the November clock change ----------
test('day counts: a 25-hour day (Nov 1, Toronto) does not push a count over its limit', () => {
  const was = process.env.TZ; process.env.TZ = 'America/Toronto';
  try {
    // Card due Nov 26 paid Nov 1 (25 days apart, 25.04 by the clock): still settles that bill.
    assert.equal(M.cardDueAfterPayment({ due_date: '2026-11-26' }, '2026-11-01', 100), '2026-12-26');
    // A bill recorded 4 days off, across the change.
    const bill = { key: 'gym', amount: 50, frequency: 'monthly' };
    assert.ok(S.billPaid(bill, [{ type: 'expense', description: 'Gym', date: '2026-11-04', amount: 50 }], '2026-10-31'));
    // Charges to check: a purchase 14 days back across the change is still recent.
    const tx = [1, 2, 3, 4].map((i) => ({ id: i, type: 'expense', description: 'Corner Shop', date: `2026-0${i}-05`, amount: 10 }))
      .concat([{ id: 9, type: 'expense', description: 'Corner Shop', date: '2026-11-03', amount: 200 }, { id: 10, type: 'expense', description: 'Corner Shop', date: '2026-11-03', amount: 200 }]);
    assert.ok(PL.chargesToCheck(tx, new Date(2026, 10, 17, 23, 30)).length > 0);
    // A bill due 3 days ago is still listed.
    const d = F.billDates([{ id: 'b', key: 'rent', status: 'active', amount: 5, frequency: 'monthly', next_date: '2026-11-01' }], [], new Date(2026, 10, 4, 23), '2026-11-30');
    assert.equal(d[0].date, '2026-11-01');
  } finally { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; }
});

// ---------- reminders ----------
const dueOn = (tables, day) => push.dueFor((t) => tables[t] || [], day, 'never');
test('reminders: last week\'s payment made 3 days late does not silence this week\'s weekly bill', () => {
  const bill = { id: 1, name: 'Weekly', key: 'weekly', status: 'active', amount: 20, frequency: 'weekly', next_date: '2026-12-03' };
  const tx = [{ type: 'expense', description: 'Weekly', date: '2026-11-29', amount: 20 }];
  assert.equal(dueOn({ bills: [bill], transactions: tx }, '2026-12-03').length, 1);
  assert.equal(dueOn({ bills: [bill], transactions: [{ ...tx[0], date: '2026-12-04' }] }, '2026-12-03').length, 0);
});

test('reminders: an unpaid card past its due date is nudged once, a paid one is not', () => {
  const card = { id: 'c', name: 'Visa', balance: 300, due_date: '2026-11-25', statement_due: '2026-11-25', statement_status: 'part', statement_left: 120, statement_balance: 300 };
  const a = dueOn({ credit_cards: [card] }, '2026-12-03').filter((x) => x.id.startsWith('check:card:'));
  assert.equal(a.length, 1);
  assert.equal(a[0].id, 'check:card:c:2026-11-25');
  assert.equal(dueOn({ credit_cards: [{ ...card, statement_status: 'paid' }] }, '2026-12-03').filter((x) => x.id.startsWith('check:')).length, 0);
  assert.equal(dueOn({ credit_cards: [card] }, '2027-02-01').filter((x) => x.id.startsWith('check:')).length, 0);
});
