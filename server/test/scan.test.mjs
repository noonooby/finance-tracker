// Scan reader rules: signs, bank file wording, one-to-one matching, old statements, proofs, dates. No server is opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

delete process.env.HOME_CURRENCY;
const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const reader = require(path.join(here, '..', 'reader.js'));
const csv = require(path.join(here, '..', 'csv.js'));

const ctxOf = (o = {}) => ({ bankAccounts: [{ id: 'b1', name: 'TD Chequing', last4: '1111', balance: 500 }], creditCards: [{ id: 'c1', name: 'TD Visa', last4: '4321', balance: 100 }],
  loans: [], transactions: [], today: '2026-11-25', ...o });
const tx = (o) => ({ status: 'active', type: 'expense', payment_method: 'credit_card', payment_method_id: 'c1', date: '2026-11-20', description: 'Coffee', amount: 4, ...o });

test('T-057 a balance read from a picture keeps its minus sign', () => {
  const p = reader.plan({ kind: 'balance', accounts: [{ name: 'TD Chequing', last4: '1111', type: 'chequing', balance: -120.5 }] }, ctxOf(), 's');
  assert.equal(p.balances[0].shown, -120.5);
  assert.equal(p.balances[0].differs, true);
  const s = reader.plan({ kind: 'statement', accounts: [{ name: 'TD Chequing', last4: '1111', type: 'chequing' }], statement: { last4: '1111', period_start: '2026-11-01', period_end: '2026-11-20', opening_balance: 50, closing_balance: -20 },
    lines: [{ date: '2026-11-05', merchant: 'Rent', amount: 70, direction: 'out' }] }, ctxOf(), 's');
  assert.equal(s.statement.closing_balance, -20);
  assert.equal(s.statement.check.adds_up, true);
});

test('T-058 bank files: payments and transfers are not read as spending or income; CR marks money in', () => {
  const card = csv.parse('Date,Description,Amount\n2026-11-02,PAYMENT - THANK YOU,500.00 CR\n2026-11-03,COFFEE SHOP,4.50 DR\n');
  assert.deepEqual(card.lines.map((l) => [l.type || null, l.direction]), [['card_payment', 'in'], [null, 'out']]);
  const chq = csv.parse('Date,Description,Amount\n2026-11-02,TD VISA PAYMENT,-300.00\n2026-11-03,INTERAC E-TRANSFER SENT,-40.00\n2026-11-04,GROCERY,-10.00\n');
  assert.deepEqual(chq.lines.map((l) => l.type || null), ['card_payment', 'transfer', null]);
});

test('T-059 matching what is saved is one to one', () => {
  const lines = [{ date: '2026-11-20', merchant: 'Coffee', amount: 4, direction: 'out' }, { date: '2026-11-20', merchant: 'Coffee', amount: 4, direction: 'out' }];
  const p = reader.plan({ kind: 'transactions', accounts: [{ name: 'TD Visa', last4: '4321', type: 'credit_card' }], lines }, ctxOf({ transactions: [tx({ id: 't1' })] }), 's');
  assert.deepEqual(p.lines.map((l) => l.action).sort(), ['already', 'record']);
  const pend = tx({ id: 'p1', description: 'Uber', amount: 18, pending: true });
  const q = reader.plan({ kind: 'transactions', accounts: [{ name: 'TD Visa', last4: '4321', type: 'credit_card' }], lines: [1, 2].map(() => ({ date: '2026-11-21', merchant: 'Uber', amount: 18, direction: 'out' })) }, ctxOf({ transactions: [pend] }), 's');
  assert.deepEqual(q.lines.map((l) => l.action).sort(), ['mark_posted', 'record']);
});

test('T-060 lines older than the default window are matched to what the app has', () => {
  const old = tx({ id: 'o1', date: '2026-05-01', description: 'Coffee' });
  const ctx = ctxOf({ transactions: [], loadTxns: (from) => (from <= '2026-05-01' ? [old] : []) });
  const p = reader.plan({ kind: 'transactions', accounts: [{ name: 'TD Visa', last4: '4321', type: 'credit_card' }], lines: [{ date: '2026-05-01', merchant: 'Coffee', amount: 4, direction: 'out' }] }, ctx, 's');
  assert.equal(p.lines[0].action, 'already');
});

test('T-067 the running-balance proof: direction by fit on one day, never guessed on a tie', () => {
  const read = (lines, accounts = [{ name: 'TD Chequing', last4: '1111', type: 'chequing' }]) => reader.tidy({ kind: 'transactions', accounts, lines }, '2026-11-25').lines;
  const day = '2026-11-20';
  const oldestFirst = read([{ date: day, merchant: 'A', amount: 10, direction: 'out', balance_after: 90 }, { date: day, merchant: 'B', amount: 5, direction: 'in', balance_after: 95 }, { date: day, merchant: 'C', amount: 20, direction: 'out', balance_after: 75 }]);
  assert.deepEqual(oldestFirst.map((l) => [l.direction, !!l._proved]), [['out', false], ['in', true], ['out', true]]);
  const tie = read([{ date: day, merchant: 'A', amount: 10, direction: 'out', balance_after: 90 }, { date: day, merchant: 'B', amount: 10, direction: 'in', balance_after: 100 }]);
  assert.ok(tie.every((l) => !l._proved));
  const card = read([{ date: day, merchant: 'A', amount: 10, direction: 'out', balance_after: 90 }, { date: '2026-11-19', merchant: 'B', amount: 5, direction: 'in', balance_after: 95 }], [{ name: 'Visa', type: 'credit_card' }]);
  assert.ok(card.every((l) => !l._proved));
});

test('T-068 the statement add-up counts only the statement account', () => {
  const p = reader.plan({ kind: 'statement', accounts: [{ name: 'TD Chequing', last4: '1111', type: 'chequing' }, { name: 'TD Visa', last4: '4321', type: 'credit_card' }],
    statement: { last4: '1111', period_start: '2026-11-01', period_end: '2026-11-20', opening_balance: 100, closing_balance: 90 },
    lines: [{ date: '2026-11-05', merchant: 'Rent', amount: 10, direction: 'out', last4: '1111' }, { date: '2026-11-06', merchant: 'Shop', amount: 33, direction: 'out', last4: '4321' }] }, ctxOf(), 's');
  assert.equal(p.statement.check.adds_up, true);
  assert.equal(p.statement.check.lines, 1);
});

test('T-069 / T-072 a day without its year: due dates look forward, purchases look back, impossible days are refused', () => {
  const t = reader.tidy({ accounts: [{ name: 'Visa', type: 'credit_card', due_date: 'Dec 15' }], lines: [{ date: 'Dec 28', merchant: 'a', amount: 1 }, { date: 'Jan 6', merchant: 'b', amount: 1 }, { date: 'Feb 30', merchant: 'c', amount: 1 }] }, '2026-01-05');
  assert.equal(t.accounts[0].due_date, '2026-12-15');
  assert.deepEqual(t.lines.map((l) => l.date), ['2025-12-28', '2025-01-06', null]);
  assert.equal(reader.day('Jan 2', '2026-01-05', true), '2027-01-02');
});

test('T-071 amount strings', () => {
  assert.deepEqual(['1.234,56', '1,23', '(45.10)', '45.10-', '1,00,000.50', '12 345,6', '3 of 12', 1e12, 'Infinity', 0].map(reader.money), [1234.56, 1.23, -45.1, -45.1, 100000.5, 12345.6, null, null, null, 0]);
});

test('T-073 a pending line is replaced only when exactly one fits', () => {
  const lines = [{ date: '2026-11-21', merchant: 'Diner', amount: 24, direction: 'out' }];
  const acc = [{ name: 'TD Visa', last4: '4321', type: 'credit_card' }];
  const two = reader.plan({ kind: 'transactions', accounts: acc, lines }, ctxOf({ transactions: [tx({ id: 'a', description: 'Diner', amount: 20, pending: true }), tx({ id: 'b', description: 'Diner', amount: 25, pending: true })] }), 's');
  assert.equal(two.lines[0].replaces_id, undefined);
  const far = reader.plan({ kind: 'transactions', accounts: acc, lines: [{ ...lines[0], amount: 40 }] }, ctxOf({ transactions: [tx({ id: 'a', description: 'Diner', amount: 20, pending: true })] }), 's');
  assert.equal(far.lines[0].replaces_id, undefined);
});
