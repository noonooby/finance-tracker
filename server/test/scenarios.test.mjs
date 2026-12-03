// Personal finance scenarios, run against a throwaway database through the same code the app uses
// (src/utils/money.js and src/utils/server.js talking to server/server.js). No Google, no Gemini: the screenshot
// reader is given a fixed reading. Run: npm run test:scenarios
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-test-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.NODE_ENV = 'development';
process.env.DEV_USER = 'scenario@test.local';
process.env.READER_STUB = path.join(tmp, 'reading.json');
delete process.env.GEMINI_API_KEY;
delete process.env.ALLOWED_EMAILS;
process.env.FX_STUB = '1.4';
process.env.PUSH_STUB = '1';
process.env.GEMINI_CHECK_STUB = 'GOODKEY_abcdefghijklmnopqrstuvwxyz';

const require = createRequire(import.meta.url);
const { server } = require(path.join(root, 'server', 'server.js'));
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;

// The browser code, loaded as-is in a module copy, with fetch pointed at the test server.
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const realFetch = globalThis.fetch;
globalThis.fetch = (u, o) => realFetch(String(u).startsWith('/') ? base + u : u, o);
const lib = path.join(tmp, 'lib'); fs.mkdirSync(lib);
for (const f of ['server.js', 'money.js', 'helpers.js', 'finance.js', 'spending.js', 'categoryRules.js', 'plans.js', 'room.js', 'issues.js', 'merchants.js', 'lines.js', 'cards.js', 'accounts.js', 'ledger.js']) {
  const src = fs.readFileSync(path.join(root, 'src', 'utils', f), 'utf8').replace(/from '\.\/(\w+)'/g, "from './$1.mjs'");
  fs.writeFileSync(path.join(lib, f.replace('.js', '.mjs')), src);
}
const { server: client, api } = await import(pathToFileURL(path.join(lib, 'server.mjs')));
const M = await import(pathToFileURL(path.join(lib, 'money.mjs')));
const F = await import(pathToFileURL(path.join(lib, 'finance.mjs')));
const S = await import(pathToFileURL(path.join(lib, 'spending.mjs')));
const P = await import(pathToFileURL(path.join(lib, 'plans.mjs')));
const R = await import(pathToFileURL(path.join(lib, 'room.mjs')));
const I = await import(pathToFileURL(path.join(lib, 'issues.mjs')));
const K = await import(pathToFileURL(path.join(lib, 'merchants.mjs')));
const CR = await import(pathToFileURL(path.join(lib, 'categoryRules.mjs')));
await client.auth.devSignIn();

const db = client;
const get = async (t, id) => (await db.from(t).select('*').eq('id', id).single()).data;
let cashAcct;
const cash = async () => Number((await get('bank_accounts', cashAcct.id)).balance);
const CASH = () => `bank_account:${cashAcct.id}`;
async function accounts() {
  const [b, c, l] = await Promise.all(['bank_accounts', 'credit_cards', 'loans'].map((t) => db.from(t).select('*')));
  return { bankAccounts: b.data, creditCards: c.data, loans: l.data };
}
const add = async (t, v) => (await db.from(t).insert(v).select().single()).data;

let chq, sav, card, gift, loan;
test('setup: accounts with opening balances', async () => {
  chq = await add('bank_accounts', { name: 'Chequing', balance: 1000, allows_overdraft: true, overdraft_limit: 200, is_primary: true });
  sav = await add('bank_accounts', { name: 'Savings', balance: 5000, allows_overdraft: false });
  card = await add('credit_cards', { name: 'Visa', balance: 0, credit_limit: 3000, last4: '4321' });
  gift = await add('credit_cards', { name: 'Coffee gift card', balance: 25, is_gift_card: true });
  cashAcct = await add('bank_accounts', { name: 'Cash', account_type: 'cash', balance: 0 });
  loan = await add('loans', { name: 'Car loan', balance: 8000, payment_amount: 400, frequency: 'monthly', next_payment_date: '2026-11-01' });
  await M.recordAdjustment({ target: CASH(), newBalance: 60, current: 0, date: '2026-11-01' }, await accounts());
  assert.equal(await cash(), 60);
});

test('expense from a bank account lowers it once; amounts add up in cents', async () => {
  const a = await accounts();
  await M.recordExpense({ amount: 0.1, source: `bank_account:${chq.id}`, date: '2026-11-02', description: 'Gum' }, a);
  await M.recordExpense({ amount: 0.2, source: `bank_account:${chq.id}`, date: '2026-11-02', description: 'Gum' }, a);
  assert.equal((await get('bank_accounts', chq.id)).balance, 999.7);
});

test('card purchase raises what is owed; card payment from bank lowers both', async () => {
  let a = await accounts();
  await M.recordExpense({ amount: 120.55, source: `credit_card:${card.id}`, date: '2026-11-03', description: 'Groceries' }, a);
  assert.equal((await get('credit_cards', card.id)).balance, 120.55);
  a = await accounts();
  await M.recordCardPayment({ cardId: card.id, amount: 100, source: `bank_account:${chq.id}`, date: '2026-11-04' }, a);
  assert.equal((await get('credit_cards', card.id)).balance, 20.55);
  assert.equal((await get('bank_accounts', chq.id)).balance, 899.7);
});

test('overpaying a card leaves a credit on the card', async () => {
  await M.recordCardPayment({ cardId: card.id, amount: 30.55, source: `bank_account:${chq.id}`, date: '2026-11-05' }, await accounts());
  assert.equal((await get('credit_cards', card.id)).balance, -10);
});

test('refund to a card lowers what is owed', async () => {
  await M.recordRefund({ amount: 5, target: `credit_card:${card.id}`, date: '2026-11-05', description: 'Returned item' }, await accounts());
  assert.equal((await get('credit_cards', card.id)).balance, -15);
});

test('gift card cannot be spent below zero; nothing is saved when refused', async () => {
  const before = (await db.from('transactions').select('*')).data.length;
  await assert.rejects(M.recordExpense({ amount: 30, source: `credit_card:${gift.id}`, date: '2026-11-06', description: 'Coffee' }, await accounts()), /more than (that|it can pay)|overdraft limit/);
  assert.equal((await get('credit_cards', gift.id)).balance, 25);
  assert.equal((await db.from('transactions').select('*')).data.length, before);
});

test('overdraft: allowed up to the limit, refused past it', async () => {
  const a = await accounts();
  await M.recordExpense({ amount: 1000, source: `bank_account:${chq.id}`, date: '2026-11-06', description: 'Rent' }, a); // 869.15 -> -130.85
  assert.equal((await get('bank_accounts', chq.id)).balance, -130.85);
  await assert.rejects(M.recordExpense({ amount: 100, source: `bank_account:${chq.id}`, date: '2026-11-06', description: 'Too much' }, a), /more than (that|it can pay)|overdraft limit/);
  assert.equal((await get('bank_accounts', chq.id)).balance, -130.85);
});

test('savings without overdraft refuses going below zero', async () => {
  await assert.rejects(M.recordExpense({ amount: 6000, source: `bank_account:${sav.id}`, date: '2026-11-06' }, await accounts()), /more than (that|it can pay)|overdraft limit/);
});

test('cash: spend, cannot go below zero', async () => {
  const a = await accounts();
  await M.recordExpense({ amount: 15, source: CASH(), date: '2026-11-07', description: 'Lunch' }, a);
  assert.equal(await cash(), 45);
  await assert.rejects(M.recordExpense({ amount: 50, source: CASH(), date: '2026-11-07' }, a), /more than (that|it can pay)|overdraft limit/);
  // The server keeps cash at zero or more even when the request carries no limit.
  await assert.rejects(api('/api/money', { legs: [{ table: 'bank_accounts', id: cashAcct.id, delta: -500 }], rows: [{ table: 'transactions', values: { type: 'expense', amount: 500, description: 'Too much' } }] }), /more than (that|it can pay)|overdraft limit/);
  // The old cash setting is gone as a way to move money.
  assert.throws(() => M.parseSource('cash_in_hand'), /Cash is an account now/);
});

test('income into a bank account, and the same scheduled occurrence twice deposits once', async () => {
  const a = await accounts();
  const step = { amount: 2500, target: `bank_account:${chq.id}`, date: '2026-11-15', source_name: 'Salary', key: 'income-schedule:s1:2026-11-15' };
  const [r1, r2] = await Promise.all([M.recordIncome(step, a), M.recordIncome(step, a)]); // two tabs at once
  assert.equal((await get('bank_accounts', chq.id)).balance, 2369.15);
  assert.equal([r1, r2].filter((r) => r.repeated).length, 1);
});

test('transfer between accounts moves both sides together', async () => {
  await M.recordTransfer({ amount: 300, from: `bank_account:${chq.id}`, to: `bank_account:${sav.id}`, date: '2026-11-16' }, await accounts());
  assert.equal((await get('bank_accounts', chq.id)).balance, 2069.15);
  assert.equal((await get('bank_accounts', sav.id)).balance, 5300);
  await assert.rejects(M.recordTransfer({ amount: 1, from: `bank_account:${sav.id}`, to: `bank_account:${sav.id}` }, await accounts()), /two different/);
});

test('loan payment lowers the loan; paying more than owed is refused', async () => {
  const a = await accounts();
  await M.recordLoanPayment({ loanId: loan.id, amount: 400, source: `bank_account:${sav.id}`, date: '2026-11-17' }, a);
  assert.equal((await get('loans', loan.id)).balance, 7600);
  await assert.rejects(M.recordLoanPayment({ loanId: loan.id, amount: 9000, source: `bank_account:${sav.id}`, date: '2026-11-17' }, a), /more than (that|it can pay)|overdraft limit/);
  assert.equal((await get('bank_accounts', sav.id)).balance, 4900);
});

test('undo puts money back on the original account, not the primary one, and is safe to repeat', async () => {
  const r = await M.recordIncome({ amount: 50, target: `bank_account:${sav.id}`, date: '2026-11-18', source_name: 'Side job' }, await accounts());
  assert.equal((await get('bank_accounts', sav.id)).balance, 4950);
  await M.reverseTransaction(r.transaction.id);
  await M.reverseTransaction(r.transaction.id);
  assert.equal((await get('bank_accounts', sav.id)).balance, 4900);
  assert.equal((await get('bank_accounts', chq.id)).balance, 2069.15);
  assert.equal((await get('transactions', r.transaction.id)).status, 'undone');
});

test('undo of a payment that took an account into overdraft is not clamped at zero', async () => {
  const before = (await get('bank_accounts', chq.id)).balance;
  const r = await M.recordExpense({ amount: 2200, source: `bank_account:${chq.id}`, date: '2026-11-18' }, await accounts());
  assert.equal((await get('bank_accounts', chq.id)).balance, -130.85);
  await M.reverseTransaction(r.transaction.id);
  assert.equal((await get('bank_accounts', chq.id)).balance, before);
});

test('editing an amount reverses the old one and records the new one in one step', async () => {
  const a = await accounts();
  const r = await M.recordExpense({ amount: 40, source: `bank_account:${sav.id}`, date: '2026-11-19', description: 'Dinner' }, a);
  await M.replaceTransaction(r.transaction.id, () => M.recordExpense({ amount: 45, source: `bank_account:${sav.id}`, date: '2026-11-19', description: 'Dinner' }, a));
  assert.equal((await get('bank_accounts', sav.id)).balance, 4855);
  // A refused edit leaves the old transaction in place.
  const r2 = await M.recordExpense({ amount: 10, source: CASH(), date: '2026-11-19' }, a);
  await assert.rejects(M.replaceTransaction(r2.transaction.id, () => M.recordExpense({ amount: 999, source: CASH(), date: '2026-11-19' }, a)));
  assert.equal((await get('transactions', r2.transaction.id)).status, 'active');
  assert.equal(await cash(), 35);
});

test('a transaction that moved money cannot be deleted without undoing it', async () => {
  const r = await M.recordExpense({ amount: 1, source: CASH(), date: '2026-11-19' }, await accounts());
  const { error } = await db.from('transactions').delete().eq('id', r.transaction.id);
  assert.match(error.message, /Undo this transaction first/);
});

test('users cannot see or change each other\'s rows', async () => {
  const { token } = await api('/api/dev-login', { email: 'someone.else@test.local' });
  const as = (body, url = '/api/db') => realFetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
  assert.equal((await as({ table: 'bank_accounts', action: 'select' })).data.length, 0);
  assert.equal((await as({ table: 'bank_accounts', action: 'update', filters: [['id', 'eq', chq.id]], values: { balance: 0 } })).data.length, 0);
  assert.equal((await as({ legs: [{ table: 'bank_accounts', id: chq.id, delta: -100 }] }, '/api/money')).status, 404);
  assert.equal((await as({ table: 'bank_accounts', action: 'insert', values: { id: chq.id, name: 'x' } })).status, 409);
  assert.equal((await as({ table: 'users', action: 'select' })).status, 400);
  const anon = await realFetch(base + '/api/db', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ table: 'bank_accounts', action: 'select' }) });
  assert.equal(anon.status, 401);
  assert.equal((await get('bank_accounts', chq.id)).balance, 2069.15);
});

test('screenshot: lines matched by card number, repeats in one shot kept, overlap with an earlier shot not double counted', async () => {
  const reading = {
    kind: 'transactions',
    accounts: [{ name: 'VISA', last4: '4321', type: 'credit_card', balance: 33.5 }],
    lines: [
      { date: '2026-11-20', merchant: 'Tim Hortons', amount: 2.5, direction: 'out', pending: false, last4: '4321' },
      { date: '2026-11-20', merchant: 'Tim Hortons', amount: 2.5, direction: 'out', pending: false, last4: '4321' },
      { date: '2026-11-20', merchant: 'Uber', amount: 18, direction: 'out', pending: true, last4: '4321' },
    ],
  };
  fs.writeFileSync(process.env.READER_STUB, JSON.stringify(reading));
  const p = await api('/api/read-screenshot', { image: 'aGVsbG8=', mime: 'image/png' });
  assert.equal(p.lines.length, 3);
  assert.ok(p.lines.every((l) => l.account && String(l.account.id) === String(card.id)));
  assert.notEqual(p.lines[0].key, p.lines[1].key);
  const record = async (lines) => {
    for (const l of lines.filter((x) => x.action === 'record')) {
      await M.recordExpense({ amount: l.amount, source: `credit_card:${l.account.id}`, date: l.date, description: l.merchant, key: l.key, extra: { pending: l.pending } }, await accounts());
    }
  };
  await record(p.lines);
  const owed = (await get('credit_cards', card.id)).balance;
  assert.equal(owed, -15 + 23);
  // The next screenshot overlaps: same two coffees, and the Uber line has posted two days later.
  reading.lines[2] = { date: '2026-11-22', merchant: 'Uber', amount: 18, direction: 'out', pending: false, last4: '4321' };
  reading.lines.push({ date: '2026-11-22', merchant: 'Pharmacy', amount: 12, direction: 'out', pending: false, last4: '4321' });
  fs.writeFileSync(process.env.READER_STUB, JSON.stringify(reading));
  const p2 = await api('/api/read-screenshot', { image: 'aGVsbG8y', mime: 'image/png' });
  assert.equal(p2.lines.find((l) => l.merchant === 'Uber').action, 'mark_posted');
  await record(p2.lines); // the coffees come back with the same keys: once-only
  assert.equal((await get('credit_cards', card.id)).balance, owed + 12);
  // The card's balance on the screenshot differs from the app's: offered as a correction.
  assert.equal(p2.balances.length, 1);
});

test('screenshot without a Gemini key says so plainly', async () => {
  const saved = process.env.READER_STUB; delete process.env.READER_STUB;
  await assert.rejects(api('/api/read-screenshot', { image: 'aGVsbG8=', mime: 'image/png' }), /not set up/);
  process.env.READER_STUB = saved;
  await assert.rejects(api('/api/read-screenshot', { image: 'aGVsbG8=', mime: 'application/zip' }), /statement PDF/);
});


test('loan interest is taken once: an extra payment soon after pays only for the days in between, and undo puts the day back', async () => {
  const loan = await add('loans', { name: 'Once', loan_type: 'mortgage', balance: 400000, interest_rate: 4.1, frequency: 'monthly', payment_amount: 2100 });
  const bank = await add('bank_accounts', { name: 'Once bank', balance: 10000 });
  const src = `bank_account:${bank.id}`;
  const first = await M.recordLoanPayment({ loanId: loan.id, amount: 2100, source: src, date: '2026-11-26' }, await accounts());
  assert.ok(first.transaction.interest_amount > 1300);
  const owed = (await get('loans', loan.id)).balance;
  // The same day: no days have passed, so all of it lowers what is owed.
  const extra = await M.recordLoanPayment({ loanId: loan.id, amount: 50, source: src, date: '2026-11-26' }, await accounts());
  assert.equal(extra.transaction.interest_amount, 0);
  assert.equal(extra.transaction.principal_amount, 50);
  assert.equal((await get('loans', loan.id)).balance, Math.round((owed - 50) * 100) / 100);
  // Half a period later: about half a period's interest.
  const half = await M.recordLoanPayment({ loanId: loan.id, amount: 2100, source: src, date: '2026-12-11' }, await accounts());
  assert.ok(half.transaction.interest_amount > 600 && half.transaction.interest_amount < 720, 'half: ' + half.transaction.interest_amount);
  assert.equal((await get('loans', loan.id)).interest_paid_to, '2026-12-11');
  // Undoing it puts the day back, so recording it again costs the same.
  await M.reverseTransaction(half.transaction.id);
  assert.equal((await get('loans', loan.id)).interest_paid_to, '2026-11-26');
  const again = await M.recordLoanPayment({ loanId: loan.id, amount: 2100, source: src, date: '2026-12-11' }, await accounts());
  assert.equal(again.transaction.interest_amount, half.transaction.interest_amount);
  // A full period on: the whole period's interest.
  const full = await M.recordLoanPayment({ loanId: loan.id, amount: 2100, source: src, date: '2027-01-11' }, await accounts());
  assert.ok(full.transaction.interest_amount > 1300);
  await db.from('loans').delete().eq('id', loan.id);
  await db.from('bank_accounts').delete().eq('id', bank.id);
});

test('mortgage: semi-annual compounding, each payment splits into interest and principal, undo puts back only what moved', async () => {
  // 400,000 at 5% compounded twice a year, paid monthly: monthly rate (1.025)^(1/6)-1 = 0.4123915%
  const mtg = await add('loans', { name: 'Mortgage', loan_type: 'mortgage', balance: 400000, interest_rate: 5, frequency: 'monthly', payment_amount: 2326.38, next_payment_date: '2026-12-01' });
  const rate = F.periodicRate(mtg);
  assert.ok(Math.abs(rate - 0.004123915) < 1e-8);
  const big = await add('bank_accounts', { name: 'Joint', balance: 10000 });
  const r = await M.recordLoanPayment({ loanId: mtg.id, amount: 2326.38, source: `bank_account:${big.id}`, date: '2026-12-01' }, await accounts());
  assert.equal(r.transaction.interest_amount, 1649.57);
  assert.equal(r.transaction.principal_amount, 676.81);
  assert.equal((await get('loans', mtg.id)).balance, 399323.19);
  assert.equal((await get('bank_accounts', big.id)).balance, 7673.62);
  await M.reverseTransaction(r.transaction.id);
  assert.equal((await get('loans', mtg.id)).balance, 400000);
  assert.equal((await get('bank_accounts', big.id)).balance, 10000);
  // That payment pays the mortgage off in about 25 years.
  const plan = F.amortize({ ...mtg, balance: 400000 });
  assert.ok(plan.rows.length >= 299 && plan.rows.length <= 301, 'payments: ' + plan.rows.length);
  assert.equal(plan.neverPaysOff, false);
  // A payment smaller than the interest never pays off; the plan says so.
  assert.equal(F.amortize({ ...mtg, payment_amount: 1000 }).neverPaysOff, true);
});

test('a loan without a rate: the whole payment lowers the balance', async () => {
  assert.equal(F.periodicRate(loan), 0);
});

test('investments: contributions move money, market value is a dated snapshot with history', async () => {
  const T = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
  const tfsa = await add('investments', { name: 'TFSA', kind: 'tfsa', balance: 20000, balance_as_of: '2026-10-01' });
  assert.equal(tfsa.balance_as_of, '2026-10-01');
  await M.recordTransfer({ amount: 500, from: `bank_account:${sav.id}`, to: `investment:${tfsa.id}`, date: '2026-11-20' }, await accounts());
  assert.equal((await get('investments', tfsa.id)).balance, 20500);
  // The market moved: the user states the new value from the broker app.
  await db.from('investments').update({ balance: 21234.56, balance_as_of: T }).eq('id', tfsa.id);
  const pts = (await db.from('balance_points').select('*').eq('account_id', tfsa.id).order('date')).data;
  // One point per day, the day's last figure wins: the October opening value, then today's stated value.
  assert.deepEqual(pts.map((p) => [p.date, p.value]), [['2026-10-01', 20000], [T, 21234.56]]);
  const { error } = await db.from('balance_points').insert({ account_id: 'x', value: 1 });
  assert.match(error.message, /kept by the server/);
});

test('where you stand: net worth, mortgage apart from other debt, out-of-date figures flagged', async () => {
  await add('assets', { name: 'House', kind: 'property', balance: 650000, balance_as_of: '2026-06-01' });
  const a = await accounts();
  const [inv, as] = await Promise.all(['investments', 'assets'].map((t) => db.from(t).select('*')));
  const p = F.position({ ...a, investments: inv.data, assets: as.data }, new Date(2026, 10, 21));
  const owed = a.loans.reduce((s, l) => s + l.balance, 0) + a.creditCards.filter((c) => !c.is_gift_card && c.balance > 0).reduce((s, c) => s + c.balance, 0)
    + a.bankAccounts.filter((b) => b.balance < 0).reduce((s, b) => s - b.balance, 0);
  assert.equal(Math.round(p.totalOwe * 100), Math.round(owed * 100));
  assert.equal(p.netWorth, Math.round((p.totalHave - p.totalOwe) * 100) / 100);
  assert.equal(p.mortgage, 400000);
  assert.equal(p.debtExcludingMortgage, Math.round((p.totalOwe - 400000) * 100) / 100);
  assert.ok(p.stale.some((x) => x.name === 'House'), 'the house value from June is out of date');
  assert.ok(!p.stale.some((x) => x.name === 'TFSA'), 'the TFSA was updated today');
  assert.equal(p.upToDate, false);
  // Every account touched by a money step today carries today's date.
  assert.ok(a.bankAccounts.every((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.balance_as_of)));
});

test('month end: spendable now, plus pay due, minus payments due', async () => {
  const m = F.monthEnd({ liquid: 1000, incomeSchedules: [{ amount: 2500, next_date: '2026-11-28' }, { amount: 99, next_date: '2026-12-02' }],
    loans: [{ payment_amount: 400, next_payment_date: '2026-11-25' }], creditCards: [{ balance: 300, due_date: '2026-11-30', minimum_payment: 25 }] }, new Date(2026, 10, 21));
  assert.deepEqual([m.coming, m.going, m.atEnd], [2500, 425, 3075]);
});

test.after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('gemini key: owner sets it once, others refused, never returned', async () => {
  const GOOD = process.env.GEMINI_CHECK_STUB;
  const call = async (token, method, body) => {
    const r = await realFetch(base + '/api/gemini-key', { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: body && JSON.stringify(body) });
    return { status: r.status, text: await r.text() };
  };
  const login = async (email) => (await (await realFetch(base + '/api/dev-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) })).json()).token;
  const owner = await login('scenario@test.local');
  const other = await login('someone.else@test.local');
  const keyFile = path.join(path.dirname(process.env.DB_PATH), 'gemini.key');
  try { fs.unlinkSync(keyFile); } catch {}

  assert.deepEqual(JSON.parse((await call(owner, 'GET')).text), { set: false, canSet: true });
  assert.deepEqual(JSON.parse((await call(other, 'GET')).text), { set: false, canSet: false });
  // Not the owner: refused.
  assert.equal((await call(other, 'POST', { key: GOOD })).status, 403);
  // A key Google would not accept: refused, nothing kept.
  assert.equal((await call(owner, 'POST', { key: 'BADKEY_abcdefghijklmnopqrstuvwxyz' })).status, 400);
  assert.equal(fs.existsSync(keyFile), false);
  // The owner sets it once.
  const ok = await call(owner, 'POST', { key: GOOD });
  assert.equal(ok.status, 200);
  assert.equal((fs.statSync(keyFile).mode & 0o777), 0o600);
  // A second set or change is refused, even by the owner.
  assert.equal((await call(owner, 'POST', { key: GOOD + 'x' })).status, 409);
  assert.equal(fs.readFileSync(keyFile, 'utf8'), GOOD);
  // No response carries the key or a piece of it.
  const cfg = await (await realFetch(base + '/api/config')).text();
  for (const t of [ok.text, cfg, (await call(owner, 'GET')).text, (await call(other, 'GET')).text, (await call(owner, 'POST', { key: GOOD })).text]) {
    assert.ok(!t.includes(GOOD.slice(0, 8)) && !t.includes(GOOD.slice(-8)), t);
  }
  assert.deepEqual(JSON.parse(cfg).ai, true);
  assert.deepEqual(JSON.parse((await call(owner, 'GET')).text), { set: true, canSet: false });
  fs.unlinkSync(keyFile);
});

test('screenshot draft: new card, salary, card payment, transfer, already recorded from the other side', () => {
  const { plan } = require(path.join(root, 'server', 'reader.js'));
  const ctx = {
    bankAccounts: [{ id: 'chq', name: 'Everyday Chequing', last4: '1111', balance: 2000 }, { id: 'sav', name: 'Savings', last4: '2222', balance: 5000 }],
    creditCards: [],
    transactions: [{ id: 't1', type: 'transfer', amount: 300, date: '2026-11-10', status: 'active', payment_method_id: 'chq', to_account_id: 'sav', description: 'Transfer' }],
  };
  // A card app the app does not know yet.
  const card = plan({ kind: 'transactions', accounts: [{ name: 'Amex Cobalt', last4: '3005', type: 'credit_card', balance: 812.4, credit_limit: 5000, due_date: '2026-12-05' }],
    lines: [
      { date: '2026-11-18', merchant: 'LOBLAWS', amount: 84.2, direction: 'out', type: 'purchase', category: 'Groceries' },
      { date: '2026-11-15', merchant: 'PAYMENT THANK YOU', amount: 500, direction: 'in', type: 'card_payment', other_account: 'Chequing 1111' },
    ] }, ctx, 's1');
  assert.equal(card.new_accounts.length, 1);
  assert.deepEqual([card.new_accounts[0].type, card.new_accounts[0].last4, card.new_accounts[0].balance, card.new_accounts[0].credit_limit, card.new_accounts[0].due_date], ['credit_card', '3005', 812.4, 5000, '2026-12-05']);
  assert.equal(card.lines[0].account.id, 'new:0');
  assert.equal(card.lines[0].kind, 'purchase');
  assert.equal(card.lines[0].category_guess, 'Groceries');
  assert.equal(card.lines[1].kind, 'card_payment');
  assert.equal(card.lines[1].other.id, 'chq');
  assert.ok(card.lines[0].key_rest);

  // A bank screenshot: pay is income with Salary, a move to savings is a transfer already recorded from the other account.
  const bank = plan({ kind: 'transactions', accounts: [{ name: 'Everyday Chequing', last4: '1111', type: 'chequing', balance: 2000 }],
    lines: [
      { date: '2026-11-14', merchant: 'ACME CORP PAYROLL', amount: 2500, direction: 'in', type: 'income', category: 'Salary' },
      { date: '2026-11-11', merchant: 'TFR TO SAVINGS', amount: 300, direction: 'out', type: 'transfer', other_account: 'Savings 2222' },
      { date: '2026-11-12', merchant: 'UNKNOWN', amount: 20, direction: 'out' },
    ] }, ctx, 's2');
  assert.equal(bank.new_accounts.length, 0);
  assert.deepEqual([bank.lines[0].kind, bank.lines[0].category_guess, bank.lines[0].account.id], ['income', 'Salary', 'chq']);
  assert.deepEqual([bank.lines[1].kind, bank.lines[1].other.id, bank.lines[1].action], ['transfer', 'sav', 'already']);
  assert.equal(bank.lines[2].kind, 'purchase');
  assert.equal(bank.lines[2].category_guess, null);
});

test('a balance that leaves out pending lines matches: nothing is corrected and the checkpoints still add up', async () => {
  const T = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
  const acct = await add('bank_accounts', { name: 'Pending chequing', balance: 230.5 });
  const src = `bank_account:${acct.id}`;
  await M.recordSnapshot({ target: src, value: 230.5, date: T, source: 'screenshot' });
  const all = async () => ({ bankAccounts: (await db.from('bank_accounts').select('*')).data, creditCards: (await db.from('credit_cards').select('*')).data });
  await M.recordExpense({ amount: 32.1, source: src, date: T, description: 'Loblaws', extra: { pending: false } }, await all());
  await M.recordExpense({ amount: 18.15, source: src, date: T, description: 'Shell', extra: { pending: false } }, await all());
  const tim = await M.recordExpense({ amount: 4.75, source: src, date: T, description: 'Tim Hortons', extra: { pending: true } }, await all());
  assert.equal((await get('bank_accounts', acct.id)).balance, 175.5);
  // The bank shows 180.25: the pending 4.75 is not in it yet.
  const s = await M.recordSnapshot({ target: src, value: 180.25, date: T, source: 'screenshot' });
  assert.equal(s.snapshot.status, 'ok');
  assert.equal(s.snapshot.pending_out, 4.75);
  assert.equal(s.snapshot.seen, 180.25);
  assert.equal(s.adjustment, null);
  assert.equal((await get('bank_accounts', acct.id)).balance, 175.5);
  // Once it posts the bank shows 175.50: still no gap.
  await db.from('transactions').update({ pending: false }).eq('id', tim.transaction.id);
  const s2 = await M.recordSnapshot({ target: src, value: 175.5, date: T, source: 'screenshot' });
  assert.equal(s2.snapshot.status, 'ok');
  assert.equal(s2.snapshot.pending_out, undefined);
  // A second picture the same day with a new line: the line is kept as history at first (the balance already seen
  // that day might include it), then the newer balance shows it came after, so it is counted. Nothing is corrected.
  const metro = await M.recordExpense({ amount: 10, source: src, date: T, description: 'Metro', extra: { pending: false, in_snapshot: true } }, await all());
  const uber = await M.recordExpense({ amount: 6, source: src, date: T, description: 'Uber', extra: { pending: true, in_snapshot: true } }, await all());
  assert.equal((await get('bank_accounts', acct.id)).balance, 175.5);
  const s4 = await M.recordSnapshot({ target: src, value: 165.5, date: T, source: 'screenshot' });
  assert.equal(s4.snapshot.status, 'ok');
  assert.equal(s4.snapshot.counted, 1);
  assert.equal(s4.adjustment, null);
  assert.equal((await get('bank_accounts', acct.id)).balance, 165.5);
  // Undoing the counted line puts its money back.
  await M.reverseTransaction(metro.transaction.id);
  assert.equal((await get('bank_accounts', acct.id)).balance, 175.5);
  // The pending one posts: the next balance counts it.
  await db.from('transactions').update({ pending: false }).eq('id', uber.transaction.id);
  const s5 = await M.recordSnapshot({ target: src, value: 169.5, date: T, source: 'screenshot' });
  assert.equal(s5.snapshot.status, 'ok');
  assert.equal((await get('bank_accounts', acct.id)).balance, 169.5);
  // A difference that nothing explains is still corrected.
  const s3 = await M.recordSnapshot({ target: src, value: 160, date: T, source: 'screenshot' });
  assert.equal(s3.snapshot.status, 'corrected');
  await db.from('bank_accounts').delete().eq('id', acct.id);
});

test('snapshots: the balance you saw is fixed; older lines are history; gaps are shown, not hidden', async () => {
  const T = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
  const ago = (n) => { const d = new Date(T + 'T12:00:00'); d.setDate(d.getDate() - n); return d.toLocaleDateString('en-CA'); };
  const acct = await add('bank_accounts', { name: 'Snap chequing', balance: 1000 });
  const src = `bank_account:${acct.id}`;
  // Seen 900 today: the 100 difference becomes an adjustment and today is the snapshot day.
  const s1 = await M.recordSnapshot({ target: src, value: 900, date: T, source: 'screenshot' });
  assert.equal(s1.snapshot.gap, -100);
  assert.equal(s1.snapshot.status, 'corrected');
  let a = await get('bank_accounts', acct.id);
  assert.deepEqual([a.balance, a.snapshot_date], [900, T]);
  // A purchase from five days ago, found later on a statement: kept as history, today's balance stays as seen.
  const old = await M.recordExpense({ amount: 50, source: src, date: ago(5), description: 'Old purchase' }, await accounts());
  assert.equal((await get('bank_accounts', acct.id)).balance, 900);
  assert.equal(old.transaction.history_only[0].amount, -50);
  await M.reverseTransaction(old.transaction.id);
  assert.equal((await get('bank_accounts', acct.id)).balance, 900);
  // A purchase today added by hand still counts; one from today's screenshot does not.
  await M.recordExpense({ amount: 20, source: src, date: T, description: 'Lunch' }, await accounts());
  assert.equal((await get('bank_accounts', acct.id)).balance, 880);
  await M.recordExpense({ amount: 7, source: src, date: T, description: 'Coffee', extra: { in_snapshot: true } }, await accounts());
  assert.equal((await get('bank_accounts', acct.id)).balance, 880);
  // Seen 870 without correcting: the balance stays, the 10 gap is open, the snapshot day does not move.
  const s2 = await M.recordSnapshot({ target: src, value: 870, date: T, source: 'bank app', apply: false });
  assert.deepEqual([s2.snapshot.status, s2.snapshot.gap], ['open', -10]);
  assert.equal((await get('bank_accounts', acct.id)).balance, 880);
  // The missing 10 is found and added: correcting now moves nothing more and closes the gap.
  await M.recordExpense({ amount: 10, source: src, date: T, description: 'Parking' }, await accounts());
  const r = await M.resolveSnapshot(s2.snapshot.id, 'correct');
  assert.equal(r.snapshot.status, 'ok');
  assert.equal((await get('bank_accounts', acct.id)).balance, 870);
  // A line recorded before the snapshot existed, then removed after it: today's balance stays as seen.
  const acct2 = await add('bank_accounts', { name: 'Snap two', balance: 500 });
  const early = await M.recordExpense({ amount: 30, source: `bank_account:${acct2.id}`, date: ago(3), description: 'Wrong line' }, await accounts());
  assert.equal((await get('bank_accounts', acct2.id)).balance, 470);
  await M.recordSnapshot({ target: `bank_account:${acct2.id}`, value: 470, date: T, source: 'bank app' });
  await M.reverseTransaction(early.transaction.id, { remove: true });
  assert.equal((await get('bank_accounts', acct2.id)).balance, 470);
  // A balance from an older statement never changes today's figure; it is checked against the app's history for that day.
  // Worked back from 870: minus today's lines (-20, -10 by hand; the in-snapshot coffee -7 as history), minus the corrections
  // (-100 on day T, then +0), plus the old purchase undone (nothing) -> 1000 + 7 = 1007 on that day.
  const s3 = await M.recordSnapshot({ target: src, value: 1234, date: ago(40), source: 'statement' });
  assert.equal(s3.snapshot.status, 'open_history');
  assert.equal(s3.snapshot.app_value, 1007);
  assert.equal(s3.snapshot.gap, 227);
  const s4 = await M.recordSnapshot({ target: src, value: 1007, date: ago(40), source: 'statement' });
  assert.equal(s4.snapshot.status, 'ok_history');
  assert.equal((await get('bank_accounts', acct.id)).balance, 870);
  // Snapshots are kept by the server only.
  const w = await db.from('snapshots').insert({ account_id: acct.id, value: 1 });
  assert.ok(w.error);
  // Cash works the same way.
  const c = await M.recordSnapshot({ target: CASH(), value: 75, date: T, source: 'counted' });
  assert.equal(c.snapshot.status, 'corrected');
  assert.equal(await cash(), 75);
});

test('debts: card plans are inside the card, cost of debt, what is coming up', () => {
  const today = new Date(2026, 10, 21);
  const cards = [
    { id: 'c1', name: 'Visa', balance: 3000, interest_rate: 20.99, connected_payment_source: 'bank_account', connected_payment_source_id: 'b1', autopay_mode: 'minimum', minimum_payment: 90, due_date: '2026-12-05', annual_fee: 120 },
    { id: 'c2', name: 'Amex', balance: 500, interest_rate: 21.99, connected_payment_source: 'bank_account', connected_payment_source_id: 'b1', autopay_mode: 'statement', due_date: '2026-11-30' },
    { id: 'c3', name: 'Promo card', balance: 1000, interest_rate: 19.99, promo_rate: 0, promo_end: '2026-12-15', due_date: '2026-12-01' },
  ];
  const loans = [
    { id: 'p1', name: 'Phone plan', balance: 1200, payment_amount: 100, frequency: 'monthly', next_payment_date: '2026-12-05', on_card_id: 'c1', loan_type: 'plan', interest_rate: 0 },
    { id: 'k1', name: 'Klarna', balance: 300, payment_amount: 75, frequency: 'biweekly', next_payment_date: '2026-11-28', loan_type: 'bnpl', interest_rate: 0 },
  ];
  const banks = [{ id: 'b1', name: 'Chequing', balance: -200, allows_overdraft: true, overdraft_limit: 500, overdraft_rate: 21, overdraft_monthly_fee: 4 }];
  // The plan is part of the Visa balance: owed is 3000 + 500 + 1000 + Klarna 300 + overdraft 200, not 1200 more.
  const p = F.position({ bankAccounts: banks, creditCards: cards, loans }, today);
  assert.equal(p.totalOwe, 5000);
  // Cost: Visa interest on the 1800 not in the plan (autopay pays only the minimum), its fee, nothing on Amex (paid in full),
  // nothing on the promo card until it ends, nothing on 0% Klarna, overdraft 200 at 21% plus 4.
  const cost = F.monthlyCost({ creditCards: cards, loans, bankAccounts: banks }, today);
  const by = Object.fromEntries(cost.items.map((i) => [i.name + ':' + i.why.split(' ')[0], i.amount]));
  assert.equal(by['Visa:interest'], 31.49);
  assert.equal(by['Visa:annual'], 10);
  assert.equal(by['Chequing:overdraft'], 7.5);
  assert.ok(!cost.items.some((i) => i.name === 'Amex' || i.name === 'Promo card' || i.name === 'Klarna'));
  // Coming up: Klarna (you pay), Amex (autopay, full), Visa minimum 90, the plan billed on Visa, the promo card and its promo ending.
  const up = F.upcoming({ creditCards: cards, loans, bankAccounts: banks }, today, 30);
  const row = (n, k) => up.find((x) => x.name === n && x.kind === k);
  assert.deepEqual([row('Klarna', 'loan').amount, row('Klarna', 'loan').auto], [75, false]);
  assert.deepEqual([row('Amex', 'card').amount, row('Amex', 'card').from], [500, 'Chequing']);
  assert.equal(row('Visa', 'card').amount, 90);
  assert.deepEqual([row('Phone plan', 'plan').from, row('Phone plan', 'plan').auto], ['Visa', true]);
  assert.ok(row('Promo card', 'promo_end'));
  assert.deepEqual(up.map((x) => x.date), [...up.map((x) => x.date)].sort());
  // Month end does not pay the plan twice.
  const m = F.monthEnd({ liquid: 1000, loans, creditCards: [] }, today);
  assert.equal(m.going, 75);
});

test('statement: its lines, its closing balance, and app lines it does not show', () => {
  const { plan } = require(path.join(root, 'server', 'reader.js'));
  const ctx = {
    bankAccounts: [], creditCards: [{ id: 'v1', name: 'Visa', last4: '4321', balance: 900, snapshot_date: '2026-11-20' }],
    transactions: [
      { id: 'a', type: 'expense', amount: 42, date: '2026-10-05', status: 'active', payment_method_id: 'v1', card_id: 'v1', description: 'Shell' },
      { id: 'b', type: 'expense', amount: 19.99, date: '2026-10-12', status: 'active', payment_method_id: 'v1', card_id: 'v1', description: 'Netflix twice?' },
      { id: 'c', type: 'expense', amount: 10, date: '2026-11-02', status: 'active', payment_method_id: 'v1', card_id: 'v1', description: 'After the period' },
    ],
  };
  const p = plan({ kind: 'statement', statement: { account_name: 'Visa', last4: '4321', period_start: '2026-10-01', period_end: '2026-10-31', opening_balance: 300, closing_balance: 361.99 },
    accounts: [{ name: 'Visa', last4: '4321', type: 'credit_card', balance: 361.99 }],
    lines: [
      { date: '2026-10-05', merchant: 'SHELL', amount: 42, direction: 'out', type: 'purchase' },
      { date: '2026-10-20', merchant: 'LOBLAWS', amount: 20, direction: 'out', type: 'purchase' },
    ] }, ctx, 's9');
  assert.equal(p.statement.account.id, 'v1');
  assert.equal(p.statement.closing_balance, 361.99);
  assert.deepEqual(p.statement.not_on_statement.map((t) => t.id), ['b']);
  // The statement's balance is not offered as today's balance.
  assert.equal(p.balances.length, 0);
});

test('rate lookup sends only the product name and returns a dated suggestion', async () => {
  process.env.LOOKUP_STUB = JSON.stringify({ found: true, purchase_rate: 20.99, cash_rate: 22.99, annual_fee: 155.88, source_url: 'https://example.test/card' });
  const r = await api('/api/lookup-rates', { kind: 'credit_card', name: 'Amex Cobalt' });
  assert.deepEqual([r.found, r.purchase_rate, r.annual_fee, r.product], [true, 20.99, 155.88, 'Amex Cobalt']);
  assert.match(r.checked, /^\d{4}-\d{2}-\d{2}$/);
  await assert.rejects(api('/api/lookup-rates', { kind: 'credit_card', name: 'x' }), /product name/);
  await assert.rejects(api('/api/lookup-rates', { kind: 'other', name: 'Amex Cobalt' }), /product name/);
  delete process.env.LOOKUP_STUB;
});

test('categories are learned per merchant; a rule you fixed stays; learning can be turned off', async () => {
  const a = await accounts();
  const cat1 = await add('categories', { name: 'Coffee', is_income: false });
  const cat2 = await add('categories', { name: 'Treats', is_income: false });
  await M.recordExpense({ amount: 4, source: `bank_account:${chq.id}`, date: '2026-11-20', description: 'Tim Hortons #123', category_id: cat1.id, category_name: 'Coffee' }, a);
  let rules = (await db.from('category_rules').select('*')).data;
  const r = rules.find((x) => x.key === 'timhortons');
  assert.ok(r && r.category_id === cat1.id && r.source === 'learned');
  // You fix it to another category: learning from a later purchase does not change it.
  await db.from('category_rules').update({ category_id: cat2.id, source: 'set' }).eq('id', r.id);
  await M.recordExpense({ amount: 5, source: `bank_account:${chq.id}`, date: '2026-11-21', description: 'Tim Hortons', category_id: cat1.id }, a);
  assert.equal((await get('category_rules', r.id)).category_id, cat2.id);
  // Learning off: a new merchant is not learned.
  await db.from('settings').upsert({ key: 'learn_categories', value: false }, { onConflict: 'key' });
  await M.recordExpense({ amount: 6, source: `bank_account:${chq.id}`, date: '2026-11-21', description: 'Second Cup', category_id: cat1.id }, a);
  rules = (await db.from('category_rules').select('*')).data;
  assert.ok(!rules.some((x) => x.key === 'secondcup'));
  await db.from('settings').upsert({ key: 'learn_categories', value: true }, { onConflict: 'key' });
});

test('a split purchase moves the money once, counts each part in its category, and must add up', async () => {
  const a = await accounts();
  const before = Number((await get('bank_accounts', chq.id)).balance);
  const splits = [{ category_id: 'groceries', category_name: 'Groceries', amount: 60.25 }, { category_id: 'household', category_name: 'Household', amount: 19.75 }];
  const res = await M.recordExpense({ amount: 80, source: `bank_account:${chq.id}`, date: '2026-11-21', description: 'Costco', category_id: 'groceries', extra: { splits } }, a);
  assert.equal(Number((await get('bank_accounts', chq.id)).balance), Math.round((before - 80) * 100) / 100);
  const t = res.rows.find((x) => x.description === 'Costco');
  assert.deepEqual(t.splits.map((p) => p.amount), [60.25, 19.75]);
  const spent = S.spentByCategory([t], '2026-11-01', '2026-11-30');
  assert.deepEqual([spent.groceries, spent.household], [60.25, 19.75]);
  // Parts that do not add up are refused and nothing moves.
  await assert.rejects(M.recordExpense({ amount: 80, source: `bank_account:${chq.id}`, date: '2026-11-21', description: 'Costco', extra: { splits: [{ category_id: 'groceries', amount: 50 }, { category_id: 'household', amount: 20 }] } }, a), /add up to 70.00, not the amount of 80.00/);
  assert.equal(Number((await get('bank_accounts', chq.id)).balance), Math.round((before - 80) * 100) / 100);
  await assert.rejects(db.from('transactions').update({ splits: [{ category_id: 'x', amount: 80 }] }).eq('id', t.id).then((r) => { if (r.error) throw new Error(r.error.message); }), /2 to 20 parts/);
});

test('budgets count purchases minus refunds for the month, ignore undone lines, and show the pace', () => {
  const tx = [
    { type: 'expense', amount: 120, date: '2026-11-03', category_id: 'dining' },
    { type: 'refund', amount: 20, date: '2026-11-04', category_id: 'dining' },
    { type: 'expense', amount: 500, date: '2026-11-05', category_id: 'dining', status: 'undone' },
    { type: 'expense', amount: 90, date: '2026-10-30', category_id: 'dining' },
    { type: 'expense', amount: 300, date: '2026-11-10', category_id: 'groceries' },
  ];
  const b = S.budgetMonth(tx, { dining: 200, groceries: 250, travel: 0 }, [{ id: 'dining', name: 'Dining' }, { id: 'groceries', name: 'Groceries' }], '2026-11', new Date(2026, 10, 15));
  assert.deepEqual(b.map((x) => [x.category_id, x.spent, x.left, x.over]), [['groceries', 300, -50, true], ['dining', 100, 100, false]]);
  assert.equal(b[1].pace, 0.5);
});

test('bills that repeat are found from history; one-offs, uneven ones and stopped ones are not', () => {
  const mk = (d, desc, amt) => ({ type: 'expense', date: d, description: desc, amount: amt, payment_method: 'credit_card', payment_method_name: 'Visa' });
  const tx = [
    mk('2026-08-03', 'NETFLIX.COM', 16.49), mk('2026-09-03', 'NETFLIX.COM', 16.49), mk('2026-10-03', 'NETFLIX.COM', 16.49), mk('2026-11-03', 'NETFLIX.COM', 18.99),
    mk('2026-09-10', 'Rogers', 85), mk('2026-10-11', 'Rogers', 85.4), mk('2026-11-09', 'Rogers', 85),
    mk('2026-09-01', 'Costco', 40), mk('2026-10-01', 'Costco', 210), mk('2026-11-01', 'Costco', 75),
    mk('2026-01-05', 'Gym', 30), mk('2026-02-05', 'Gym', 30), mk('2026-03-05', 'Gym', 30),
    mk('2026-11-12', 'Shell', 50),
  ];
  const r = S.findRecurring(tx, [], new Date(2026, 10, 21));
  assert.deepEqual(r.map((x) => [x.name, x.frequency, x.next_date]).sort(), [['NETFLIX.COM', 'monthly', '2026-12-03'], ['Rogers', 'monthly', '2026-12-09']]);
  assert.equal(r.find((x) => x.name === 'NETFLIX.COM').amount, 18.99);
  // A bill you already track or turned down is not offered again.
  assert.equal(S.findRecurring(tx, [{ key: 'netflixcom' }], new Date(2026, 10, 21)).length, 1);
  // Tracked bills appear in the next 30 days, marked recorded when their purchase is there.
  const bills = [{ status: 'active', key: 'rogers', name: 'Rogers', amount: 85, frequency: 'monthly', next_date: '2026-10-09', payment_method: 'bank_account' }];
  const up = F.upcoming({ bills, transactions: tx }, new Date(2026, 10, 8), 30);
  assert.deepEqual(up.map((x) => [x.date, x.paid]), [['2026-11-09', true]]);
  assert.deepEqual(F.upcoming({ bills, transactions: [] }, new Date(2026, 10, 10), 30).map((x) => [x.date, x.paid]), [['2026-11-09', false], ['2026-12-09', false]]); // a day late and not recorded: still shown
  // A bill on a card is not a separate payment (the card payment covers it); one from a bank account is.
  const cardBill = F.upcoming({ bills: [{ ...bills[0], payment_method: 'credit_card' }], transactions: [] }, new Date(2026, 10, 8), 30)[0];
  assert.equal(cardBill.auto, true);
  const me = F.monthEnd({ liquid: 1000, bills, transactions: [] }, new Date(2026, 10, 8));
  assert.equal(me.going, 85);
});

test('another currency: the rate for the day converts, and a scan line shown only in USD is converted', async () => {
  const r = await api('/api/fx?from=usd&date=2026-11-20', null, 'GET');
  assert.deepEqual([r.from, r.to, r.rate], ['USD', 'CAD', 1.4]);
  await assert.rejects(api('/api/fx?from=US&date=2026-11-20', null, 'GET'), /Choose a currency/);
  fs.writeFileSync(process.env.READER_STUB, JSON.stringify({ kind: 'transactions', accounts: [{ name: 'Visa', last4: '4321', type: 'credit_card' }], lines: [
    { date: '2026-11-19', merchant: 'AMAZON.COM', amount: 10, direction: 'out', type: 'purchase', currency: 'USD' },
    { date: '2026-11-19', merchant: 'STEAM', amount: 14.3, original_amount: 10, direction: 'out', type: 'purchase', currency: 'USD' },
  ] }));
  const p = await api('/api/read-screenshot', { image: 'data:image/png;base64,iVBORw0KGgo=', today: '2026-11-21' });
  const [amz, steam] = p.lines;
  assert.deepEqual([amz.amount, amz.original_amount, amz.original_currency, amz.fx_rate], [14, 10, 'USD', 1.4]);
  assert.deepEqual([steam.amount, steam.original_amount, steam.fx_rate], [14.3, 10, undefined]);
});

test('reminders: a browser subscribes; payments you make yourself are reminded once, two days before and on the day', async () => {
  const { runReminders } = require(path.join(root, 'server', 'server.js'));
  const k = await api('/api/push/key', null, 'GET');
  assert.equal(Buffer.from(k.key, 'base64url').length, 65);
  await assert.rejects(api('/api/push/subscribe', { subscription: { endpoint: 'http://x' } }), /usable subscription/);
  // Only a push service on the internet: not an address, not a name on a private network.
  for (const endpoint of ['https://127.0.0.1/x', 'https://10.0.0.5:8443/x', 'https://[::1]/x', 'https://localhost/x', 'https://nas.local/x', 'https://router/x', 'https://db.internal/x'])
    await assert.rejects(api('/api/push/subscribe', { subscription: { endpoint, keys: { p256dh: 'k', auth: 'a' } } }), /usable subscription/);
  await api('/api/push/subscribe', { subscription: { endpoint: 'https://push.example.test/abc', keys: { p256dh: k.key, auth: 'AAAAAAAAAAAAAAAAAAAAAA' } } });
  // The browser cannot write subscriptions through the data API.
  assert.ok((await db.from('push_subscriptions').insert({ endpoint: 'https://evil.test' })).error);
  await add('credit_cards', { name: 'Remind Visa', balance: 120, due_date: '2026-11-23' });
  await add('credit_cards', { name: 'Auto Visa', balance: 120, due_date: '2026-11-23', connected_payment_source: 'bank_account', connected_payment_source_id: chq.id });
  await add('bills', { name: 'Hydro', key: 'hydro', amount: 60, frequency: 'monthly', next_date: '2026-10-21', status: 'active' });
  global.__pushed = [];
  const at = new Date('2026-11-21T15:00:00Z'); // 10:00 in Toronto
  await runReminders(at);
  const titles = global.__pushed.map((x) => x.message.title).sort();
  assert.deepEqual(titles, ['Hydro due today', 'Remind Visa payment due in 2 days']);
  await runReminders(at); // never twice
  assert.equal(global.__pushed.length, 2);
  global.__pushed = [];
  await runReminders(new Date('2026-11-21T03:00:00Z')); // 22:00 the day before in Toronto: quiet hours
  assert.equal(global.__pushed.length, 0);
});

test('reminder messages are encrypted so only the subscribed browser can read them', () => {
  const push = require(path.join(root, 'server', 'push.js'));
  const crypto = require('node:crypto');
  const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
  const auth = crypto.randomBytes(16);
  const sub = { keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
  const body = push.encrypt(sub, '{"title":"hi"}');
  const salt = body.subarray(0, 16), idlen = body.readUInt8(20), asPub = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  assert.equal(body.readUInt32BE(16), 4096);
  const shared = ua.computeSecret(asPub);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPub]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce); d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(plain.subarray(0, -1).toString(), '{"title":"hi"}');
  assert.equal(plain.at(-1), 2);
  // The VAPID token is signed with the server key and verifies against the public key the browser was given.
  const { db: sdb } = require(path.join(root, 'server', 'server.js'));
  const h = push.vapid(sdb, 'https://fcm.googleapis.com/fcm/send/x', 'https://finance.example.test');
  const [, jwt, kk] = h.match(/^vapid t=([^,]+), k=(.+)$/);
  const [hh, pp, sg] = jwt.split('.');
  const pub = Buffer.from(kk, 'base64url');
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') } });
  assert.ok(crypto.verify('sha256', Buffer.from(`${hh}.${pp}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sg, 'base64url')));
  assert.equal(JSON.parse(Buffer.from(pp, 'base64url')).aud, 'https://fcm.googleapis.com');
});

test('delete all data: needs the exact phrase, removes only this person\'s rows, keeps the sign-in', async () => {
  const other = await fetch(`${base}/api/dev-login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'other@test.local' }) }).then((r) => r.json());
  const call = (p, body, token) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  await call('/api/db', { table: 'bank_accounts', action: 'insert', values: { name: 'Throwaway', balance: 5 } }, other.token);
  assert.equal((await call('/api/reset', { confirm: 'yes' }, other.token)).status, 400);
  const r = await call('/api/reset', { confirm: 'DELETE ALL MY DATA' }, other.token);
  assert.ok(r.body.rows >= 1);
  assert.equal((await call('/api/db', { table: 'bank_accounts', action: 'select', filters: [] }, other.token)).body.data.length, 0);
  assert.equal((await call('/api/me', {}, other.token)).status, 404); // /api/me is GET; the token itself still works below
  assert.ok((await fetch(`${base}/api/me`, { headers: { Authorization: `Bearer ${other.token}` } })).ok);
  // The main test user's data is untouched.
  assert.ok((await db.from('bank_accounts').select('*')).data.length > 0);
});

test('reminder encryption matches the Web Push standard example byte for byte (RFC 8291, appendix A)', () => {
  const push = require(path.join(root, 'server', 'push.js'));
  const crypto = require('node:crypto');
  const b = (s) => Buffer.from(s, 'base64url');
  const as = crypto.createECDH('prime256v1'); as.setPrivateKey(b('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'));
  const sub = { keys: { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' } };
  const out = push.encrypt(sub, 'When I grow up, I want to be a watermelon', { salt: b('DGv6ra1nlYgDCS1FRnbzlw'), server: as }).toString('base64url');
  assert.equal(out, 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

test('a restored backup keeps each transaction undoable and refuses rows of another account', async () => {
  const a = await accounts();
  const res = await M.recordExpense({ amount: 12, source: `bank_account:${chq.id}`, date: '2026-11-21', description: 'Restore me' }, a);
  const t = (await db.from('transactions').select('*').eq('id', res.transaction.id)).data[0];
  const before = Number((await get('bank_accounts', chq.id)).balance);
  // The data API strips _legs; the backup file is made from the server copy, which has them.
  const { db: sdb } = require(path.join(root, 'server', 'server.js'));
  const full = JSON.parse(sdb.prepare("SELECT data FROM rows WHERE tbl='transactions' AND id=?").get(String(t.id)).data);
  assert.ok(full._legs.length);
  await api('/api/restore', { table: 'transactions', rows: [{ ...full, description: 'Restored' }] });
  await M.reverseTransaction(t.id);
  assert.equal(Number((await get('bank_accounts', chq.id)).balance), Math.round((before + 12) * 100) / 100);
  await assert.rejects(api('/api/restore', { table: 'balance_points', rows: [] }), /cannot be restored/);
});

test('a bill already recorded gets no reminder', () => {
  const push = require(path.join(root, 'server', 'push.js'));
  const bill = { id: 'b1', status: 'active', key: 'rogers', name: 'Rogers', amount: 85, frequency: 'monthly', next_date: '2026-11-21' };
  const rows = (paid) => (t) => (t === 'bills' ? [bill] : t === 'transactions' && paid ? [{ type: 'expense', description: 'Rogers', amount: 85, date: '2026-11-20' }] : []);
  assert.equal(push.dueFor(rows(false), '2026-11-21', '2026-11-23').length, 1);
  assert.equal(push.dueFor(rows(true), '2026-11-21', '2026-11-23').length, 0);
});

test('a bill on the 31st shows on the last day of shorter months and on the 31st in the others', () => {
  const b = { id: 'rent', name: 'Rent', key: 'rent', amount: 1500, frequency: 'monthly', next_date: '2026-01-31', status: 'active' };
  assert.equal(S.rollForward('2026-01-31', 'monthly', new Date(2026, 1, 1)), '2026-02-28');
  assert.equal(S.rollForward('2026-01-31', 'monthly', new Date(2026, 2, 1)), '2026-03-31');
  assert.equal(S.rollForward('2024-02-29', 'yearly', new Date(2028, 0, 1)), '2028-02-29');
  const days = F.billDates([b], [], new Date(2026, 1, 5), '2026-05-31').map((x) => x.date);
  assert.deepEqual(days, ['2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31']);
});

test('tables kept by the server cannot be written through a money step, and a refused step changes nothing', async () => {
  const k = await api('/api/push/key', null, 'GET');
  await api('/api/push/subscribe', { subscription: { endpoint: 'https://push.example.test/keep', keys: { p256dh: k.key, auth: 'AAAAAAAAAAAAAAAAAAAAAA' } } });
  const acct = await add('bank_accounts', { name: 'Guard', balance: 100 });
  const count = async (t) => (await db.from(t).select('*')).data.length;
  const before = { subs: await count('push_subscriptions'), snaps: await count('snapshots'), points: await count('balance_points') };
  const leg = { table: 'bank_accounts', id: acct.id, delta: -10 };
  for (const [table, values] of [
    ['push_subscriptions', { endpoint: 'http://127.0.0.1:9/internal', keys: { p256dh: k.key, auth: 'AAAAAAAAAAAAAAAAAAAAAA' } }],
    ['snapshots', { account_table: 'bank_accounts', account_id: acct.id, value: 1, status: 'ok' }],
    ['balance_points', { account_table: 'bank_accounts', account_id: acct.id, date: '2020-01-01', value: 999999 }],
  ]) await assert.rejects(api('/api/money', { legs: [leg], rows: [{ table, values }] }), /kept by the server/);
  const sub = (await db.from('push_subscriptions').select('*')).data[0];
  await assert.rejects(api('/api/money', { legs: [leg], rows: [], updates: [{ table: 'push_subscriptions', id: sub.id, values: { endpoint: 'http://127.0.0.1:9/internal' } }] }), /kept by the server/);
  await assert.rejects(api('/api/money', { legs: [leg], rows: [], updates: [{ table: 'no_such_table', id: 'x', values: { a: 1 } }] }), /Unknown table/);
  assert.equal((await get('push_subscriptions', sub.id)).endpoint, sub.endpoint);
  assert.equal(Number((await get('bank_accounts', acct.id)).balance), 100); // the money did not move in any refused step
  assert.deepEqual({ subs: await count('push_subscriptions'), snaps: await count('snapshots'), points: await count('balance_points') }, before);
  // An ordinary step with an ordinary update still works.
  await api('/api/money', { legs: [leg], rows: [{ table: 'transactions', values: { type: 'expense', amount: 10, description: 'Guard test' } }], updates: [{ table: 'bank_accounts', id: acct.id, values: { institution: 'Test Bank' } }] });
  const after = await get('bank_accounts', acct.id);
  assert.deepEqual([Number(after.balance), after.institution], [90, 'Test Bank']);
});

test('a reminder that could not be delivered is tried again, and is still sent only once', async () => {
  const { runReminders } = require(path.join(root, 'server', 'server.js'));
  const k = await api('/api/push/key', null, 'GET');
  await api('/api/push/subscribe', { subscription: { endpoint: 'https://push.example.test/retry', keys: { p256dh: k.key, auth: 'AAAAAAAAAAAAAAAAAAAAAA' } } });
  await add('credit_cards', { name: 'Retry Visa', balance: 80, due_date: '2027-03-10' });
  const at = new Date('2027-03-10T15:00:00Z');
  const got = () => (global.__pushed || []).filter((x) => /Retry Visa/.test(x.message.title) && x.endpoint.endsWith('/retry')).length;
  global.__pushed = [];
  process.env.PUSH_STUB = 'fail';
  try { await runReminders(at); } finally { process.env.PUSH_STUB = '1'; }
  assert.equal(got(), 0);
  await runReminders(new Date(at.getTime() + 15 * 60e3));
  assert.equal(got(), 1, 'sent on the next pass');
  await runReminders(new Date(at.getTime() + 30 * 60e3));
  assert.equal(got(), 1, 'not sent again');
});

test('a refused payment says in plain words what the account has and how far short it is', async () => {
  const wallet = await add('bank_accounts', { name: 'Wallet', balance: 60, account_type: 'cash' });
  const od = await add('bank_accounts', { name: 'Overdraft acct', balance: 20, allows_overdraft: true, overdraft_limit: 100 });
  const owed = await add('loans', { name: 'Small loan', balance: 300 });
  const rich = await add('bank_accounts', { name: 'Rich', balance: 5000 });
  const a = await accounts();
  await assert.rejects(M.recordExpense({ amount: 100, source: `bank_account:${wallet.id}`, date: '2026-11-23', description: 'x' }, a),
    /Wallet has \$60\.00\. \$100\.00 is \$40\.00 more than it can pay\.$/);
  await assert.rejects(M.recordExpense({ amount: 150, source: `bank_account:${od.id}`, date: '2026-11-23', description: 'x' }, a),
    /Overdraft acct would be \$130\.00 below zero\. Its overdraft limit is \$100\.00\.$/);
  await assert.rejects(M.recordLoanPayment({ loanId: owed.id, amount: 400, source: `bank_account:${rich.id}`, date: '2026-11-23' }, a),
    /You owe \$300\.00 on Small loan\. \$400\.00 is more than that\.$/);
});

test('bills: one tracked bill per merchant, each with a name, an amount, a rhythm and a date; a turned-down one can be added later', async () => {
  const bill = (more) => ({ name: 'Bell Internet', key: 'bellinternet', amount: 80, frequency: 'monthly', next_date: '2026-12-05', status: 'active', ...more });
  const ins = (v) => db.from('bills').insert(v).select().single();
  const first = (await ins(bill())).data;
  assert.ok(first.id);
  assert.match((await ins(bill({ name: 'BELL internet again' }))).error.message, /Bell Internet is already tracked/);
  for (const [bad, why] of [[{ key: 'gymmembership', name: 'Gym', amount: 0 }, /above zero/], [{ key: 'gymmembership', name: 'Gym', amount: -5 }, /above zero/],
    [{ key: 'ab', name: 'ab' }, /at least 3 letters/], [{ key: 'gymmembership', name: '   ' }, /at least 3 letters/],
    [{ key: 'gymmembership', name: 'Gym', frequency: 'daily' }, /how often/], [{ key: 'gymmembership', name: 'Gym', next_date: 'soon' }, /next due date/]]) {
    assert.match((await ins(bill(bad))).error.message, why);
  }
  assert.equal((await db.from('bills').select('*').eq('key', 'gymmembership')).data.length, 0);
  // An edit is held to the same rule, and cannot turn one bill into a second copy of another.
  const other = (await ins(bill({ name: 'Rogers', key: 'rogers' }))).data;
  assert.match((await db.from('bills').update({ amount: 0 }).eq('id', other.id)).error.message, /above zero/);
  assert.match((await db.from('bills').update({ key: 'bellinternet' }).eq('id', other.id)).error.message, /already tracked/);
  assert.equal((await get('bills', other.id)).amount, 80);
  // Stop tracking, then add it again by hand: the same row is tracked again, not a second one.
  assert.equal((await db.from('bills').update({ status: 'ignored' }).eq('id', other.id)).error, null);
  const again = (await ins(bill({ name: 'Rogers', key: 'rogers', amount: 95 }))).data;
  assert.deepEqual([again.id, again.status, again.amount], [other.id, 'active', 95]);
  assert.equal((await db.from('bills').select('*').eq('key', 'rogers')).data.length, 1);
});

test('a card payment comes from somewhere else: not the card itself, not a gift card, and a gift card is not paid off', async () => {
  const visa = await add('credit_cards', { name: 'Pay Visa', balance: 200 });
  const giftc = await add('credit_cards', { name: 'Pay Gift', balance: 50, is_gift_card: true });
  const bank = await add('bank_accounts', { name: 'Pay Bank', balance: 500 });
  const a = await accounts();
  const pay = (cardId, source) => M.recordCardPayment({ cardId, amount: 20, source, date: '2026-11-23' }, a);
  await assert.rejects(pay(visa.id, `credit_card:${visa.id}`), /cannot pay itself/);
  await assert.rejects(pay(visa.id, `credit_card:${giftc.id}`), /gift card cannot pay/);
  await assert.rejects(pay(giftc.id, `bank_account:${bank.id}`), /gift card is not paid off/);
  assert.deepEqual([Number((await get('credit_cards', visa.id)).balance), Number((await get('credit_cards', giftc.id)).balance), Number((await get('bank_accounts', bank.id)).balance)], [200, 50, 500]);
  const ok = await pay(visa.id, `bank_account:${bank.id}`);
  assert.equal(ok.transaction.description, 'Payment to Pay Visa');
  assert.deepEqual([Number((await get('credit_cards', visa.id)).balance), Number((await get('bank_accounts', bank.id)).balance)], [180, 480]);
});

test('the payment form names its source account by kind and id, together or apart, as text or number', () => {
  const lists = { bankAccounts: [{ id: 'chq1', name: 'Chequing' }, { id: 7, name: 'Old numbered' }], creditCards: [{ id: 'v1', name: 'Visa' }] };
  const src = (f) => M.paymentSourceOf(f, lists);
  assert.deepEqual(src({ paymentSource: 'bank_account', paymentSourceId: 'chq1' }), { sourceType: 'bank_account', sourceId: 'chq1', source: 'bank_account:chq1', sourceName: 'Chequing' });
  assert.equal(src({ paymentSource: 'bank_account:chq1' }).source, 'bank_account:chq1');
  assert.equal(src({ paymentSource: 'bank_account', paymentSourceId: '7' }).sourceName, 'Old numbered');
  assert.equal(src({ paymentSource: 'credit_card', paymentSourceId: 'v1' }).sourceName, 'Visa');
  for (const f of [{}, { paymentSource: 'bank_account' }, { paymentSource: 'bank_account', paymentSourceId: '' }, { paymentSource: '', paymentSourceId: 'chq1' }, { paymentSource: 'loan', paymentSourceId: 'x' }]) {
    assert.throws(() => src(f), /Choose the account it is paid from/);
  }
  assert.throws(() => src({ paymentSource: 'bank_account', paymentSourceId: 'gone' }), /no longer exists/);
});

test('undoing a payment also puts back the dates the payment moved, unless they were changed again since', async () => {
  const src = await add('bank_accounts', { name: 'Undo Bank', balance: 3000 });
  const mk = () => add('loans', { name: 'Undo loan', balance: 1000, payment_amount: 100, next_payment_date: '2026-12-01' });
  const payIt = async (loan) => M.recordLoanPayment({ loanId: loan.id, amount: 100, source: `bank_account:${src.id}`, date: '2026-11-23',
    updates: [{ table: 'loans', id: loan.id, values: { next_payment_date: '2027-01-01', last_payment_date: '2026-11-23' } }] }, await accounts());
  const one = await mk();
  const paid = await payIt(one);
  let row = await get('loans', one.id);
  assert.deepEqual([row.next_payment_date, row.last_payment_date], ['2027-01-01', '2026-11-23']);
  await M.reverseTransaction(paid.transaction.id);
  row = await get('loans', one.id);
  assert.deepEqual([row.next_payment_date, row.last_payment_date ?? null], ['2026-12-01', null]);
  await M.reverseTransaction(paid.transaction.id); // safe to repeat
  assert.equal((await get('loans', one.id)).next_payment_date, '2026-12-01');
  // The date was changed by hand after the payment: undo leaves that newer date alone.
  const two = await mk();
  const paid2 = await payIt(two);
  await db.from('loans').update({ next_payment_date: '2027-02-15' }).eq('id', two.id);
  await M.reverseTransaction(paid2.transaction.id);
  row = await get('loans', two.id);
  assert.deepEqual([row.next_payment_date, row.last_payment_date ?? null], ['2027-02-15', null]);
  // A balance cannot be slipped in next to a payment, and nothing of that step is saved.
  await assert.rejects(M.recordLoanPayment({ loanId: two.id, amount: 100, source: `bank_account:${src.id}`, date: '2026-11-23',
    updates: [{ table: 'loans', id: two.id, values: { balance: 5 } }] }, await accounts()), /cannot be set inside a payment/);
  assert.equal(Number((await get('loans', two.id)).balance), 1000);
  // The browser cannot write the undo record itself.
  const t = await add('transactions', { type: 'expense', amount: 1, date: '2026-11-23', description: 'x', status: 'active', _undo: [{ table: 'loans', id: two.id, before: { name: 'hacked' }, set: { name: 'Undo loan' } }] });
  assert.equal((await get('transactions', t.id))._undo, undefined);
});

test('categories: a name is needed, and the same name cannot be used twice for the same kind', async () => {
  const ins = (v) => db.from('categories').insert(v).select().single();
  const a = (await ins({ name: 'Pets', is_income: false })).data;
  assert.ok(a.id);
  assert.match((await ins({ name: ' pets ', is_income: false })).error.message, /already have a category called Pets/);
  assert.match((await ins({ name: '  ', is_income: false })).error.message, /Give the category a name/);
  const inc = (await ins({ name: 'Pets', is_income: true })).data;   // the income side may reuse the name
  assert.ok(inc.id);
  const b = (await ins({ name: 'Vet', is_income: false })).data;
  assert.match((await db.from('categories').update({ name: 'PETS' }).eq('id', b.id)).error.message, /already have a category called Pets/);
  assert.equal((await db.from('categories').update({ name: 'Pets', color: '#111111' }).eq('id', a.id)).error, null); // saving its own name is fine
  assert.equal((await get('categories', b.id)).name, 'Vet');
  // Two that already shared a name (from before this rule) can still have their colour changed, and one can be renamed apart.
  await api('/api/restore', { table: 'categories', rows: [{ id: 'twin-1', name: 'Twin', is_income: false }, { id: 'twin-2', name: 'Twin', is_income: false }] });
  assert.equal((await db.from('categories').update({ name: 'Twin', color: '#222222' }).eq('id', 'twin-1')).error, null);
  assert.equal((await db.from('categories').update({ name: 'Twin two' }).eq('id', 'twin-2')).error, null);
  assert.match((await db.from('categories').update({ name: ' ' }).eq('id', 'twin-1')).error.message, /Give the category a name/);
});

test('restoring a backup: everything comes back as it was, and a bad file changes nothing', async () => {
  const names = ['bank_accounts', 'credit_cards', 'loans', 'transactions', 'categories', 'bills', 'balance_points', 'snapshots', 'settings'];
  const dump = async () => Object.fromEntries(await Promise.all(names.map(async (t) => [t, ((await db.from(t).select('*')).data || []).sort((x, y) => String(x.id).localeCompare(String(y.id)))])));
  const before = await dump();
  assert.ok(before.transactions.length > 5 && before.balance_points.length > 0);
  // Bad files: nothing is removed.
  await assert.rejects(api('/api/restore-all', { confirm: 'REPLACE ALL MY DATA', data: {} }), /nothing in it/);
  await assert.rejects(api('/api/restore-all', { confirm: 'REPLACE ALL MY DATA', data: { transactions: 'x' } }), /not a backup/);
  await assert.rejects(api('/api/restore-all', { confirm: 'no', data: before }), /Confirm/);
  // A file that fails part way (a split that does not add up) leaves everything as it was.
  const broken = { ...before, transactions: [...before.transactions, { id: 'bad-split', type: 'expense', amount: 10, splits: [{ amount: 3 }, { amount: 4 }] }] };
  await assert.rejects(api('/api/restore-all', { confirm: 'REPLACE ALL MY DATA', data: broken }), /add up/);
  assert.deepEqual(await dump(), before);
  // Records made after the backup go; the backup comes back whole, with the balance history.
  const extra = await add('bank_accounts', { name: 'After the backup', balance: 5 });
  const done = await api('/api/restore-all', { confirm: 'REPLACE ALL MY DATA', data: before });
  assert.equal(done.restored.transactions, before.transactions.length);
  assert.equal(await get('bank_accounts', extra.id), null);
  assert.deepEqual(await dump(), before);
});

test('a card payment you record moves the due date to next month when it settles the bill that is due', () => {
  const c = (more) => ({ id: 'c', name: 'Visa', balance: 300, due_date: '2026-11-28', ...more });
  const f = M.cardDueAfterPayment;
  assert.equal(f(c(), '2026-11-23', 100), '2026-12-28');                 // paid a few days before it is due
  assert.equal(f(c(), '2026-11-30', 0), '2026-12-28');                   // paid late
  assert.equal(f(c({ due_date: '2026-08-28' }), '2026-11-23', 0), '2026-11-28'); // a date long past: the next one after the payment
  assert.equal(f(c({ due_date: '2027-01-31' }), '2027-01-20', 0), '2027-02-28'); // short month
  assert.equal(f(c({ due_date: '2026-12-28' }), '2026-11-23', 100), null); // more than 25 days ahead: an extra payment
  assert.equal(f(c({ due_date: null }), '2026-11-23', 0), null);
  assert.equal(f(c({ is_gift_card: true }), '2026-11-23', 0), null);
  const auto = { connected_payment_source: 'bank_account', connected_payment_source_id: 'b1' };
  assert.equal(f(c(auto), '2026-11-23', 100), null);                     // the automatic payment will take the rest
  assert.equal(f(c(auto), '2026-11-23', 0), '2026-12-28');               // nothing left for it to take
});

test('repeating dates: one rule for weekly, every two weeks, twice a month, every 2 months and monthly', () => {
  const n = S.nextDue;
  assert.equal(n('2026-11-23', 'weekly'), '2026-11-30');
  assert.equal(n('2026-11-23', 'biweekly'), '2026-12-07');
  assert.equal(n('2026-01-31', 'monthly'), '2026-02-28');
  assert.equal(n('2026-02-28', 'monthly', 31), '2026-03-31');
  assert.equal(n('2026-11-23', 'bimonthly'), '2027-01-23');
  // Twice a month: the 5th and the 20th, whichever of the two it starts on.
  assert.equal(n('2026-11-05', 'semimonthly'), '2026-11-20');
  assert.equal(n('2026-11-20', 'semimonthly'), '2026-12-05');
  assert.equal(n('2026-11-20', 'semimonthly', 5), '2026-12-05');
  // The 15th and the 30th: February ends early, March returns to the 30th.
  assert.equal(n('2026-02-15', 'semimonthly'), '2026-02-28');
  assert.equal(n('2026-02-28', 'semimonthly', 30), '2026-03-15');
  assert.equal(n('2026-03-15', 'semimonthly', 30), '2026-03-30');
  assert.equal(n('2026-01-31', 'semimonthly'), '2026-02-16');
  assert.equal(n('not a date', 'monthly'), null);
  assert.deepEqual(S.dueDatesBetween('2026-11-06', 'biweekly', undefined, '2026-11-10', '2026-11-30'), ['2026-11-20']);
});

test('month end counts pay and loan payments every time they fall in the month, and never more than is owed', () => {
  const today = new Date(2026, 10, 2);
  const m = F.monthEnd({ liquid: 0,
    incomeSchedules: [
      { amount: 1000, frequency: 'biweekly', next_date: '2026-11-06' },                    // the 6th and the 20th
      { amount: 500, frequency: 'weekly', next_date: '2026-11-03', recurring_duration_type: 'occurrences', recurring_occurrences_total: 5, recurring_occurrences_completed: 3 }, // two left
      { amount: 70, frequency: 'weekly', next_date: '2026-11-03', recurring_duration_type: 'until_date', recurring_until_date: '2026-11-10' }, // the 3rd and the 10th
      { amount: 9, frequency: 'monthly', next_date: '2026-11-15', is_active: false },
    ],
    loans: [
      { payment_amount: 100, frequency: 'weekly', next_payment_date: '2026-11-04', balance: 250 },   // 100 + 100 + 50
      { payment_amount: 40, frequency: 'semimonthly', next_payment_date: '2026-11-05', balance: 1000 }, // the 5th and the 20th
      { payment_amount: 300, frequency: 'monthly', next_payment_date: '2026-11-25', balance: 0 },    // paid off
    ] }, today);
  assert.deepEqual([m.coming, m.going], [2000 + 1000 + 140, 250 + 80]);
});

test('undo still works after one of the accounts was removed: the money goes back to the one that is left', async () => {
  const bank = await add('bank_accounts', { name: 'Stays', balance: 500 });
  const old = await add('credit_cards', { name: 'Closed card', balance: 200, credit_limit: 1000 });
  const paid = await M.recordCardPayment({ cardId: old.id, amount: 150, source: `bank_account:${bank.id}`, date: '2026-11-23' }, await accounts());
  assert.equal(Number((await get('bank_accounts', bank.id)).balance), 350);
  await db.from('credit_cards').delete().eq('id', old.id);
  await M.reverseTransaction(paid.transaction.id);
  assert.equal(Number((await get('bank_accounts', bank.id)).balance), 500);
  assert.equal((await get('transactions', paid.transaction.id)).status, 'undone');
  await M.reverseTransaction(paid.transaction.id); // repeating changes nothing
  assert.equal(Number((await get('bank_accounts', bank.id)).balance), 500);
});

test('a plain edit cannot change the amount, kind, account or status of a transaction that moved money', async () => {
  const bank = await add('bank_accounts', { name: 'Edit Bank', balance: 500 });
  const spent = await M.recordExpense({ amount: 40, source: `bank_account:${bank.id}`, date: '2026-11-23', description: 'Edit test' }, await accounts());
  const id = spent.transaction.id;
  const edit = async (values) => (await db.from('transactions').update(values).eq('id', id)).error;
  for (const values of [{ amount: 4 }, { type: 'income' }, { payment_method_id: 'other' }, { status: 'undone' }])
    assert.match((await edit(values)).message, /moved money/);
  // What does not touch the money can be changed, and saving the same amount again is fine.
  assert.equal(await edit({ description: 'Edit test, renamed', notes: 'x', amount: 40, date: '2026-11-22' }), null);
  const t = await get('transactions', id);
  assert.deepEqual([t.amount, t.description, t.status], [40, 'Edit test, renamed', 'active']);
  assert.equal(Number((await get('bank_accounts', bank.id)).balance), 460);
  // Undo still works, and afterwards the line is only history.
  await M.reverseTransaction(id);
  assert.equal(Number((await get('bank_accounts', bank.id)).balance), 500);
});

test('money is recorded on a real day', async () => {
  const bank = await add('bank_accounts', { name: 'Date Bank', balance: 100 });
  const spend = async (date) => M.recordExpense({ amount: 1, source: `bank_account:${bank.id}`, date, description: 'Date test' }, await accounts());
  for (const bad of ['2026-02-31', '2026-13-01', 'yesterday', '23/11/2026']) await assert.rejects(spend(bad), /does not exist/);
  assert.equal(Number((await get('bank_accounts', bank.id)).balance), 100);
  assert.equal((await spend('2028-02-29')).transaction.date, '2028-02-29');
  // And for an amount above zero, whatever the browser sends.
  for (const amount of [0, -5, 'abc', null])
    await assert.rejects(api('/api/money', { legs: [{ table: 'bank_accounts', id: bank.id, delta: -1 }],
      rows: [{ table: 'transactions', values: { type: 'expense', amount, date: '2026-11-23', description: 'Bad amount', status: 'active' } }] }), /above zero/);
  assert.match((await spend(undefined)).transaction.date, /^\d{4}-\d{2}-\d{2}$/);
});

test('the server holds every balance to its own limit, whatever limit the browser sends', async () => {
  const plain = await add('bank_accounts', { name: 'No overdraft', balance: 100 });
  const od = await add('bank_accounts', { name: 'Overdraft 200', balance: 100, allows_overdraft: true, overdraft_limit: 200 });
  const gift = await add('credit_cards', { name: 'Gift 50', balance: 50, is_gift_card: true });
  const owed = await add('loans', { name: 'Small loan', balance: 80, payment_amount: 40 });
  const visa = await add('credit_cards', { name: 'Limit Visa', balance: 10, credit_limit: 500 });
  const out = (table, id, amount, more = {}) => api('/api/money', { legs: [{ table, id, delta: -amount, ...more }],
    rows: [{ table: 'transactions', values: { type: 'expense', amount, date: '2026-11-23', description: 'Limit test', status: 'active' } }] });
  // No limit sent, or a generous one: the account's own rule still applies.
  await assert.rejects(out('bank_accounts', plain.id, 150), /more than it can pay/);
  await assert.rejects(out('bank_accounts', plain.id, 150, { floor: -1000 }), /more than it can pay/);
  await assert.rejects(out('bank_accounts', od.id, 301, { floor: -5000 }), /overdraft limit/);
  await assert.rejects(out('credit_cards', gift.id, 51), /more than it can pay/);
  await assert.rejects(out('loans', owed.id, 81), /more than that/);
  assert.deepEqual([Number((await get('bank_accounts', plain.id)).balance), Number((await get('credit_cards', gift.id)).balance)], [100, 50]);
  // Inside the limits it goes through; a card payment above what is owed leaves the card in credit, as before.
  await out('bank_accounts', od.id, 300);
  assert.equal(Number((await get('bank_accounts', od.id)).balance), -200);
  await out('credit_cards', visa.id, 30);
  assert.equal(Number((await get('credit_cards', visa.id)).balance), -20);
  // Undo is not held to the limit: taking back a deposit may leave an account below zero.
  const dep = await M.recordIncome({ amount: 500, target: `bank_account:${plain.id}`, date: '2026-11-23', description: 'Deposit' }, await accounts());
  await out('bank_accounts', plain.id, 550);
  await M.reverseTransaction(dep.transaction.id);
  assert.equal(Number((await get('bank_accounts', plain.id)).balance), -450);
});

test('next 30 days lists every loan payment in the window, down to what is still owed', () => {
  const up = F.upcoming({ loans: [
    { id: 'w', name: 'Weekly', balance: 250, payment_amount: 100, frequency: 'weekly', next_payment_date: '2026-11-25' },
    { id: 'm', name: 'Monthly', balance: 5000, payment_amount: 300, frequency: 'monthly', next_payment_date: '2026-12-01' },
    { id: 'l', name: 'Late', balance: 900, payment_amount: 50, frequency: 'biweekly', next_payment_date: '2026-11-10' },
    { id: 'z', name: 'Paid off', balance: 0, payment_amount: 50, frequency: 'weekly', next_payment_date: '2026-11-25' },
  ] }, new Date(2026, 10, 23), 30);
  const of = (n) => up.filter((x) => x.name === n).map((x) => [x.date, x.amount, x.note]);
  assert.deepEqual(of('Weekly'), [['2026-11-25', 100, null], ['2026-12-02', 100, null], ['2026-12-09', 50, null]]);
  assert.deepEqual(of('Monthly'), [['2026-12-01', 300, null]]);
  assert.deepEqual(of('Late'), [['2026-11-10', 50, 'past due'], ['2026-11-24', 50, null], ['2026-12-08', 50, null], ['2026-12-22', 50, null]]);
  assert.deepEqual(of('Paid off'), []);
});

test('another account cannot see, change, move, undo or wipe this account\'s data', async () => {
  const mine = await add('bank_accounts', { name: 'Mine only', balance: 700 });
  const spent = await M.recordExpense({ amount: 20, source: `bank_account:${mine.id}`, date: '2026-11-23', description: 'Mine' }, await accounts());
  const { token } = await (await realFetch(base + '/api/dev-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'stranger@test.local' }) })).json();
  const as = async (path, body) => {
    const r = await realFetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const q = (table, action, more = {}) => as('/api/db', { table, action, filters: [['id', 'eq', mine.id]], or: [], order: [], ...more });
  // Reading: nothing of mine comes back, by id or in a full list.
  assert.deepEqual((await q('bank_accounts', 'select')).body.data, []);
  assert.equal(((await as('/api/db', { table: 'transactions', action: 'select', filters: [], or: [], order: [] })).body.data || []).length, 0);
  // Changing and deleting by id touch nothing.
  await q('bank_accounts', 'update', { values: { balance: 1, name: 'Taken' } });
  await q('bank_accounts', 'delete');
  // Writing a row under my id is refused.
  assert.equal((await as('/api/db', { table: 'bank_accounts', action: 'insert', values: { id: mine.id, name: 'Clash', balance: 0 }, filters: [], or: [], order: [] })).status, 409);
  assert.equal((await as('/api/db', { table: 'bank_accounts', action: 'upsert', values: { id: mine.id, name: 'Clash', balance: 0 }, filters: [], or: [], order: [] })).status, 409);
  // Money cannot be moved on my account, my transaction cannot be undone, my rows cannot be restored over.
  assert.equal((await as('/api/money', { legs: [{ table: 'bank_accounts', id: mine.id, delta: -5 }], rows: [] })).status, 404);
  assert.equal((await as(`/api/transactions/${spent.transaction.id}/reverse`, {})).status, 404);
  assert.equal((await as('/api/restore', { table: 'bank_accounts', rows: [{ id: mine.id, name: 'Clash', balance: 0 }] })).status, 409);
  assert.equal((await as('/api/restore-all', { confirm: 'REPLACE ALL MY DATA', data: { bank_accounts: [{ id: mine.id, name: 'Clash', balance: 0 }] } })).status, 409);
  // Their own reset and restore leave my data alone.
  assert.equal((await as('/api/restore-all', { confirm: 'REPLACE ALL MY DATA', data: { bank_accounts: [{ id: 'theirs-1', name: 'Theirs', balance: 3 }] } })).status, 200);
  assert.equal((await as('/api/reset', { confirm: 'DELETE ALL MY DATA' })).status, 200);
  const row = await get('bank_accounts', mine.id);
  assert.deepEqual([row.name, Number(row.balance)], ['Mine only', 680]);
  assert.equal((await get('transactions', spent.transaction.id)).status, 'active');
  // No token, or a made-up one: nothing.
  const bare = await realFetch(base + '/api/db', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer nope' }, body: JSON.stringify({ table: 'bank_accounts', action: 'select', filters: [] }) });
  assert.equal(bare.status, 401);
});

test('the transaction list finds everything that involved an account, card or loan', async () => {
  const bank = await add('bank_accounts', { name: 'Filter Bank', balance: 2000 });
  const other = await add('bank_accounts', { name: 'Filter Savings', balance: 0 });
  const visa = await add('credit_cards', { name: 'Filter Visa', balance: 0, credit_limit: 1000 });
  const car = await add('loans', { name: 'Filter loan', balance: 500, payment_amount: 100 });
  const src = `bank_account:${bank.id}`;
  await M.recordExpense({ amount: 10, source: src, date: '2026-11-23', description: 'From the bank' }, await accounts());
  await M.recordExpense({ amount: 20, source: `credit_card:${visa.id}`, date: '2026-11-23', description: 'On the card' }, await accounts());
  await M.recordIncome({ amount: 30, target: src, date: '2026-11-23', description: 'Pay' }, await accounts());
  await M.recordTransfer({ amount: 40, from: src, to: `bank_account:${other.id}`, date: '2026-11-23', description: 'To savings' }, await accounts());
  await M.recordCardPayment({ cardId: visa.id, amount: 20, source: src, date: '2026-11-23' }, await accounts());
  await M.recordLoanPayment({ loanId: car.id, amount: 100, source: src, date: '2026-11-23' }, await accounts());
  const all = (await db.from('transactions').select('*')).data;
  const found = (table, id) => all.filter((t) => S.touchesAccount(t, table, id)).map((t) => t.description).sort();
  assert.deepEqual(found('bank_accounts', bank.id), ['From the bank', 'Pay', 'Payment to Filter Visa', 'Payment to Filter loan', 'To savings']);
  assert.deepEqual(found('bank_accounts', other.id), ['To savings']);
  assert.deepEqual(found('credit_cards', visa.id), ['On the card', 'Payment to Filter Visa']);
  assert.deepEqual(found('loans', car.id), ['Payment to Filter loan']);
  assert.deepEqual(found('loans', 'nothing'), []);
});

test('deleting a category takes what was learned for it along, and its budget is no longer shown', async () => {
  const cat = (await db.from('categories').insert({ name: 'Hobby', is_income: false }).select().single()).data;
  const keep = (await db.from('categories').insert({ name: 'Garden', is_income: false }).select().single()).data;
  const bank = await add('bank_accounts', { name: 'Hobby Bank', balance: 500 });
  const buy = async (description, c) => M.recordExpense({ amount: 5, source: `bank_account:${bank.id}`, date: '2026-11-23', description, category_id: c.id, category_name: c.name }, await accounts());
  await buy('HOBBY SHOP 12', cat);
  await buy('GARDEN CENTRE', keep);
  const rules = async () => ((await db.from('category_rules').select('*')).data || []).filter((r) => [cat.id, keep.id].includes(r.category_id)).map((r) => r.category_name).sort();
  assert.deepEqual(await rules(), ['Garden', 'Hobby']);
  await db.from('categories').delete().eq('id', cat.id);
  assert.deepEqual(await rules(), ['Garden']);
  const tx = (await db.from('transactions').select('*')).data;
  const cats = (await db.from('categories').select('*')).data;
  const shown = S.budgetMonth(tx, { [cat.id]: 50, [keep.id]: 80 }, cats, '2026-11', new Date(2026, 10, 23)).map((b) => b.name);
  assert.deepEqual(shown, ['Garden']);
});

test('removing an account turns off automatic payment on the loans and cards that used it', async () => {
  const gone = await add('bank_accounts', { name: 'Closing', balance: 0 });
  const stays = await add('bank_accounts', { name: 'Open', balance: 0 });
  const link = (id) => ({ connected_payment_source: 'bank_account', connected_payment_source_id: id });
  const l1 = await add('loans', { name: 'Auto A', balance: 100, payment_amount: 10, ...link(gone.id) });
  const l2 = await add('loans', { name: 'Auto B', balance: 100, payment_amount: 10, ...link(stays.id) });
  const c1 = await add('credit_cards', { name: 'Auto card', balance: 50, ...link(gone.id) });
  await db.from('bank_accounts').delete().eq('id', gone.id);
  const src = async (t, id) => { const r = await get(t, id); return [r.connected_payment_source ?? null, r.connected_payment_source_id ?? null]; };
  assert.deepEqual(await src('loans', l1.id), [null, null]);
  assert.deepEqual(await src('credit_cards', c1.id), [null, null]);
  assert.deepEqual(await src('loans', l2.id), ['bank_account', stays.id]);
});

test('only one account is the main one', async () => {
  const mains = async () => ((await db.from('bank_accounts').select('*')).data || []).filter((a) => a.is_primary).map((a) => a.name);
  const a = await add('bank_accounts', { name: 'Main A', balance: 0, is_primary: true });
  assert.deepEqual(await mains(), ['Main A']);
  const b = await add('bank_accounts', { name: 'Main B', balance: 0, is_primary: true });
  assert.deepEqual(await mains(), ['Main B']);
  await db.from('bank_accounts').update({ is_primary: true }).eq('id', a.id);
  assert.deepEqual(await mains(), ['Main A']);
  await db.from('bank_accounts').update({ name: 'Main B, renamed' }).eq('id', b.id); // an edit that does not touch the mark
  assert.deepEqual(await mains(), ['Main A']);
});

test('figures on accounts, cards and loans must be numbers', async () => {
  const ins = async (t, v) => (await db.from(t).insert(v).select().single());
  assert.match((await ins('bank_accounts', { name: 'Bad', balance: 'lots' })).error.message, /balance as a number/);
  assert.match((await ins('credit_cards', { name: 'Bad', balance: 10, credit_limit: -5 })).error.message, /credit limit/);
  assert.match((await ins('loans', { name: 'Bad', balance: 10, payment_amount: 'x' })).error.message, /payment amount/);
  const ok = (await ins('bank_accounts', { name: 'Fine', balance: '12.345', overdraft_limit: '' })).data;
  assert.equal(ok.balance, 12.35);                       // text from a form is kept as a number, to the cent
  const neg = (await ins('bank_accounts', { name: 'Overdrawn', balance: -40 })).data;
  assert.equal(neg.balance, -40);                        // a balance may be below zero
  assert.match((await db.from('bank_accounts').update({ balance: 'NaN' }).eq('id', ok.id)).error.message, /balance as a number/);
  assert.equal((await get('bank_accounts', ok.id)).balance, 12.35);
});

test('repeating dates always move forward and land the right number of times a year, from any starting day', () => {
  const perYear = { weekly: [52, 53], biweekly: [26, 27], semimonthly: [24, 24], monthly: [12, 12], bimonthly: [6, 6], quarterly: [4, 4], yearly: [1, 1] };
  for (const [freq, [lo, hi]] of Object.entries(perYear)) {
    for (let i = 0; i < 366; i++) {
      const start = new Date(2027, 0, 1 + i);
      const first = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-${String(start.getDate()).padStart(2, '0')}`;
      const anchor = start.getDate();
      const end = `${start.getFullYear() + 1}-${first.slice(5)}`;
      let d = first, n = 0;
      while (d < end && n < 400) {
        const next = S.nextDue(d, freq, anchor);
        assert.ok(next > d, `${freq} from ${d} went to ${next}`);
        assert.match(next, /^\d{4}-\d{2}-\d{2}$/);
        d = next; n++;
      }
      // Feb 29 has no same day a year later; allow one either way there.
      const slack = first.slice(5) === '02-29' ? 1 : 0;
      assert.ok(n >= lo - slack && n <= hi + slack, `${freq} from ${first}: ${n} times in a year`);
    }
  }
});

test('undoing everything, in any order, puts every balance back to the cent', async () => {
  let seed = 20261123;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  const amt = () => Math.round((1 + rnd() * 90) * 100) / 100;
  const a = await add('bank_accounts', { name: 'Sweep A', balance: 5000 });
  const b = await add('bank_accounts', { name: 'Sweep B', balance: 5000, allows_overdraft: true, overdraft_limit: 500 });
  const card = await add('credit_cards', { name: 'Sweep card', balance: 2000, credit_limit: 9000 });
  const loan = await add('loans', { name: 'Sweep loan', balance: 4000, payment_amount: 100, interest_rate: 7.25, frequency: 'monthly' });
  const state = async () => Promise.all([['bank_accounts', a.id], ['bank_accounts', b.id], ['credit_cards', card.id], ['loans', loan.id]].map(async ([t, id]) => Math.round(Number((await get(t, id)).balance) * 100)));
  const before = await state();
  const banks = [`bank_account:${a.id}`, `bank_account:${b.id}`];
  const ids = [];
  for (let i = 0; i < 40; i++) {
    const acc = await accounts();
    const kind = pick(['expense', 'card expense', 'income', 'transfer', 'card payment', 'loan payment', 'refund']);
    const date = '2026-11-23', description = `Sweep ${i}`;
    let r;
    if (kind === 'expense') r = await M.recordExpense({ amount: amt(), source: pick(banks), date, description }, acc);
    else if (kind === 'card expense') r = await M.recordExpense({ amount: amt(), source: `credit_card:${card.id}`, date, description }, acc);
    else if (kind === 'income') r = await M.recordIncome({ amount: amt(), target: pick(banks), date, description }, acc);
    else if (kind === 'transfer') r = await M.recordTransfer({ amount: amt(), from: banks[0], to: banks[1], date, description }, acc);
    else if (kind === 'card payment') r = await M.recordCardPayment({ cardId: card.id, amount: amt(), source: pick(banks), date }, acc);
    else if (kind === 'loan payment') r = await M.recordLoanPayment({ loanId: loan.id, amount: amt(), source: pick(banks), date }, acc);
    else r = await M.recordRefund({ amount: amt(), target: `credit_card:${card.id}`, date, description }, acc);
    ids.push(r.transaction.id);
  }
  assert.notDeepEqual(await state(), before);
  while (ids.length) await M.reverseTransaction(ids.splice(Math.floor(rnd() * ids.length), 1)[0]);
  assert.deepEqual(await state(), before);
});

test('pay that repeats needs a source, an amount, a rhythm and a real next day', async () => {
  const ok = { source: 'Employer', amount: 2000, frequency: 'biweekly', start_date: '2026-11-27', next_date: '2026-11-27', is_active: true };
  const ins = async (more) => (await db.from('income_schedules').insert({ ...ok, ...more }).select().single());
  assert.match((await ins({ source: ' ' })).error.message, /who the pay is from/);
  assert.match((await ins({ amount: 0 })).error.message, /above zero/);
  assert.match((await ins({ frequency: 'sometimes' })).error.message, /how often/);
  assert.match((await ins({ next_date: '2026-02-30' })).error.message, /next pay day/);
  const row = (await ins({})).data;
  assert.ok(row.id);
  assert.match((await db.from('income_schedules').update({ amount: -5 }).eq('id', row.id)).error.message, /above zero/);
  // One that has ended is left alone, whatever it holds.
  assert.equal((await db.from('income_schedules').update({ is_active: false, next_date: null }).eq('id', row.id)).error, null);
});

test('month end takes off what each card payment will really take', () => {
  const today = new Date(2026, 10, 21);
  const going = (card) => F.monthEnd({ liquid: 0, creditCards: [{ balance: 300, due_date: '2026-11-30', minimum_payment: 25, ...card }] }, today).going;
  const auto = { connected_payment_source: 'bank_account', connected_payment_source_id: 'b' };
  assert.equal(going({}), 25);                                             // you pay it yourself: the minimum
  assert.equal(going({ minimum_payment: 0 }), 300);                        // no minimum known: the balance
  assert.equal(going(auto), 300);                                          // pays itself in full
  assert.equal(going({ ...auto, autopay_mode: 'minimum' }), 25);
  assert.equal(going({ ...auto, autopay_mode: 'fixed', autopay_fixed: 120 }), 120);
  assert.equal(going({ ...auto, autopay_mode: 'fixed', autopay_fixed: 900 }), 300); // never more than is owed
  assert.equal(going({ ...auto, due_date: '2026-12-02' }), 0);             // due after the month ends
  assert.equal(going({ minimum_payment: 500 }), 300);
});

test('due dates on cards and loans must be real days', async () => {
  const bad = async (t, v) => { const { error } = await db.from(t).insert(v).select().single(); return error && error.message; };
  assert.match(await bad('credit_cards', { name: 'Bad date card', balance: 0, due_date: '2026-02-31' }), /does not exist/);
  assert.match(await bad('loans', { name: 'Bad date loan', balance: 10, next_payment_date: 'soon' }), /does not exist/);
  const card = await add('credit_cards', { name: 'Real date card', balance: 0, due_date: '2026-12-28' });
  const { error } = await db.from('credit_cards').update({ due_date: '2026-13-01' }).eq('id', card.id);
  assert.match(error.message, /does not exist/);
  assert.equal((await get('credit_cards', card.id)).due_date, '2026-12-28');
  assert.equal((await db.from('credit_cards').update({ due_date: null }).eq('id', card.id)).error, null);
  await db.from('credit_cards').delete().eq('id', card.id);
});

test('a transaction saved or edited directly needs a real date too', async () => {
  const { error } = await db.from('transactions').insert({ type: 'expense', amount: 1, description: 'Bad day', date: '2026-02-30' }).select().single();
  assert.match(error.message, /does not exist/);
  const { data: t } = await db.from('transactions').insert({ type: 'expense', amount: 1, description: 'Good day', date: '2026-02-27T10:00:00Z' }).select().single();
  assert.match((await db.from('transactions').update({ date: 'yesterday' }).eq('id', t.id)).error.message, /does not exist/);
  assert.equal((await db.from('transactions').update({ date: '2026-02-28' }).eq('id', t.id)).error, null);
  await db.from('transactions').delete().eq('id', t.id);
});

test('savings goals: an account is never counted twice, and a date gives a monthly amount', async () => {
  const today = new Date(2026, 10, 23);
  const acc = { bankAccounts: [{ id: 'sv', balance: 1500 }], investments: [{ id: 'tf', balance: 200 }] };
  const g = P.goalsProgress([
    { id: 2, name: 'Trip', target: 2000, kept_in: 'bank_account:sv', created_at: '2026-02-01', date: '2027-03-23' },
    { id: 1, name: 'Cushion', target: 1000, kept_in: 'bank_account:sv', created_at: '2026-01-01' },
    { id: 3, name: 'Typed', target: 300, saved: 450, created_at: '2026-03-01' },
    { id: 4, name: 'Gone', target: 50, kept_in: 'bank_account:nope', created_at: '2026-04-01' },
    { id: 5, name: 'Late', target: 500, kept_in: 'investment:tf', created_at: '2026-05-01', date: '2026-10-01' },
  ], acc, today);
  const by = Object.fromEntries(g.map((x) => [x.name, x]));
  assert.deepEqual([by.Cushion.saved, by.Cushion.done], [1000, true]);         // made first, filled first
  assert.deepEqual([by.Trip.saved, by.Trip.left, by.Trip.monthly], [500, 1500, 375]); // four months away
  assert.deepEqual([by.Typed.saved, by.Typed.done], [300, true]);              // never more than the goal
  assert.deepEqual([by.Gone.saved, by.Gone.missing], [0, true]);
  assert.deepEqual([by.Late.saved, by.Late.late, by.Late.monthly], [200, true, 300]);
  assert.equal(P.goalsThisMonth(g), 675);
  // The server keeps the rules.
  const bad = async (t, v) => { const { error } = await db.from(t).insert(v).select().single(); return error && error.message; };
  assert.match(await bad('goals', { name: ' ', target: 10 }), /name/);
  assert.match(await bad('goals', { name: 'Car', target: 0 }), /above zero/);
  assert.match(await bad('goals', { name: 'Car', target: 10, date: '2027-02-30' }), /does not exist/);
  const goal = await add('goals', { name: 'Car', target: 10, date: '2027-02-28' });
  assert.match((await db.from('goals').update({ target: -5 }).eq('id', goal.id)).error.message, /above zero/);
  await db.from('goals').delete().eq('id', goal.id);
});

test('free at month end: budgets still to spend and goals come off, a coming bill is not taken twice', () => {
  const f = P.freeAtMonthEnd({ atEnd: 1000, goalNeed: 100,
    budgets: [{ category_id: 'food', left: 300 }, { category_id: 'tv', left: 50 }, { category_id: 'fun', left: -20 }],
    unpaidBills: [{ category_id: 'tv', amount: 30 }, { category_id: 'tv', amount: 40 }, { category_id: null, amount: 99 }] });
  assert.deepEqual(f, { free: 600, budgetLeft: 300, goalNeed: 100 });
});

test('bills: a changed charge is offered once, and a year of each bill adds up', () => {
  const bills = [
    { id: 1, key: 'netflix', name: 'Netflix', amount: 16.49, frequency: 'monthly', status: 'active' },
    { id: 2, key: 'gym', name: 'Gym', amount: 30, frequency: 'biweekly', status: 'active' },
    { id: 3, key: 'spotify', name: 'Spotify', amount: 11, frequency: 'monthly', status: 'active', price_seen: 12.5 },
    { id: 4, key: 'hydro', name: 'Hydro', amount: 80, frequency: 'monthly', status: 'ignored' },
  ];
  const tx = [
    { type: 'expense', description: 'NETFLIX', amount: 16.49, date: '2026-10-05' },
    { type: 'expense', description: 'Netflix', amount: 18.99, date: '2026-11-05' },
    { type: 'expense', description: 'Netflix', amount: 99, date: '2026-11-20', status: 'undone' },
    { type: 'expense', description: 'Gym', amount: 30.2, date: '2026-11-10' },   // within 50 cents
    { type: 'expense', description: 'Spotify', amount: 12.5, date: '2026-11-11' }, // already answered
    { type: 'expense', description: 'Hydro', amount: 140, date: '2026-11-12' },
  ];
  const c = P.priceChanges(bills, tx);
  assert.deepEqual(c.map((x) => [x.bill.name, x.was, x.now, x.up, x.date]), [['Netflix', 16.49, 18.99, true, '2026-11-05']]);
  assert.deepEqual(bills.map(P.yearlyCost), [197.88, 780, 132, 960]);
});

test('credit scores: latest per bureau with its change, and only real scores are kept', async () => {
  const s = P.scoreSummary([
    { bureau: 'Equifax', score: 700, date: '2026-09-01' }, { bureau: 'Equifax', score: 712, date: '2026-11-01' },
    { bureau: 'TransUnion', score: 690, date: '2026-10-15' },
  ]);
  assert.deepEqual(s, [{ bureau: 'Equifax', score: 712, date: '2026-11-01', change: 12, count: 2 }, { bureau: 'TransUnion', score: 690, date: '2026-10-15', change: null, count: 1 }]);
  assert.deepEqual([759, 760, 660, 559].map(P.scoreBand), ['Very good', 'Excellent', 'Good', 'Poor']);
  const bad = async (v) => { const { error } = await db.from('credit_scores').insert(v).select().single(); return error && error.message; };
  assert.match(await bad({ bureau: 'Equifax', score: 950, date: '2026-11-01' }), /300 to 900/);
  assert.match(await bad({ bureau: 'Equifax', score: 701.5, date: '2026-11-01' }), /300 to 900/);
  assert.match(await bad({ bureau: '', score: 700, date: '2026-11-01' }), /bureau/);
  assert.match(await bad({ bureau: 'Equifax', score: 700, date: '2999-01-01' }), /not come yet/);
  const row = await add('credit_scores', { bureau: 'Equifax', score: 700, date: '2026-11-01' });
  assert.equal((await get('credit_scores', row.id)).score, 700);
  await db.from('credit_scores').delete().eq('id', row.id);
});

test('pay split: one pay lands in up to three accounts, stays one line, and one undo puts it all back', async () => {
  const main = await add('bank_accounts', { name: 'Pay main', balance: 100 });
  const save = await add('bank_accounts', { name: 'Pay savings', balance: 0 });
  const bills = await add('bank_accounts', { name: 'Pay bills', balance: 10 });
  const accounts = [main, save, bills];
  const parts = M.payParts(2000, main.id, [{ account_id: save.id, amount: 300 }, { account_id: bills.id, amount: 450.5 }], accounts);
  assert.deepEqual(parts.map((p) => [p.name, p.amount]), [['Pay main', 1249.5], ['Pay savings', 300], ['Pay bills', 450.5]]);
  // An account that is gone, the main one again, a repeat and a third extra are left out: their share stays in the main account.
  assert.deepEqual(M.payParts(2000, main.id, [{ account_id: 'gone', amount: 5 }, { account_id: main.id, amount: 5 }], accounts).map((p) => p.amount), [2000]);
  assert.deepEqual(M.payParts(2000, main.id, [{ account_id: save.id, amount: 5 }, { account_id: save.id, amount: 7 }, { account_id: bills.id, amount: 9 }], accounts).map((p) => p.amount), [1995, 5]);
  assert.throws(() => M.payParts(500, main.id, [{ account_id: save.id, amount: 500 }], accounts), /leave something/);
  assert.throws(() => M.payParts(500, 'nope', [], accounts), /Choose the account/);

  const r = await M.recordIncome({ amount: 2000, target: `bank_account:${main.id}`, parts, date: '2026-11-20', source_name: 'Split employer' }, { bankAccounts: accounts });
  const line = r.rows.find((x) => x.type === 'income');
  assert.deepEqual([(await get('bank_accounts', main.id)).balance, (await get('bank_accounts', save.id)).balance, (await get('bank_accounts', bills.id)).balance], [1349.5, 300, 460.5]);
  assert.equal(line.amount, 2000);
  assert.deepEqual(line.deposits.map((d) => d.amount), [1249.5, 300, 450.5]);
  assert.ok([main, save, bills].every((a) => S.touchesAccount(line, 'bank_accounts', a.id)));
  await assert.rejects(M.recordIncome({ amount: 2000, target: `bank_account:${main.id}`, parts: parts.slice(0, 2), date: '2026-11-20', source_name: 'x' }, { bankAccounts: accounts }), /add up/);
  await api(`/api/transactions/${line.id}/reverse`, {});
  assert.deepEqual([(await get('bank_accounts', main.id)).balance, (await get('bank_accounts', save.id)).balance, (await get('bank_accounts', bills.id)).balance], [100, 0, 10]);

  // The server keeps the rule on the schedule itself.
  const sc = (splits, more) => db.from('income_schedules').insert({ source: 'Split employer', amount: 2000, frequency: 'biweekly', next_date: '2026-12-04', deposit_account_id: main.id, is_active: true, splits, ...more }).select().single();
  assert.match((await sc([{ account_id: main.id, amount: 5 }])).error.message, /different account/);
  assert.match((await sc([{ account_id: save.id, amount: 5 }, { account_id: save.id, amount: 5 }])).error.message, /different account/);
  assert.match((await sc([{ account_id: save.id, amount: 0 }])).error.message, /above zero/);
  assert.match((await sc([{ account_id: save.id, amount: 1500 }, { account_id: bills.id, amount: 500 }])).error.message, /leave something/);
  assert.match((await sc([{ account_id: save.id, amount: 1 }, { account_id: bills.id, amount: 1 }, { account_id: 'x', amount: 1 }])).error.message, /two other accounts/);
  const ok = await sc([{ account_id: save.id, amount: 300 }]);
  assert.equal(ok.error, null);
  await db.from('income_schedules').delete().eq('id', ok.data.id);
  for (const a of accounts) await db.from('bank_accounts').delete().eq('id', a.id);
});

test('charges to check: far above the usual, or the same charge twice in a day', () => {
  const today = new Date(2026, 10, 23);
  const e = (id, description, amount, date, more) => ({ id, type: 'expense', description, amount, date, payment_method_id: 'visa', ...more });
  const tx = [
    e(1, 'Hydro One', 80, '2026-08-10'), e(2, 'Hydro One', 85, '2026-09-10'), e(3, 'Hydro One', 82, '2026-10-10'), e(4, 'Hydro One', 190, '2026-11-12'),
    e(5, 'Coffee Bar', 4, '2026-11-01'), e(6, 'Coffee Bar', 4, '2026-11-05'), e(7, 'Coffee Bar', 4, '2026-11-08'), e(8, 'Coffee Bar', 12, '2026-11-20'), // three times the usual, but only $8 more
    e(9, 'New Shop', 900, '2026-11-21'),                                            // nothing to compare with
    e(10, 'Parking Lot', 15, '2026-11-22'), e(11, 'PARKING LOT', 15, '2026-11-22'), // twice in a day
    e(12, 'Parking Lot', 15, '2026-11-22', { payment_method_id: 'chq' }),           // another account
    e(13, 'Old Double', 9, '2026-10-01'), e(14, 'Old Double', 9, '2026-10-01'),     // too long ago
    e(15, 'Hydro One', 400, '2026-11-15', { status: 'undone' }),
  ];
  const c = P.chargesToCheck(tx, today);
  assert.deepEqual(c.map((x) => [x.kind, x.title, x.amount, x.usual || x.count]), [['double', 'Parking Lot', 15, 2], ['unusual', 'Hydro One', 190, 82]]);
  assert.deepEqual(P.chargesToCheck(tx, today, [c[0].id]).map((x) => x.kind), ['unusual']);
  // "Seen" still holds when the lines come back with new ids (the bank statement replacing an email line).
  const renumbered = tx.map((t) => ({ ...t, id: t.id + 100 }));
  assert.deepEqual(P.chargesToCheck(renumbered, today, c.map((x) => x.id)), []);
  // A Seen saved before ids named the merchant still counts.
  assert.deepEqual(P.chargesToCheck(tx, today, ['double:10+11', 'unusual:4']), []);
});

test('changing a purchase: the old line is taken back and the new one recorded in one step', async () => {
  const chq = await add('bank_accounts', { name: 'Edit chequing', balance: 500 });
  const visa = await add('credit_cards', { name: 'Edit visa', balance: 100, credit_limit: 1000 });
  const accounts = { bankAccounts: [chq], creditCards: [visa] };
  const first = await M.recordExpense({ amount: 40, source: `bank_account:${chq.id}`, date: '2026-11-20', description: 'Edit shop' }, accounts);
  assert.equal((await get('bank_accounts', chq.id)).balance, 460);
  // Wrong amount and wrong account: it was 45 on the card.
  const second = await M.replaceTransaction(first.transaction.id, () => M.recordExpense({ amount: 45, source: `credit_card:${visa.id}`, date: '2026-11-21', description: 'Edit shop' }, accounts));
  assert.deepEqual([(await get('bank_accounts', chq.id)).balance, (await get('credit_cards', visa.id)).balance], [500, 145]);
  assert.equal((await get('transactions', first.transaction.id)).status, 'deleted');
  assert.deepEqual([second.transaction.amount, second.transaction.date, second.transaction.status], [45, '2026-11-21', 'active']);
  // A change that cannot be saved leaves the old line and the balances as they were.
  await assert.rejects(M.replaceTransaction(second.transaction.id, () => M.recordExpense({ amount: 45, source: `credit_card:${visa.id}`, date: '2026-02-31', description: 'Edit shop' }, accounts)), /does not exist/);
  assert.deepEqual([(await get('transactions', second.transaction.id)).status, (await get('credit_cards', visa.id)).balance], ['active', 145]);
  // The description and category change in place; the amount of a line that moved money does not.
  assert.equal((await db.from('transactions').update({ description: 'Edit shop renamed', notes: 'gift' }).eq('id', second.transaction.id)).error, null);
  assert.match((await db.from('transactions').update({ amount: 1 }).eq('id', second.transaction.id)).error.message, /moved money/);
  await api(`/api/transactions/${second.transaction.id}/reverse`, {});
  await db.from('bank_accounts').delete().eq('id', chq.id); await db.from('credit_cards').delete().eq('id', visa.id);
});

test('paying through a service with a fee: the fee, what each card gives back, and which comes out ahead', async () => {
  const cards = [{ id: 'a', name: 'Plain 1%', reward_percent: 1 }, { id: 'b', name: 'Cash Back', reward_percent: 2 },
    { id: 'c', name: 'Bills 4%', reward_percent: 1, reward_bills_percent: 4 }, { id: 'd', name: 'No rewards' }, { id: 'g', name: 'Gift', is_gift_card: true, reward_percent: 9 }];
  const c = P.throughCost(600, 1.75, cards);
  assert.deepEqual([c.fee, c.charged], [10.5, 610.5]);
  assert.deepEqual(c.options.map((o) => [o.name, o.reward, o.net]), [['Bills 4%', 24.42, 13.92], ['Cash Back', 12.21, 1.71], ['Plain 1%', 6.11, -4.39], ['No rewards', 0, -10.5]]);
  assert.equal(c.best.name, 'Bills 4%');
  assert.equal(P.throughCost(600, 1.75, [cards[3]]).best, null);
  // About what a card gave back in a month.
  const tx = [
    { type: 'expense', amount: 100, date: '2026-11-03', payment_method: 'credit_card', payment_method_id: 'c' },
    { type: 'refund', amount: 20, date: '2026-11-04', payment_method: 'credit_card', payment_method_id: 'c' },
    { type: 'loan_payment', loan_id: 'l', amount: 600, date: '2026-11-05', payment_method: 'credit_card', payment_method_id: 'c' },
    { type: 'expense', amount: 10.5, date: '2026-11-05', payment_method: 'credit_card', payment_method_id: 'c', through_fee_for: 'x' },
    { type: 'expense', amount: 999, date: '2026-11-06', payment_method: 'credit_card', payment_method_id: 'c', status: 'undone' },
    { type: 'expense', amount: 50, date: '2026-10-06', payment_method: 'credit_card', payment_method_id: 'c' },
    { type: 'expense', amount: 50, date: '2026-11-06', payment_method: 'credit_card', payment_method_id: 'b' },
  ];
  assert.equal(P.rewardsEarned(cards[2], tx, '2026-11'), 25.22); // 1.00 - 0.20 + 24.00 + 0.42
  // The server keeps percentages sensible.
  const bad = async (t, v) => { const { error } = await db.from(t).insert(v).select().single(); return error && error.message; };
  assert.match(await bad('credit_cards', { name: 'Too generous', balance: 0, reward_percent: 40 }), /0 to 10/);
  assert.match(await bad('loans', { name: 'Odd fee', balance: 10, fee_percent: -1 }), /0 to 10/);
  const card = await add('credit_cards', { name: 'Rewards card', balance: 0, reward_percent: 2, reward_bills_percent: 4 });
  assert.match((await db.from('credit_cards').update({ reward_bills_percent: 'lots' }).eq('id', card.id)).error.message, /0 to 10/);
  await db.from('credit_cards').delete().eq('id', card.id);
});

test('paying debt down: the order, when each debt ends, and what the extra saves', () => {
  const debts = [{ id: 'visa', name: 'Visa', balance: 1000, rate: 20, min: 50 }, { id: 'car', name: 'Car', balance: 5000, rate: 6, min: 200 }, { id: 'small', name: 'Store card', balance: 300, rate: 0, min: 25 }, { id: 'none', name: 'Paid', balance: 0, rate: 9, min: 10 }];
  const base = P.payoffPlan(debts, 0, 'rate', false);
  const fast = P.payoffPlan(debts, 200, 'rate', true);
  const small = P.payoffPlan(debts, 200, 'small', true);
  assert.equal(fast.total, 6300);
  assert.ok(fast.months < base.months && fast.interest < base.interest);
  assert.equal(fast.cleared[0].name, 'Visa');           // the highest rate gets the extra first
  assert.equal(small.cleared[0].name, 'Store card');    // or the smallest balance
  assert.ok(small.interest >= fast.interest);
  assert.equal(fast.cleared.length, 3);
  // A debt with no interest and no extra: balance over payment, to the month.
  assert.deepEqual([P.payoffPlan([debts[2]], 0).months, P.payoffPlan([debts[2]], 0).interest], [12, 0]);
  // A payment that does not cover the interest never ends.
  const stuck = P.payoffPlan([{ id: 'x', name: 'Stuck', balance: 10000, rate: 24, min: 100 }], 0);
  assert.deepEqual([stuck.months, stuck.stuck], [null, ['Stuck']]);
  assert.deepEqual(P.payoffPlan([], 100).months, 0);
});

test('the weeks ahead: what is left after each day, with pay in and only cash payments out', () => {
  const today = new Date(2026, 10, 23);
  const c = P.cashCalendar({ liquid: 500, pay: [{ name: 'Acme', amount: 2000, dates: ['2026-11-27', '2026-12-11'] }],
    items: [
      { date: '2026-11-20', name: 'Late loan', amount: 300, kind: 'loan', cash: true, auto: false },     // past due: counts today
      { date: '2026-11-25', name: 'Rent', amount: 1500, kind: 'bill', cash: true, auto: false },
      { date: '2026-11-25', name: 'Netflix', amount: 19, kind: 'bill', cash: false, auto: true },         // on a card
      { date: '2026-11-27', name: 'Visa', amount: 400, kind: 'card', cash: true, auto: true },
      { date: '2026-12-01', name: 'Promo ends', amount: null, kind: 'promo_end' },
    ] }, today);
  assert.deepEqual(c.days.map((x) => [x.date, x.balance]), [['2026-11-23', 200], ['2026-11-25', -1300], ['2026-11-27', 300], ['2026-12-11', 2300]]);
  assert.deepEqual(c.lowest, { date: '2026-11-25', balance: -1300 });
  assert.deepEqual(c.days[2].entries.map((e) => e.amount), [2000, -400]);
  assert.deepEqual(P.cashCalendar({ liquid: 80 }, today), { days: [], lowest: { date: '2026-11-23', balance: 80 } });
  // The upcoming list says which payments take cash.
  const up = F.upcoming({ creditCards: [{ id: 'v', name: 'Visa', balance: 100, due_date: '2026-11-30' }], bankAccounts: [],
    loans: [{ id: 'l', name: 'Lease', balance: 900, payment_amount: 300, next_payment_date: '2026-11-28', connected_payment_source: 'credit_card', connected_payment_source_id: 'v' }],
    bills: [{ id: 'b', key: 'netflix', name: 'Netflix', amount: 19, frequency: 'monthly', next_date: '2026-11-29', status: 'active', payment_method: 'credit_card' }, { id: 'r', key: 'rent', name: 'Rent', amount: 1500, frequency: 'monthly', next_date: '2026-12-01', status: 'active' }], transactions: [] }, today, 14);
  assert.deepEqual(up.map((x) => [x.name, x.cash]), [['Lease', false], ['Netflix', false], ['Visa', true], ['Rent', true]]);
});

test('spending against your usual: only clear differences are kept', () => {
  const p = P.spendingPace({ food: 400, fun: 110, gas: 60, newcat: 300, tiny: 10 }, { food: 250, fun: 100, gas: 130, tiny: 2 });
  assert.deepEqual(p, [{ category_id: 'food', now: 400, usual: 250, diff: 150 }, { category_id: 'gas', now: 60, usual: 130, diff: -70 }]);
});

test('a service fee on a payment charged to a card is its own purchase, and only then', async () => {
  const visa = await add('credit_cards', { name: 'Fee visa', balance: 0, credit_limit: 5000 });
  const chq = await add('bank_accounts', { name: 'Fee chequing', balance: 1000 });
  const accounts = { bankAccounts: [chq], creditCards: [visa] };
  const lease = { id: 'lease1', name: 'Car lease', paid_through: 'Chexy', fee_percent: 1.75 };
  const r = await M.recordThroughFee({ item: lease, amount: 600, source: `credit_card:${visa.id}`, date: '2026-11-20', key: 'loan-fee:lease1:2026-11-20' }, accounts);
  assert.deepEqual([r.transaction.amount, r.transaction.description, r.transaction.category_name], [10.5, 'Chexy fee for Car lease', 'Fees']);
  assert.equal((await get('credit_cards', visa.id)).balance, 10.5);
  // The same due date is charged once.
  assert.equal((await M.recordThroughFee({ item: lease, amount: 600, source: `credit_card:${visa.id}`, date: '2026-11-20', key: 'loan-fee:lease1:2026-11-20' }, accounts)).repeated, true);
  assert.equal((await get('credit_cards', visa.id)).balance, 10.5);
  // Paid from the bank, or with no fee set: nothing is added.
  assert.equal(await M.recordThroughFee({ item: lease, amount: 600, source: `bank_account:${chq.id}`, date: '2026-11-20' }, accounts), null);
  assert.equal(await M.recordThroughFee({ item: { name: 'Plain' }, amount: 600, source: `credit_card:${visa.id}`, date: '2026-11-20' }, accounts), null);
  await api(`/api/transactions/${r.transaction.id}/reverse`, {});
  await db.from('credit_cards').delete().eq('id', visa.id); await db.from('bank_accounts').delete().eq('id', chq.id);
});

test('the year: money in, spending, interest and fees add up, and the files are safe to open', () => {
  const tx = [
    { type: 'income', amount: 2000, date: '2026-01-15', description: 'Acme (from schedule)', income_source: 'Acme' },
    { type: 'income', amount: 2000, date: '2026-02-15', description: 'Acme (from schedule)', income_source: 'Acme' },
    { type: 'income', amount: 50, date: '2026-03-01', description: 'Interest' },
    { type: 'expense', amount: 100, date: '2026-03-02', description: 'Loblaws', category_name: 'Groceries' },
    { type: 'refund', amount: 25, date: '2026-03-03', description: 'Loblaws', category_name: 'Groceries' },
    { type: 'expense', amount: 60, date: '2026-03-04', description: 'Mixed', splits: [{ category_name: 'Dining', amount: 40 }, { category_name: 'Groceries', amount: 20 }] },
    { type: 'expense', amount: 10.5, date: '2026-03-05', description: '=Chexy fee, "lease" car', category_name: 'Fees' },
    { type: 'expense', amount: 30, date: '2026-03-06', description: 'On a gift card', category_name: 'Dining', gift_card_id: 'g' },
    { type: 'loan_payment', amount: 400, date: '2026-03-07', description: 'Car', interest_amount: 61.25 },
    { type: 'expense', amount: 999, date: '2026-03-08', description: 'Undone', category_name: 'Dining', status: 'undone' },
    { type: 'expense', amount: 5, date: '2025-12-31', description: 'Last year', category_name: 'Dining' },
  ];
  const s = P.yearSummary(tx, 2026);
  assert.deepEqual(s.income, { total: 4050, by: [{ name: 'Acme', amount: 4000 }, { name: 'Interest', amount: 50 }] });
  assert.deepEqual(s.spending, { total: 145.5, by: [{ name: 'Groceries', amount: 95 }, { name: 'Dining', amount: 40 }, { name: 'Fees', amount: 10.5 }] });
  assert.deepEqual([s.interest, s.fees, s.lines.length], [61.25, 10.5, 9]);
  const f = P.yearFiles(s);
  assert.match(f.totals, /Money in,4050\r\n {2}Acme,4000/);
  assert.match(f.lines, /2026-03-05,Purchase,"'=Chexy fee, ""lease"" car",Fees,10.5/); // not run as a formula, quotes kept
  assert.match(f.lines, /2026-03-07,Loan payment,Car,,400,,61.25,/);
  assert.equal(P.toCsv([['a', null, 1.5, '-5 off', 'line\nbreak']]), 'a,,1.5,\'-5 off,"line\nbreak"\r\n');
});

test('card rewards by category: a category with its own rate uses it, split purchases part by part', async () => {
  const card = { id: 'c', reward_percent: 1, reward_bills_percent: 2, reward_rules: [{ category_id: 'groc', percent: 4 }] };
  assert.deepEqual([P.rewardRate(card), P.rewardRate(card, false, 'groc'), P.rewardRate(card, false, 'fun'), P.rewardRate(card, true, 'groc')], [1, 4, 1, 2]);
  const on = { payment_method: 'credit_card', payment_method_id: 'c', date: '2026-11-05' };
  const tx = [{ ...on, type: 'expense', amount: 100, category_id: 'groc' }, { ...on, type: 'expense', amount: 100, category_id: 'fun' },
    { ...on, type: 'expense', amount: 50, splits: [{ category_id: 'groc', amount: 30 }, { category_id: 'fun', amount: 20 }] }, { ...on, type: 'refund', amount: 10, category_id: 'groc' }];
  assert.equal(P.rewardsEarned(card, tx, '2026-11'), 6); // 4.00 + 1.00 + 1.20 + 0.20 - 0.40
  const bad = async (v) => { const { error } = await db.from('credit_cards').insert({ name: 'Rules card', balance: 0, ...v }).select().single(); return error && error.message; };
  assert.match(await bad({ reward_rules: [{ category_id: 'a', percent: 4 }, { category_id: 'a', percent: 2 }] }), /different category/);
  assert.match(await bad({ reward_rules: [{ category_id: 'a', percent: 40 }] }), /0 to 10/);
  assert.match(await bad({ reward_rules: Array.from({ length: 7 }, (_, i) => ({ category_id: 'c' + i, percent: 1 })) }), /six categories/);
});

test('a card payment or transfer whose other side is not in the app changes only the side the app holds, and undoes cleanly', async () => {
  const before = { card: (await get('credit_cards', card.id)).balance, chq: (await get('bank_accounts', chq.id)).balance };
  const paid = await M.recordCardPayment({ cardId: card.id, amount: 7, source: 'outside', date: '2026-11-22', description: 'PAYMENT FROM 0164' }, await accounts());
  assert.equal(Math.round(((await get('credit_cards', card.id)).balance - before.card) * 100), -700);
  assert.equal((await get('bank_accounts', chq.id)).balance, before.chq);
  const line = await get('transactions', paid.transaction.id);
  assert.deepEqual([line.type, line.payment_method, line.payment_method_name], ['credit_card_payment', 'outside', 'An account not in the app']);
  const moved = await M.recordTransfer({ amount: 5, from: 'outside', to: `bank_account:${chq.id}`, date: '2026-11-22' }, await accounts());
  assert.equal(Math.round(((await get('bank_accounts', chq.id)).balance - before.chq) * 100), 500);
  await assert.rejects(M.recordTransfer({ amount: 1, from: 'outside', to: 'outside' }, await accounts()), /in the app/);
  await M.reverseTransaction(paid.transaction.id);
  await M.reverseTransaction(moved.transaction.id);
  assert.deepEqual([(await get('credit_cards', card.id)).balance, (await get('bank_accounts', chq.id)).balance], [before.card, before.chq]);
});

test('a line read from a picture is never refused for lack of money: the balance in the app was behind', async () => {
  const acct = await add('bank_accounts', { name: 'Behind', balance: 0 });
  const a = await accounts();
  await assert.rejects(M.recordExpense({ amount: 10, source: `bank_account:${acct.id}`, date: '2026-11-23', description: 'typed' }, a), /more than it can pay/);
  const out = await M.recordExpense({ amount: 10, source: `bank_account:${acct.id}`, date: '2026-11-23', description: 'scanned', key: 'shot:behind-1', extra: { from_screenshot: 'abc', in_snapshot: true } }, a);
  assert.ok(out.transaction && out.transaction.id);
  assert.equal(Number((await accounts()).bankAccounts.find((x) => x.id === acct.id).balance), -10);
});

// ---------- holdings that follow the market, room, and published details ----------
const facts = require(path.join(root, 'server', 'taxfacts.js')).facts(null);
const srv = require(path.join(root, 'server', 'server.js'));

test('an account that lists what it holds is worth its holdings at the market price, and moves when prices move', async () => {
  const inv = await add('investments', { name: 'Wealthsimple TFSA', kind: 'TFSA', balance: 100 });
  process.env.PRICE_STUB = JSON.stringify({ 'VEQT.TO': { price: 50, currency: 'CAD', name: 'Vanguard All-Equity' }, AAPL: { price: 200, currency: 'USD', name: 'Apple' } });
  const out = await api('/api/holdings', { id: inv.id, cash: 20, holdings: [{ symbol: 'VEQT', units: 10 }, { symbol: 'AAPL', units: 1, currency: 'USD' }, { name: 'Private fund', value: 300 }] });
  assert.equal(out.investment.balance, 500 + 280 + 300 + 20);
  assert.equal(out.unsure.length, 1);
  assert.equal((await get('investments', inv.id)).holdings.length, 3);
  // Prices move: the price is kept for five minutes, so the kept copies are cleared the way time would.
  srv.db.exec("DELETE FROM meta WHERE k LIKE 'px:%'");
  process.env.PRICE_STUB = JSON.stringify({ 'VEQT.TO': { price: 55, currency: 'CAD' }, AAPL: { price: 200, currency: 'USD' } });
  assert.equal((await api('/api/prices', {})).changed, 1);
  assert.equal((await get('investments', inv.id)).balance, 550 + 280 + 300 + 20);
  assert.equal((await api('/api/prices', {})).changed, 0);                          // nothing moved: nothing changes
  // The price service is down: the value stays, it is not zeroed.
  srv.db.exec("DELETE FROM meta WHERE k LIKE 'px:%'");
  process.env.PRICE_STUB = JSON.stringify({});
  await api('/api/prices', {});
  assert.equal((await get('investments', inv.id)).balance, 1150);
  // Net worth history has the day's value.
  const pts = (await db.from('balance_points').select('*')).data.filter((p) => String(p.account_id) === String(inv.id));
  assert.equal(pts.length, 1); assert.equal(pts[0].value, 1150);
  // Emptying the list keeps the last value; someone else's account is refused.
  await api('/api/holdings', { id: inv.id, holdings: [], cash: 0 });
  assert.equal((await get('investments', inv.id)).balance, 1150);
  await assert.rejects(api('/api/holdings', { id: 'not-mine', holdings: [] }), /not in the app/);
  const q = await api('/api/quote', { symbol: 'veqt' });
  assert.equal(q.quote, null);
  delete process.env.PRICE_STUB;
});

test('room left: one figure from the tax agency, less what went in since, with each kind following its own rule', () => {
  const inv = [{ id: 't1', kind: 'TFSA' }, { id: 't2', kind: 'TFSA' }, { id: 'r1', kind: 'RRSP' }, { id: 'f1', kind: 'FHSA' }, { id: 'b1', kind: 'Brokerage' }];
  const into = (id, amount, date) => ({ type: 'transfer', amount, date, transfer_to: 'investment', to_account_id: id, payment_method: 'bank_account', payment_method_id: 'chq', status: 'active' });
  const outOf = (id, amount, date) => ({ type: 'transfer', amount, date, transfer_to: 'bank_account', to_account_id: 'chq', payment_method: 'investment', payment_method_id: id, status: 'active' });
  const tx = [into('t1', 3000, '2026-01-01'), into('t2', 1000, '2026-03-05'), outOf('t1', 500, '2026-06-01'), into('b1', 9999, '2026-02-01'),
    { ...into('t1', 700, '2026-04-01'), status: 'undone' }, { ...into('t1', 200, '2026-05-01'), transfer_to: 'investment', payment_method: 'investment', payment_method_id: 't2' },
    into('t1', 250, '2027-02-01'), into('r1', 4000, '2026-02-10'), into('r1', 1000, '2027-01-15'), into('f1', 5000, '2026-07-01'), into('f1', 2000, '2027-03-01')];
  const mv = (k) => R.movements(k, inv, tx);
  assert.equal(mv('TFSA').length, 4);                      // the undone one and the move between two TFSAs do not count
  // TFSA in the same year: room on January 1 less what went in; a withdrawal does not come back until January 1.
  let r = R.room('TFSA', { room: 10000, as_of: '2026-01-01' }, mv('TFSA'), facts, '2026-11-26');
  assert.deepEqual([r.room, r.put_in, r.taken_out, r.over], [6000, 4000, 500, 0]);
  assert.equal(r.next.adds, null);                         // the 2027 limit is not announced
  // The next year: the limit is added when known, and the withdrawal comes back either way.
  r = R.room('TFSA', { room: 10000, as_of: '2026-01-01' }, mv('TFSA'), { ...facts, tfsa: { ...facts.tfsa, 2027: 7500 } }, '2027-02-15');
  assert.equal(r.room, 10000 - 4000 + 500 + 7500 - 250); assert.deepEqual(r.missing, []);
  r = R.room('TFSA', { room: 10000, as_of: '2026-01-01' }, mv('TFSA'), facts, '2027-02-15');
  assert.equal(r.room, 10000 - 4000 + 500 - 250); assert.deepEqual(r.missing, [2027]);
  // A figure for a day other than January 1 already counts that day.
  r = R.room('TFSA', { room: 5000, as_of: '2026-03-05' }, mv('TFSA'), facts, '2026-11-26');
  assert.equal(r.room, 5000);
  // Over the room: 1% a month on the amount over.
  r = R.room('TFSA', { room: 3500, as_of: '2026-01-01' }, mv('TFSA'), facts, '2026-11-26');
  assert.deepEqual([r.room, r.over, r.cost_month], [-500, 500, 5]);
  // RRSP: no new room without a new notice; the first $2,000 over is not taxed.
  r = R.room('RRSP', { room: 5000, as_of: '2026-01-01' }, mv('RRSP'), facts, '2027-02-01');
  assert.deepEqual([r.room, r.stale, r.over], [0, true, 0]);
  r = R.room('RRSP', { room: 2500, as_of: '2026-01-01' }, mv('RRSP'), facts, '2027-02-01');
  assert.deepEqual([r.room, r.over, r.cost_month], [-2500, 500, 5]);
  assert.equal(R.rrspDeadline(2026), '2027-03-01'); assert.equal(R.rrspDeadline(2027), '2028-02-29');
  // FHSA: at most $8,000 unused carries over, $8,000 is added each year, and the lifetime amount caps it.
  r = R.room('FHSA', { room: 16000, as_of: '2026-01-01', used: 0 }, mv('FHSA'), facts, '2026-11-26');
  assert.deepEqual([r.room, r.lifetime_left, r.next.room], [11000, 35000, 16000]);
  r = R.room('FHSA', { room: 16000, as_of: '2026-01-01', used: 0 }, mv('FHSA'), facts, '2027-06-01');
  assert.deepEqual([r.room, r.lifetime_left], [14000, 33000]);
  r = R.room('FHSA', { room: 8000, as_of: '2026-01-01', used: 30000 }, mv('FHSA'), facts, '2027-06-01');
  assert.equal(r.room, 5000 - 2000);                       // 40,000 less 35,000 put in leaves 5,000 for 2027
  // Anything that is not a usable figure gives no answer instead of a wrong one.
  for (const bad of [null, {}, { room: '', as_of: '2026-01-01' }, { room: 'x', as_of: '2026-01-01' }, { room: 5, as_of: 'soon' }, { room: 5, as_of: '2030-01-01' }]) assert.equal(R.room('TFSA', bad, mv('TFSA'), facts, '2026-11-26').known, false);
  assert.equal(R.room('TFSA', { room: 5, as_of: '2026-01-01' }, [], null, '2026-11-26').known, false);
  assert.deepEqual(R.rooms({ stated: { RRSP: { room: 1, as_of: '2026-01-01' } }, investments: [{ id: 't1', kind: 'tfsa' }], transactions: [], facts, today: '2026-11-26' }).map((x) => [x.kind, x.known]), [['TFSA', false], ['RRSP', true]]);
});

test('a new card or account gets its published details once; a figure you entered is never replaced', async () => {
  const plain = await add('credit_cards', { name: 'Amex Cobalt', balance: 0, credit_limit: 1000, interest_rate: 0 });
  const mine = await add('credit_cards', { name: 'Tangerine Money-Back', balance: 0, credit_limit: 1000, interest_rate: 12.5 });
  const giftCard = await add('credit_cards', { name: 'Starbucks card', balance: 20, is_gift_card: true });
  process.env.LOOKUP_STUB = JSON.stringify({ found: true, issuer: 'Test Bank', purchase_rate: 20.99, cash_rate: 22.99, annual_fee: 155.88, source_url: 'https://example.test/card' });
  let passes = 0;
  while ((await api('/api/details', {})).done > 0) assert.ok(++passes < 80, 'the lookups end');
  const a = await get('credit_cards', plain.id), b = await get('credit_cards', mine.id), g = await get('credit_cards', giftCard.id);
  assert.deepEqual([a.interest_rate, a.annual_fee, a.info.found, a.info.source_url], [20.99, 155.88, true, 'https://example.test/card']);
  assert.ok(a.info.filled.includes('interest_rate'));
  assert.equal(b.interest_rate, 12.5); assert.ok(!b.info.filled.includes('interest_rate')); assert.equal(b.info.purchase_rate, 20.99);
  assert.equal(g.info, undefined);
  assert.equal((await api('/api/details', {})).done, 0);                           // each is looked up once
  // Not found: tried on three days at most, then left alone.
  process.env.LOOKUP_STUB = JSON.stringify({ found: false });
  const odd = await add('credit_cards', { name: 'Some unknown card', balance: 0, credit_limit: 10 });
  assert.equal((await api('/api/details', {})).done, 1);
  assert.equal((await api('/api/details', {})).done, 0);                           // once a day
  assert.equal((await get('credit_cards', odd.id)).info, undefined);
  delete process.env.LOOKUP_STUB;
  assert.equal((await api('/api/details', {})).done, 0);                           // no lookup service: nothing happens, nothing breaks
  // The service fails: the card is not counted as tried, and lookups rest instead of asking again and again.
  const later = await add('credit_cards', { name: 'Card added while the service is down', balance: 0, credit_limit: 10 });
  process.env.LOOKUP_STUB = '{not json';
  assert.equal((await api('/api/details', {})).done, 0);
  process.env.LOOKUP_STUB = JSON.stringify({ found: true, purchase_rate: 19.99, source_url: 'https://example.test/c' });
  assert.equal((await api('/api/details', {})).done, 0);                           // resting
  assert.equal((await get('credit_cards', later.id)).info_tries, undefined);
  delete process.env.LOOKUP_STUB;
});

test('a card balance is split into the payment plans inside it and the rest, and only the rest carries the card rate', () => {
  const cardX = { id: 'x', name: 'Visa', balance: 5000, interest_rate: 20, minimum_payment: 300 };
  const loansX = [{ id: 'p1', name: 'Plan A', on_card_id: 'x', balance: 1800, payment_amount: 150, frequency: 'monthly', interest_rate: 0 }, { id: 'p2', name: 'Plan B', on_card_id: 'x', balance: 1200, payment_amount: 50, frequency: 'biweekly' },
    { id: 'p3', name: 'Paid plan', on_card_id: 'x', balance: 0 }, { id: 'o', name: 'Other card plan', on_card_id: 'y', balance: 999 }, { id: 'l', name: 'Car', balance: 9000, on_card_id: null }];
  const s = F.cardSplit(cardX, loansX);
  assert.deepEqual([s.plans.length, s.inPlans, s.rest, s.over], [2, 3000, 2000, 0]);
  assert.equal(s.payments, 150 + Math.round(50 * 26 / 12 * 100) / 100);
  const cost = F.monthlyCost({ creditCards: [cardX], loans: loansX, bankAccounts: [] }).items.find((i) => i.name === 'Visa');
  assert.equal(cost.amount, Math.round(2000 * 20 / 100 / 12 * 100) / 100);
  // Plans that add up to more than the card shows are flagged, and nothing goes below zero.
  const over = F.cardSplit({ ...cardX, balance: 2500 }, loansX);
  assert.deepEqual([over.rest, over.over], [0, 500]);
  for (const bad of [null, {}, { id: 'x', balance: 'abc' }, { id: 'x', balance: -50 }]) assert.equal(F.cardSplit(bad, loansX).rest, 0);
  assert.deepEqual(F.cardSplit({ id: '', balance: 100 }, [{ on_card_id: '', balance: 50 }, { on_card_id: null, balance: 50 }]).plans, []);
});

test('tax years: what comes next follows the returns on record, and every assumed figure says where it came from', () => {
  const years = [{ year: 2023, employment_income: 70000, refund: 1200 }, { year: 2025, employment_income: 90000, total_income: 91000, pension_adjustment: 4000, balance_owing: 300 }, { year: 'x' }];
  const rrspNow = { known: true, room: 10000 };
  let n = R.taxNext({ years, rrspNow, facts, today: '2026-11-26' });
  assert.deepEqual(n.missing, [2024]);
  assert.deepEqual(n.due.map((d) => d.year), [2026]);                        // 2025 is on record
  assert.equal(R.filingDeadline(2026), '2027-04-30'); assert.equal(R.filingDeadline(2027), '2028-05-01');   // April 30, 2028 is a Sunday
  assert.deepEqual(n.results, [{ year: 2025, amount: -300 }, { year: 2023, amount: 1200 }]);
  // 18% of 90,000 is 16,200, under the 2027 limit; less the 4,000 pension adjustment.
  assert.deepEqual([n.rrsp.year, n.rrsp.adds, n.rrsp.estimate, n.rrsp.earned_from, n.rrsp.pa_from], [2027, 12200, 22200, 'your 2025 return', 'your 2025 return']);
  // Set by the person: a high income is capped at the yearly limit.
  n = R.taxNext({ years, rrspNow, facts, today: '2026-11-26', assume: { earned: 400000, pa: 0 } });
  assert.deepEqual([n.rrsp.adds, n.rrsp.estimate, n.rrsp.earned_from], [35390, 45390, 'set by you']);
  // No room on record: what is added is still known, the total is not made up.
  n = R.taxNext({ years, rrspNow: { known: false }, facts, today: '2026-11-26' });
  assert.deepEqual([n.rrsp.adds, n.rrsp.estimate], [12200, null]);
  // Nothing on record: last year's return is named as missing and due, and nothing is estimated.
  n = R.taxNext({ years: [], rrspNow: null, facts, today: '2026-11-26' });
  assert.deepEqual([n.missing, n.rrsp, n.due.map((d) => [d.year, d.late])], [[2025], null, [[2025, true], [2026, false]]]);
});

test('lookups can be turned off, pointed at a name you give, redone for one account, and never replace figures you set', async () => {
  const set = (value) => db.from('settings').upsert({ key: 'lookups', value }, { onConflict: 'key' });
  srv._wakeLookups();                                                               // the rest from the failed lookup above is over
  const cardL = await add('credit_cards', { name: 'My everyday card', balance: 0, credit_limit: 500, info_off: true });
  process.env.LOOKUP_STUB = JSON.stringify({ found: true, issuer: 'Test Bank', purchase_rate: 19.99, source_url: 'https://example.test/a' });
  // Turned off: nothing is looked up, and prices do not move.
  await set({ details: false, prices: false });
  assert.equal((await api('/api/details', {})).done, 0);
  assert.equal((await api('/api/prices', {})).changed, 0);
  await set({ details: true });
  // Off for this one account only: the others waiting are looked up, this one is not.
  let turns = 0;
  while ((await api('/api/details', {})).done > 0) assert.ok(++turns < 80);
  assert.equal((await get('credit_cards', cardL.id)).info, undefined);
  // A name you give is the one looked up.
  await db.from('credit_cards').update({ info_off: false, lookup_name: 'Tangerine World Mastercard' }).eq('id', cardL.id);
  assert.equal((await api('/api/details', {})).done, 1);
  let r = await get('credit_cards', cardL.id);
  assert.deepEqual([r.info.for, r.info.product, r.interest_rate], ['Tangerine World Mastercard', 'Tangerine World Mastercard', 19.99]);
  // Figures you set stay, even when the name changes; asking again for this one replaces them.
  await db.from('credit_cards').update({ info: { ...r.info, purchase_rate: 12, edited: true }, lookup_name: 'Another name' }).eq('id', cardL.id);
  assert.equal((await api('/api/details', {})).done, 0);
  assert.equal((await get('credit_cards', cardL.id)).info.purchase_rate, 12);
  assert.equal((await api('/api/details', { table: 'credit_cards', id: cardL.id })).done, 1);
  r = await get('credit_cards', cardL.id);
  assert.deepEqual([r.info.purchase_rate, r.info.edited, r.info.for], [19.99, undefined, 'Another name']);
  assert.equal(r.interest_rate, 19.99);                                             // a rate already on the card is not touched
  await assert.rejects(api('/api/details', { table: 'credit_cards', id: 'not-mine' }), /not in the app/);
  await assert.rejects(api('/api/details', { table: 'users', id: 'x' }), /Unknown table/);
  delete process.env.LOOKUP_STUB;
  await db.from('settings').delete().eq('key', 'lookups');
});

// ---------- anything that does not match: one list, each entry with fixes that work in place ----------
test('mismatches: each kind is listed once with its fixes, and one left alone stays quiet until its figures change', () => {
  const card = { id: 'c1', name: 'Visa', balance: 1000, balance_as_of: '2026-11-03', credit_limit: 5000, due_date: '2026-12-10' };
  const plan = { on_card_id: 'c1', next_payment_date: '2026-12-01', balance_as_of: '2026-11-20', from_screenshot: 'picA' };
  const loans = [{ ...plan, id: 'p1', name: 'Phone plan', balance: 900, payment_amount: 50 }, { ...plan, id: 'p2', name: 'Sofa plan', balance: 400, payment_amount: 40 }];
  const investments = [{ id: 'i1', name: 'TFSA', kind: 'TFSA', holdings: [{ shown: 'VEQT', symbol: 'VEQT.TO', units: 10, value: 400 }, { name: 'Bank fund', units: 5, value: 120 }, { name: 'GIC', value: 1000 }] }];
  const input = {
    checks: [{ id: 's1', name: 'Chequing', account_id: 'b1', date: '2026-11-01', value: 500, app_now: 450, left: 50, status: 'open', source: 'screenshot' }],
    stale: [{ kind: 'bank', id: 'b2', name: 'Savings', value: 2000, asOf: '2026-08-01', label: 'on 2026-08-01', signed: 2000 }],
    creditCards: [card], loans, investments, snapshots: [{ account_table: 'credit_cards', account_id: 'c1', date: '2026-11-03', status: 'ok', picture: 'picB', source: 'screenshot' }],
    rooms: [{ kind: 'TFSA', known: true, over: 300, room: -300, cost_month: 3 }, { kind: 'RRSP', known: true, over: 0, stale: true, as_of: '2025-03-01' }, { kind: 'FHSA', known: false }],
    taxMissing: [2023], today: '2026-11-26',
  };
  const list = I.issues(input);
  assert.deepEqual(list.map((i) => i.id), ['check:s1', 'plans:c1', 'price:i1:Bank fund', 'room-over:TFSA', 'room-old:RRSP', 'taxyear:2023', 'stale:bank_account:b2']);
  const by = Object.fromEntries(list.map((i) => [i.kind + (i.kind === 'room' ? i.ref : ''), i]));
  // Every entry says what disagrees and has at least one fix besides leaving it.
  for (const i of list) { assert.ok(i.title && i.text && i.sig != null, i.id); assert.ok(i.fixes.some((f) => f.do !== 'leave' && f.do !== 'dismiss'), i.id); assert.ok(i.fixes.some((f) => f.do === 'leave' || f.do === 'dismiss'), i.id); }
  assert.deepEqual(by.check.fixes.map((f) => f.do), ['correct', 'go', 'go', 'dismiss']);
  // The card's plans: the card balance or any one plan can be set right there.
  assert.deepEqual(by.plans.sums.map((r) => [r.label, r.value, r.fix ? r.fix.target : null]), [['Phone plan', 900, 'loan:p1'], ['Sofa plan', 400, 'loan:p2'], ['Plans together', 1300, null], ['Visa balance', 1000, 'credit_card:c1'], ['Short by', 300, null]]);
  assert.deepEqual(by.plans.sums[0].fix.more.map((f) => [f.do, f.value ?? f.loan]), [['same', 0], ['unlink', 'p1']]);
  assert.match(by.plans.text, /\$1,300\.00.*\$1,000\.00.*\$300\.00 short/);
  // Each figure says where it came from; the pictures are listed once; the older figure is named as the likely one.
  assert.equal(by.plans.sums[0].from, 'from a picture, Nov 20, 2026');
  assert.equal(by.plans.sums[3].from, 'from a picture, Nov 3, 2026');
  assert.deepEqual(by.plans.pictures.map((x) => x.id), ['picA', 'picB']);
  assert.match(by.plans.why, /card balance is from Nov 3, 2026, before the plans were read \(Nov 20, 2026\)/);
  assert.deepEqual(by.plans.fixes.map((f) => [f.do, f.value ?? f.to ?? null]), [['go', '/screenshot'], ['same', 2300], ['leave', null]]);
  // Only the holding with units and no ticker is asked about: a priced one and one with no units are not.
  assert.deepEqual(by.price.fixes[0], { do: 'ticker', label: 'Give its ticker', ask: 'Ticker, for example VEQT.TO', inv: 'i1', index: 1 });
  assert.deepEqual(by.stale.fixes.map((f) => f.do), ['amount', 'same', 'go', 'leave']);

  // Left alone: quiet while the figures are the same, back when they change. A balance check is closed on the server instead.
  const quiet = Object.fromEntries(list.map((i) => [i.id, i.sig]));
  assert.deepEqual(I.issues({ ...input, quiet }).map((i) => i.id), ['check:s1']);
  const moved = I.issues({ ...input, quiet, creditCards: [{ ...card, balance: 1100 }], today: '2026-12-02' }).map((i) => i.id);
  assert.deepEqual(moved, ['check:s1', 'plans:c1', 'stale:bank_account:b2']);
  // Nothing wrong, nothing listed.
  assert.deepEqual(I.issues({ creditCards: [{ ...card, balance: 1300 }], loans, investments: [{ id: 'i1', name: 'TFSA', holdings: null }] }), []);
});

test('what is missing: one entry per account, each thing typed in place or filled by a picture, and only what changes the sums', () => {
  const cards = [{ id: 'c1', name: 'Visa', balance: 200 }, { id: 'c2', name: 'Paid card', balance: 0, credit_limit: 1000 }, { id: 'g', name: 'Gift', is_gift_card: true, balance: 20 }];
  const loans = [{ id: 'l1', name: 'Car loan', balance: 9000, payment_amount: 300 }, { id: 'l2', name: 'Done', balance: 0 }];
  const rooms = [{ kind: 'TFSA', known: false, accounts: [{ id: 'i1' }] }, { kind: 'FHSA', known: false, accounts: [] }];
  const list = I.issues({ creditCards: cards, loans, rooms });
  assert.deepEqual(list.map((i) => [i.id, i.title]), [
    ['need:credit_cards:c1', 'Visa: the limit and the due date are not known'],
    ['need:loans:l1', 'Car loan: the next payment day is not known'],
    ['need:room:TFSA', 'TFSA: the room left is not known'],
  ]);
  assert.deepEqual(list[0].sums.map((r) => [r.label, r.value, r.fix.do, r.fix.field, r.fix.input]), [['Credit limit', null, 'field', 'credit_limit', 'number'], ['Next payment due', null, 'field', 'due_date', 'date']]);
  assert.ok(list.every((i) => i.fixes[0].do === 'go' && i.fixes[0].to === '/screenshot'), 'a picture is always offered');
  // Filling one thing leaves the other asked; "Not needed" keeps it quiet until something else goes missing.
  const half = I.issues({ creditCards: [{ ...cards[0], credit_limit: 3000 }], quiet: { 'need:credit_cards:c1': 'credit_limit,due_date' } });
  assert.deepEqual(half.map((i) => i.title), ['Visa: the due date is not known']);
  assert.deepEqual(I.issues({ creditCards: [cards[0]], quiet: { 'need:credit_cards:c1': 'credit_limit,due_date' } }), []);
});

test('before a picture is saved: plans it puts inside a card are checked against that card, with the ones already there', () => {
  const cards = [{ id: 'c1', name: 'Visa', balance: 1000, balance_as_of: '2026-11-03' }];
  const loans = [{ id: 'p0', name: 'Old plan', balance: 300, on_card_id: 'c1' }];
  const drafts = [{ id: 'n1', name: 'Phone plan', balance: '600', on: true, on_card_ref: 'credit_card:c1' }, { id: 'n2', name: 'Sofa plan', balance: '400', on: true, on_card_ref: 'credit_card:c1' },
    { id: 'n3', name: 'Car loan', balance: '9000', on: true, on_card_ref: '' }];
  // The app's balance is used when the picture shows none: 600 + 400 + 300 against 1,000.
  const [c] = I.plansOnPicture({ loanDrafts: drafts, creditCards: cards, loans });
  assert.equal(c.over, 300);
  assert.deepEqual(c.sums.map((r) => [r.label, r.value, r.from || null, r.fix ? r.fix.draft : null]), [['Phone plan', 600, 'on this picture', 'n1'], ['Sofa plan', 400, 'on this picture', 'n2'], ['Old plan', 300, 'already in the app', null],
    ['Plans together', 1300, null, null], ['Visa balance', 1000, 'in the app, Nov 3, 2026', null], ['Short by', 300, null, null]]);
  // The balance on the picture wins over the app's; an unticked plan is not counted; a new card with no balance is not judged.
  assert.deepEqual(I.plansOnPicture({ loanDrafts: drafts, creditCards: cards, loans, balances: [{ account: { type: 'credit_card', id: 'c1' }, shown: 1300 }] }), []);
  assert.deepEqual(I.plansOnPicture({ loanDrafts: drafts.map((l) => (l.id === 'n2' ? { ...l, on: false } : l)), creditCards: cards, loans }), []);
  const fresh = [{ id: 'new:1', name: 'New card', balance: '' }], on = [{ id: 'n1', name: 'Plan', balance: '50', on: true, on_card_ref: 'new:1' }];
  assert.deepEqual(I.plansOnPicture({ loanDrafts: on, drafts: fresh }), []);
  assert.equal(I.plansOnPicture({ loanDrafts: on, drafts: [{ ...fresh[0], balance: '20' }] })[0].over, 30);
});

test('a picture names its bank: accounts at another bank are never meant, and a part-name fit needs the same bank', () => {
  const { plan, together, sameBank } = require(path.join(root, 'server', 'reader.js'));
  assert.equal(sameBank('Scotia', 'Scotiabank'), true);
  assert.equal(sameBank('Wealthsimple', 'Scotiabank'), false);
  assert.equal(sameBank('Bank', 'Scotiabank'), null);
  const bankAccounts = [
    { id: 'hisa', name: 'Scotia High Interest Savings Account', last4: '6488', balance: 0 },
    { id: 'joint', name: 'Joint Chequing', last4: '7432', balance: 0 },
    { id: 'mm', name: 'Money Master', last4: '7123', balance: 63.02, institution: 'Scotiabank' },
  ];
  const ctx = { bankAccounts, creditCards: [], transactions: [], today: '2026-11-26' };
  // The balance screen that mixed the two savings accounts: "Savings Account" at Wealthsimple is not the Scotia one.
  const ws = { kind: 'balance', bank: 'Wealthsimple', accounts: [{ name: 'Savings Account', type: 'savings', balance: 12 }, { name: 'Joint Chequing', type: 'chequing', balance: 5 }], lines: [] };
  const p = plan(ws, ctx, 's1');
  assert.deepEqual(p.balances.map((b) => [b.account.id, b.bank, b.shown_name]), [['joint', 'Wealthsimple', 'Joint Chequing']]);
  assert.equal(p.new_accounts.length, 1);
  assert.equal(p.new_accounts[0].name, 'Wealthsimple Savings Account');
  assert.equal(p.new_accounts[0].institution, 'Wealthsimple');
  // With no bank told, the old reading stands; from the account's own bank a part of its name is enough.
  assert.equal(plan({ ...ws, bank: null }, ctx, 's2').balances.some((b) => b.account.id === 'hisa'), true);
  assert.equal(plan({ kind: 'balance', bank: 'Scotiabank', accounts: [{ name: 'High Interest Savings', type: 'savings', balance: 9 }], lines: [] }, ctx, 's3').balances[0].account.id, 'hisa');
  // An account recorded at another bank is not meant even when the name is the same.
  const other = { ...ctx, bankAccounts: [...bankAccounts, { id: 'x', name: 'Savings Account', institution: 'Tangerine', balance: 1 }] };
  assert.equal(plan(ws, other, 's4').balances.some((b) => b.account.id === 'x'), false);
  // A line with a name nothing fits is asked about, with the bank it came from.
  const lines = plan({ kind: 'transactions', bank: 'Wealthsimple', accounts: [], lines: [{ date: '2026-11-20', merchant: 'Pine', amount: 10, direction: 'out', account_name: 'Savings' }] }, ctx, 's5').lines;
  assert.equal(lines[0].action, 'choose_account');
  assert.equal(lines[0].bank, 'Wealthsimple');
  // Two pictures read together: one from each bank. Their accounts stay apart and a picture naming no account does
  // not carry on from a picture of another bank.
  const all = bankAccounts.map((a) => ({ ...a, _type: 'bank_account' }));
  const set = together([
    { id: 'a', note: '', reading: { kind: 'transactions', bank: 'Scotiabank', accounts: [{ name: 'Money Master', last4: '7123', type: 'savings' }], lines: [{ date: '2026-11-20', merchant: 'A', amount: 1, direction: 'out' }] } },
    { id: 'b', note: '', reading: { kind: 'transactions', bank: 'Wealthsimple', accounts: [], lines: [{ date: '2026-11-20', merchant: 'B', amount: 2, direction: 'out' }] } },
  ], all);
  const both = plan(set, ctx, 's6').lines;
  assert.equal(both[0].account.id, 'mm');
  assert.equal(both[1].account, null);
  assert.equal(both[1].bank, 'Wealthsimple');
});

test('a line on the wrong account moves to the right one: both balances follow, history stays history, and it moves back', async () => {
  const mk = async (name) => { const id = 'mv' + name; await db.from('bank_accounts').insert({ id, name: 'Move ' + name, balance: 100, account_type: 'checking', created_at: new Date().toISOString() }); return id; };
  const a = await mk('a'), b = await mk('b'), c = await mk('c');
  const acc = await accounts();
  const inc = await M.recordIncome({ amount: 30, target: `bank_account:${a}`, date: '2026-11-19', source_name: 'EFT Deposit' }, acc);
  const out = await M.recordTransfer({ amount: 20, from: `bank_account:${a}`, to: 'outside', date: '2026-11-19', description: 'Transfer out' }, acc);
  assert.equal((await get('bank_accounts', a)).balance, 110);
  // Income and a transfer, which could not be moved before.
  const r = await M.moveLines([{ id: inc.transaction.id, from: `bank_account:${a}` }, { id: out.transaction.id, from: `bank_account:${a}` }], `bank_account:${b}`);
  assert.equal(r.moved.length, 2);
  assert.equal((await get('bank_accounts', a)).balance, 100);
  assert.equal((await get('bank_accounts', b)).balance, 110);
  const moved = await get('transactions', inc.transaction.id);
  assert.equal(moved.payment_method_id, b);
  assert.equal(moved.payment_method_name, 'Move b');
  assert.equal(moved.moved[0].from, a);
  // Undo still puts the money back on the account the line is on now.
  await M.reverseTransaction(out.transaction.id);
  assert.equal((await get('bank_accounts', b)).balance, 130);
  // An account whose balance was seen on a later day already counts the line: it becomes history there.
  await M.recordSnapshot({ target: `bank_account:${c}`, value: 100, date: '2026-11-25' });
  await M.moveLines([{ id: inc.transaction.id, from: `bank_account:${b}` }], `bank_account:${c}`);
  assert.equal((await get('bank_accounts', b)).balance, 100);
  assert.equal((await get('bank_accounts', c)).balance, 100);
  assert.deepEqual((await get('transactions', inc.transaction.id)).history_only, [{ table: 'bank_accounts', id: c, amount: 30 }]);
  // And back again to an account with no such day: it counts once more.
  await M.moveLines([{ id: inc.transaction.id, from: `bank_account:${c}` }], `bank_account:${a}`);
  assert.equal((await get('bank_accounts', a)).balance, 130);
  assert.equal((await get('transactions', inc.transaction.id)).history_only, undefined);
  // Refused: another kind of account, the same account, a line that is not there, all or nothing.
  const card = (await accounts()).creditCards[0];
  await assert.rejects(M.moveLines([{ id: inc.transaction.id, from: `bank_account:${a}` }], `credit_card:${card.id}`), /same kind/);
  await assert.rejects(M.moveLines([{ id: inc.transaction.id, from: `bank_account:${a}` }], `bank_account:${a}`), /already on/);
  await assert.rejects(M.moveLines([{ id: inc.transaction.id, from: `bank_account:${a}` }, { id: inc.transaction.id, from: `bank_account:${c}` }], `bank_account:${b}`), /not on that account|already/);
  assert.equal((await get('bank_accounts', a)).balance, 130);
  assert.equal((await get('bank_accounts', b)).balance, 100);
});

test('pictures count once: the order they are chosen in, the balance beside each line, and a line saved under another account', () => {
  const { plan, together, tidy } = require(path.join(root, 'server', 'reader.js'));
  const bankAccounts = [{ id: 'mon', name: 'Monies', balance: 0 }, { id: 'joint', name: 'Joint Chequing', balance: 0 }];
  const all = bankAccounts.map((a) => ({ ...a, _type: 'bank_account' }));
  const ctx = { bankAccounts, creditCards: [], transactions: [], today: '2026-11-26' };
  // Two overlapping screens of one account. Only the second names it; the first is chosen first.
  const a = { kind: 'transactions', bank: 'Wealthsimple', accounts: [], lines: [
    { date: '2026-11-20', merchant: 'Pine', amount: 1322.96, direction: 'out', type: 'purchase' },
    { date: '2026-11-19', merchant: 'RITHUL RAPHEL', amount: 350, direction: 'in', type: 'income' },
    { date: '2026-11-19', merchant: 'Transfer out', amount: 2923.99, direction: 'out', type: 'transfer' }] };
  const b = { kind: 'transactions', bank: 'Wealthsimple', accounts: [{ name: 'Monies', type: 'chequing' }], lines: [
    { date: '2026-11-19', merchant: 'RITHUL RAPHEL', amount: 350, direction: 'in', type: 'transfer', account_name: 'Monies' },
    { date: '2026-11-19', merchant: 'Transfer out', amount: 2923.99, direction: 'out', type: 'transfer', account_name: 'Monies' },
    { date: '2026-11-19', merchant: 'INTERAC CORP.', amount: 2923.99, direction: 'in', type: 'income', account_name: 'Monies' }] };
  for (const order of [[a, b], [b, a]]) {
    const p = plan(together(order.map((reading, i) => ({ id: 'p' + i, note: '', reading })), all), ctx, 'set');
    assert.equal(p.lines.length, 4);
    assert.ok(p.lines.every((l) => l.account && l.account.id === 'mon'));
  }
  // The balance printed after each line decides in or out, and marks an amount that does not fit.
  const t = tidy({ kind: 'transactions', accounts: [], lines: [
    { date: '2026-11-19', merchant: 'RITHUL RAPHEL', amount: 350, direction: 'out', balance_after: 350 },
    { date: '2026-11-19', merchant: 'Transfer out', amount: 2923.99, direction: 'in', balance_after: 0 },
    { date: '2026-11-19', merchant: 'INTERAC CORP.', amount: 2923.99, direction: 'in', balance_after: 2923.99 },
    { date: '2026-11-18', merchant: 'Misread', amount: 12, direction: 'out', balance_after: 0 },
    { date: '2026-11-18', merchant: 'Transfer in', amount: 1020, direction: 'in', balance_after: 1020 }] }, '2026-11-26');
  assert.deepEqual(t.lines.map((l) => l.direction), ['in', 'out', 'in', 'out', 'in']);
  assert.deepEqual(t.lines.map((l) => !!l._doubt), [false, false, false, true, false]);
  assert.equal(plan(t, { ...ctx, onlyAccount: all[0] }, 'one').lines[3].doubt, true);
  // A deposit saved under Joint by an earlier picture; this picture shows it on Monies.
  const saved = [{ id: 't1', type: 'income', amount: 365.5, date: '2026-11-19', status: 'active', payment_method: 'bank_account', payment_method_id: 'joint', description: 'EFT Deposit from INTERAC CORP.', history_only: [{ table: 'bank_accounts', id: 'joint', amount: 365.5 }] },
    { id: 't2', type: 'expense', amount: 365.5, date: '2026-11-19', status: 'active', payment_method: 'bank_account', payment_method_id: 'joint', description: 'EFT Deposit from INTERAC CORP.', _legs: [{ table: 'bank_accounts', id: 'joint', field: 'balance', delta: -365.5 }] }];
  const again = plan({ kind: 'transactions', accounts: [{ name: 'Monies', type: 'chequing' }], lines: [{ date: '2026-11-19', merchant: 'EFT Deposit from INTERAC CORP.', amount: 365.5, direction: 'in', type: 'income' }] }, { ...ctx, transactions: saved }, 'again').lines[0];
  assert.equal(again.action, 'already');
  assert.equal(again.existing_id, 't1');
  assert.deepEqual(again.elsewhere, { type: 'bank_account', id: 'joint', name: 'Joint Chequing' });
});

test('merchants the app knows from the start: the names on real statements land in the right category, and your own rule still wins', () => {
  const cat = (d, income) => (K.knownCategory(d, income) || {}).id || null;
  const seen = [
    ['McDonalds 14146 ETOBICOKE ON', 'dining'], ['TIM HORTONS #1769 ETOBICOKE ON', 'dining'], ['STARBUCKS 8007827282 BRAMPTON ON', 'dining'], ['PIZZA HUT - DUNDAS WES ETOBICOKE ON', 'dining'],
    ['UBER CANADA/UBEREATS TORONTO ON', 'dining'], ['Klarna* Uber Eats Vancouver BC', 'dining'], ['Dairy Queen', 'dining'], ['LA VECCHIA ETOBICOKE ON', 'dining'], ['SZECHUAN EXPRESS TORONTO ON', 'dining'],
    ['UBER TRIP HELP.UBER.COM', 'transportation'], ['SPOTHERO 844-356-8054 VANCOUVER', 'transportation'], ['PEARSON PARKING RESERV TORONTO ON', 'transportation'], ['ESSO 7-ELEVEN', 'transportation'], ['PRESTO AUTL', 'transportation'],
    ['COSTCO WHOLESALE W524 ETOBICOKE ON', 'groceries'], ['FARM BOY #24 TORONTO TORONTO', 'groceries'], ['APNA FOOD BAZAAR 001 TORONTO', 'groceries'], ['Interac - Purchase - VALLEY FARM PRO ET...', 'groceries'], ['TITAN ETOBICOKE', 'groceries'], ['NOFRILLS JOES #123', 'groceries'],
    ['Amazon.ca*BU0JC53F3 TORONTO ON', 'shopping'], ['AMZN Mktp CA*EF3BW47M3', 'shopping'], ['DOLLARAMA # 799 TORONTO', 'shopping'], ['IKEA ETOBICOKE ETOBICOKE', 'shopping'], ['Klarna*Uniqlo Canada Toronto ON', 'shopping'],
    ['KLARNA* KLARNA VANCOUVER BC', 'shopping'], ['Paypal *pypl Payin4', 'shopping'], ['Visa Debit - Purchase - Klarna*Ray-Ban Tor...', 'shopping'], ['SP+AFF* FENDRIHAN.CA OTTAWA ON', 'shopping'], ['RFBT-CF SHERWAY GARDEN ETOBICOKE ON', 'shopping'],
    ['SHOPPERS DRUG MART #86 ETOBICOKE ON', 'healthcare'], ['Cineplex', 'entertainment'], ['NETFLIX.COM', 'entertainment'], ['Amazon Prime*AB12', 'entertainment'], ['ROGERS ******1234', 'utilities'], ['TORONTO HYDRO', 'utilities'],
  ];
  for (const [d, want] of seen) assert.equal(cat(d, false), want, d);
  const income = [['Payroll Deposit - Interac Corp.', 'salary'], ['EFT Deposit from INTERAC CORP.', 'salary'], ['INTERAC e-Transfer From: A Friend', 'other_income'], ['Deposit - Free Interac e-transfer', 'other_income'],
    ['Cash received $someone', 'other_income'], ['CANADA RIT', 'other_income'], ['Deposit interest', 'investment']];
  for (const [d, want] of income) assert.equal(cat(d, true), want, d);
  // A word inside another word is not a match, an unknown name is left alone, and a deposit never gets a spending category.
  assert.equal(cat('ESPRESSO MACHINES INC', false), null);
  assert.equal(cat('SOME UNKNOWN PLACE 123', false), null);
  assert.equal(cat('TIM HORTONS #1769', true), null);
  // Through the one place a category is suggested: your own rule first, then what the app knows.
  const cats = [{ id: 'dining', name: 'Dining', is_income: false }, { id: 'c9', name: 'Groceries', is_income: false }, { id: 'treats', name: 'Treats', is_income: false }];
  assert.equal(CR.suggestCategoryId([], 'TIM HORTONS #1769', cats, false), 'dining');
  assert.equal(CR.suggestCategoryId([], 'FARM BOY #24', cats, false), 'c9');
  assert.equal(CR.suggestCategoryId([{ key: 'timhortons', category_id: 'treats' }], 'TIM HORTONS #1769', cats, false), 'treats');
  assert.equal(CR.suggestCategoryId([], 'ROGERS', cats, false), '');
  assert.equal(K.guessCategory('Fuel').id, 'transportation');
});

test('bills, leases, insurers and mortgages are known by name, and a bill service goes by its amount', async () => {
  const cat = (d, income = false) => (K.knownCategory(d, income) || {}).id || null;
  assert.equal(cat('Pine'), 'housing');
  assert.equal(cat('SONNET INSURANCE COMPANY WATERLOO ON'), 'insurance');
  assert.equal(cat('TOYOTA FINANCIAL SERVICES'), 'transportation');
  assert.equal(cat('PAYPLAN BY RBC PAD'), 'loan_payments');
  assert.equal(cat('FREEDOM MOBILE'), 'utilities');
  assert.equal(cat('ENTERPRISE RENT-A-CAR'), 'transportation');
  assert.equal(cat('CHEXY TORONTO ON'), 'housing');
  assert.equal(K.throughService('CHEXY RENT TORONTO ON'), 'Chexy');
  assert.equal(K.throughService('TIM HORTONS'), null);
  // The same name is the lease at one amount and the condo fees at another.
  const past = [{ date: '2026-10-19', description: 'CHEXY TORONTO ON', amount: 340.86, category_id: 'transportation' }, { date: '2026-10-27', description: 'CHEXY TORONTO ON', amount: 918.64, category_id: 'housing' }];
  assert.equal(K.throughCategory('CHEXY TORONTO ON', 340.86, past).category_id, 'transportation');
  assert.equal(K.throughCategory('CHEXY TORONTO ON', 918.64, past).category_id, 'housing');
  assert.equal(K.throughCategory('CHEXY TORONTO ON', 101.75, past).known.id, 'housing');
  assert.equal(K.throughCategory('CHEXY CAR LEASE', 500, []).known.id, 'transportation');
  assert.equal(K.throughCategory('LOBLAWS', 50, past), null);
});

test('cards are known by name: what they give back, and the plans they can hold', async () => {
  const C = await import(pathToFileURL(path.join(lib, 'cards.mjs')));
  const tri = { id: 't1', name: 'World Elite Mastercard (Canadian Tire Bank)' }, amz = { id: 'a1', name: 'Amazon.ca Rewards' }, scotia = { id: 's1', name: 'Scotia Momentum Visa Infinite + Card' };
  assert.equal(C.cardProgram(tri).kind, 'CT Money');
  assert.equal(C.cardProgram({ name: 'SimplyCash® Preferred Card from Am...' }).id, 'amex_simplycash_preferred');
  assert.equal(C.cardProgram({ name: 'Money-Back World Mastercard' }).id, 'tangerine_money_back');
  assert.equal(C.cardProgram({ name: 'PC® Mastercard®' }).kind, 'PC Optimum points');
  assert.equal(C.cardProgram({ name: 'Rogers Credit card ending 4131' }).id, 'rogers');
  assert.equal(C.cardProgram({ name: 'Some Other Visa' }), null);
  assert.equal(C.cardProgram({ name: 'Triangle', is_gift_card: true }), null);
  // Built-in rates: by store, then by category, then the everyday rate. A rate you set comes first.
  assert.equal(P.rewardRate(tri, false, 'shopping', 'CANADIAN TIRE #123'), 4);
  assert.equal(P.rewardRate(tri, false, 'groceries', 'FARM BOY'), 3);
  assert.equal(P.rewardRate(tri, false, 'dining', 'TIM HORTONS'), 1);
  assert.equal(P.rewardRate(scotia, false, 'groceries_ab12cd34', 'METRO'), 4);
  assert.equal(P.rewardRate(amz, false, 'shopping', 'AMZN Mktp CA*5E1'), 2.5);
  assert.equal(P.rewardRate({ ...tri, reward_percent: 2 }, false, 'shopping', 'CANADIAN TIRE #123'), 2);
  assert.equal(P.rewardRate({ name: 'Some Other Visa' }), 0);
  const tx = [{ date: '2026-11-03', type: 'expense', amount: 100, payment_method: 'credit_card', payment_method_id: 't1', category_id: 'shopping', description: 'PARTY CITY 838' }];
  assert.equal(P.rewardsEarned(tri, tx, '2026-11'), 4);
  // A store plan belongs inside the one card known to hold it.
  assert.equal(C.planHome('#838 PARTY CITY - Monthly Equal Payment Plan', [tri, amz, scotia]).id, 't1');
  assert.equal(C.planHome('Amazon.ca instalment plan', [tri, amz]).id, 'a1');
  assert.equal(C.planHome('#838 PARTY CITY - Monthly Equal Payment Plan', [amz, scotia]), null);
  assert.equal(C.planHome('PARTY CITY plan', [tri, { id: 't2', name: 'Triangle Mastercard' }]), null);
  assert.equal(C.knownLender('PayPlan by RBC - IKEA').kind, 'bnpl');
  assert.equal(C.knownLender('Pine').kind, 'mortgage');
  assert.equal(C.knownLender('Toyota Financial Services').kind, 'car_lease');
  assert.equal(C.knownLender('Scotia savings'), null);
  // The list of things to sort out offers to put such a plan inside its card.
  const loan = { id: 'l1', name: '#838 PARTY CITY - Monthly Equal Payment Plan', loan_type: 'plan', balance: 300, payment_amount: 25, next_payment_date: '2026-12-01' };
  const found = I.issues({ creditCards: [{ ...tri, credit_limit: 5000 }], loans: [loan], today: '2026-11-26' }).find((x) => x.id === 'planhome:l1');
  assert.ok(found && found.fixes[0].values.on_card_id === 't1');
  assert.ok(!I.issues({ creditCards: [{ ...tri, credit_limit: 5000 }], loans: [{ ...loan, on_card_id: 't1' }], today: '2026-11-26' }).some((x) => x.id === 'planhome:l1'));
});

test('account packages and lines of credit are known: money kept for the fee is not money to spend, and a line can fund an account', async () => {
  const A = await import(pathToFileURL(path.join(lib, 'accounts.mjs')));
  const ult = { id: 'u1', name: 'Ultimate Package', institution: 'Scotiabank', balance: 7500, account_type: 'checking' };
  assert.equal(A.accountPackage(ult).id, 'scotia_ultimate');
  assert.equal(A.accountPackage({ name: 'Savings', institution: 'Scotiabank' }), null);
  assert.equal(A.accountPackage({ name: 'Ultimate Package', account_type: 'cash' }), null);
  const t = A.accountTerms(ult);
  assert.deepEqual([t.fee, t.min, t.overdraftFee, t.overdraftRate], [30.95, 6000, 0, 21]);
  assert.deepEqual(A.keptIn(ult), { kept: 6000, usable: 1500, short: 0, fee: 30.95, min: 6000, on: true });
  assert.equal(A.keptIn({ ...ult, balance: 5200 }).short, 800);
  assert.equal(A.keptIn({ ...ult, balance: 5200 }).kept, 0);
  assert.equal(A.keptIn({ ...ult, keep_minimum: false }).kept, 0);
  // Your own figures come first.
  assert.equal(A.keptIn({ ...ult, fee_waiver_min: 5000 }).kept, 5000);
  assert.equal(A.accountTerms({ ...ult, overdraft_monthly_fee: 5 }).overdraftFee, 5);
  // What you can spend leaves the kept money out; net worth does not.
  const pos = F.position({ bankAccounts: [ult, { id: 's1', name: 'Savings', balance: 1000 }] });
  assert.equal(pos.liquid, 2500); assert.equal(pos.kept, 6000); assert.equal(pos.netWorth, 8500);
  // Below the minimum it is listed to sort out; overdraft on this package costs interest only.
  assert.ok(I.issues({ bankAccounts: [{ ...ult, balance: 5200, institution: 'Scotiabank' }], today: '2026-11-26' }).some((x) => x.id === 'need:bank_accounts:min:u1'));
  const cost = F.monthlyCost({ bankAccounts: [{ ...ult, balance: -1200, allows_overdraft: true }] });
  assert.equal(cost.total, 21);
  // Lines of credit.
  const ploc = { id: 'p1', name: 'Portfolio line of credit', loan_type: 'line_of_credit', balance: 4000, interest_rate: 0 };
  const inv = [{ id: 'i1', name: 'Wealthsimple TFSA', balance: 40000 }, { id: 'i2', name: 'Questrade RRSP', balance: 90000 }];
  const lt = A.lineTerms(ploc, inv);
  assert.equal(lt.rate, 5.2); assert.equal(lt.limit, 14000); assert.equal(lt.left, 10000); assert.equal(lt.month, 17.33);
  assert.equal(A.lineTerms({ ...ploc, interest_rate: 4.2, credit_limit: 20000 }, inv).left, 16000);
  assert.equal(A.lineTerms({ name: 'ScotiaLine Line of Credit', loan_type: 'line_of_credit', balance: 100 }, inv).rate, null);
  assert.equal(A.lineTerms({ name: 'Car loan', loan_type: 'loan', balance: 100 }), null);
  assert.equal(F.monthlyCost({ loans: [ploc] }).total, 17.33);
  const asked = I.issues({ loans: [{ id: 'sl', name: 'ScotiaLine Line of Credit', loan_type: 'line_of_credit', balance: 100 }], today: '2026-11-26' }).find((x) => x.id === 'need:loans:sl');
  assert.deepEqual(asked.sums.map((s) => s.fix.field), ['credit_limit', 'interest_rate']);
  // Taking money from a line: the account goes up and what is owed goes up.
  const leg = M.payFrom('loan:p1', 500, {});
  assert.deepEqual(leg, { table: 'loans', id: 'p1', delta: 500 });
});

test('money taken from a line of credit lands in the account and is owed on the line, and undoing it puts both back', async () => {
  const acc = 'draw-acc', loan = 'draw-line';
  await client.from('bank_accounts').insert({ id: acc, name: 'Draw chequing', balance: 100, account_type: 'checking' });
  await client.from('loans').insert({ id: loan, name: 'Portfolio line of credit', loan_type: 'line_of_credit', balance: 1000, principal: 1000, interest_rate: 0 });
  const get = async (t, id) => Number((await client.from(t).select('*').eq('id', id).maybeSingle()).data.balance);
  const r = await M.recordTransfer({ amount: 500, from: `loan:${loan}`, to: `bank_account:${acc}`, date: '2026-11-26', description: 'From the line' },
    { bankAccounts: [{ id: acc, name: 'Draw chequing' }], loans: [{ id: loan, name: 'Portfolio line of credit' }] });
  assert.equal(await get('bank_accounts', acc), 600);
  assert.equal(await get('loans', loan), 1500);
  assert.equal(r.transaction.payment_method, 'loan');
  assert.equal(r.transaction.payment_method_name, 'Portfolio line of credit');
  await M.reverseTransaction(r.transaction.id);
  assert.equal(await get('bank_accounts', acc), 100);
  assert.equal(await get('loans', loan), 1000);
});

test('a bank name is kept tidy however it is typed, the same on the server and on the screens', async () => {
  const A = await import(pathToFileURL(path.join(lib, 'accounts.mjs')));
  const { createRequire } = await import('node:module');
  const B = createRequire(import.meta.url)(path.join(root, 'server', 'banks.js'));
  const cases = { wealthsimple: 'Wealthsimple', ' WEALTH  simple ': 'Wealthsimple', scotia: 'Scotiabank', 'bank of nova scotia': 'Scotiabank', td: 'TD', 'royal bank': 'RBC', amex: 'American Express',
    'pc financial': 'PC Financial', 'my credit union': 'My Credit Union', 'FIRST ONTARIO': 'First Ontario', 'iA Financial': 'iA Financial', '': '' };
  for (const [typed, kept] of Object.entries(cases)) { assert.equal(A.bankName(typed), kept, typed); assert.equal(B.bankName(typed), kept, typed); }
  assert.deepEqual(A.BANKS, B.BANKS);
  assert.equal(A.bankTyped('wealth'), 'Wealthsimple'); assert.equal(A.bankTyped('scot'), 'Scotiabank'); assert.equal(A.bankTyped('man'), 'Man'); assert.equal(A.bankTyped('manu'), 'Manu');
  // Saved through the server, whatever the screen sent.
  await client.from('bank_accounts').insert({ id: 'tidy-bank', name: 'Tidy', balance: 0, account_type: 'savings', institution: 'wealthsimple' });
  assert.equal((await client.from('bank_accounts').select('*').eq('id', 'tidy-bank').maybeSingle()).data.institution, 'Wealthsimple');
  await client.from('bank_accounts').update({ institution: 'scotia' }).eq('id', 'tidy-bank');
  assert.equal((await client.from('bank_accounts').select('*').eq('id', 'tidy-bank').maybeSingle()).data.institution, 'Scotiabank');
});

test('the checkpoint ledger: lines between two balances must add up to the change, whatever order pictures came in', async () => {
  const L = await import(pathToFileURL(path.join(lib, 'ledger.mjs')));
  const snap = (date, value, more = {}) => ({ account_table: 'bank_accounts', account_id: 'a1', name: 'Chequing', date, value, status: 'ok', created_at: date, ...more });
  const line = (date, delta, more = {}) => ({ date, type: delta < 0 ? 'expense' : 'income', amount: Math.abs(delta), status: 'active', _legs: [{ table: 'bank_accounts', id: 'a1', field: 'balance', delta }], ...more });
  const hist = (date, amount) => ({ date, type: 'expense', amount: Math.abs(amount), status: 'active', _legs: [], history_only: [{ table: 'bank_accounts', id: 'a1', amount }] });
  // Adds up: 1000 -> 850 with -100 and -50.
  let book = L.ledger({ snapshots: [snap('2026-11-10', 1000), snap('2026-11-20', 850)], transactions: [line('2026-11-12', -100), line('2026-11-15', -50)] });
  assert.equal(book['bank_accounts:a1'].intervals[0].gap, 0);
  assert.equal(book['bank_accounts:a1'].checked_to, '2026-11-20');
  assert.equal(L.ledgerGaps(book).length, 0);
  // One line missing: the gap is its amount, even though an adjustment put the balance right.
  const adj = { date: '2026-11-20', type: 'adjustment', amount: 50, status: 'active', _legs: [{ table: 'bank_accounts', id: 'a1', field: 'balance', delta: -50 }] };
  book = L.ledger({ snapshots: [snap('2026-11-10', 1000), snap('2026-11-20', 850, { status: 'corrected' })], transactions: [line('2026-11-12', -100), adj] });
  assert.equal(L.ledgerGaps(book)[0].gap, -50);
  // The missing line arrives later as history: the gap closes without the balance moving again.
  book = L.ledger({ snapshots: [snap('2026-11-10', 1000), snap('2026-11-20', 850, { status: 'corrected' })], transactions: [line('2026-11-12', -100), adj, hist('2026-11-15', -50)] });
  assert.equal(L.ledgerGaps(book).length, 0);
  // A line saved twice shows as a gap the other way; an undone line does not count; another account's lines do not count.
  book = L.ledger({ snapshots: [snap('2026-11-10', 1000), snap('2026-11-20', 900)], transactions: [line('2026-11-12', -100), line('2026-11-12', -100), line('2026-11-13', -70, { status: 'undone' }), { ...line('2026-11-13', -70), _legs: [{ table: 'bank_accounts', id: 'zz', delta: -70 }] }] });
  assert.equal(L.ledgerGaps(book)[0].gap, 100);
  // A line dated on a checkpoint's own day counts either way round.
  book = L.ledger({ snapshots: [snap('2026-11-10', 1000), snap('2026-11-20', 850)], transactions: [line('2026-11-10', -100), line('2026-11-20', -50)] });
  assert.equal(L.ledgerGaps(book).length, 0);
  book = L.ledger({ snapshots: [snap('2026-11-10', 900), snap('2026-11-20', 900)], transactions: [line('2026-11-10', -100), line('2026-11-20', -50)] });
  assert.equal(L.ledgerGaps(book).length, 0);
  // Three checkpoints given out of order, with a dismissed one ignored and the later of two on a day used.
  book = L.ledger({ snapshots: [snap('2026-11-30', 700), snap('2026-11-10', 1000), snap('2026-11-20', 850), snap('2026-11-25', 1, { status: 'dismissed' }), snap('2026-11-20', 800, { created_at: '2026-11-19' })], transactions: [line('2026-11-12', -150), line('2026-11-22', -100)] });
  assert.deepEqual(book['bank_accounts:a1'].intervals.map((i) => [i.from, i.to, i.gap]), [['2026-11-10', '2026-11-20', 0], ['2026-11-20', '2026-11-30', -50]]);
  // A stretch ending in an open check is left to that check; and it is listed to sort out otherwise.
  assert.equal(L.ledgerGaps(L.ledger({ snapshots: [snap('2026-11-10', 1000), snap('2026-11-20', 850, { status: 'open' })], transactions: [] })).length, 0);
  const found = I.issues({ snapshots: [snap('2026-11-10', 1000), snap('2026-11-20', 850, { status: 'corrected' })], transactions: [line('2026-11-12', -100)], today: '2026-11-26' }).find((x) => x.id === 'gap:bank_accounts:a1:2026-11-20');
  assert.ok(found && found.kind === 'check' && found.ref === 'a1' && /\$50\.00/.test(found.title));
});

test('a bank line to a lender is a payment on the loan you have with it; money from a line of credit is found too', async () => {
  const C = await import(pathToFileURL(path.join(lib, 'cards.mjs')));
  const loans = [
    { id: 'm', name: 'Pine mortgage', loan_type: 'mortgage', balance: 400000 },
    { id: 'h', name: 'Honda lease', loan_type: 'car_lease', balance: 9000 },
    { id: 'w', name: 'Portfolio line of credit', loan_type: 'line_of_credit', balance: 4000 },
    { id: 'p', name: 'Canadian Tire plan', loan_type: 'plan', balance: 300, on_card_id: 'c9' },
    { id: 'z', name: 'Old loan', loan_type: 'loan', balance: 0 },
  ];
  assert.equal(C.loanFor('PINE MORTGAGE PYMT', loans).id, 'm');
  assert.equal(C.loanFor('Pine', loans).id, 'm');
  assert.equal(C.loanFor('HONDA LEASE PMT', loans).id, 'h');
  assert.equal(C.loanFor('TIM HORTONS', loans), null);
  assert.equal(C.loanFor('', loans), null);
  assert.equal(C.loanFor('OLD LOAN', loans), null, 'nothing is owed on it');
  assert.equal(C.loanFor('CANADIAN TIRE PLAN', loans), null, 'a plan inside a card is paid through the card');
  // Two mortgages and a line that names neither: it cannot be told, so it is left as it was read.
  assert.equal(C.loanFor('MORTGAGE PAYMENT', [...loans, { id: 'm2', name: 'RBC mortgage', loan_type: 'mortgage', balance: 1 }]), null);
  assert.equal(C.lineFor('Transfer from line of credit', loans).id, 'w');
  assert.equal(C.lineFor('PLOC ADVANCE', loans).id, 'w');
  assert.equal(C.lineFor('Transfer from savings', loans), null);
  const two = [...loans, { id: 's', name: 'ScotiaLine', loan_type: 'line_of_credit', balance: 0 }];
  assert.equal(C.lineFor('SCOTIALINE ADVANCE', two).id, 's');
  assert.equal(C.lineFor('Transfer from portfolio line of credit', two).id, 'w');
  assert.equal(C.lineFor('line of credit', two), null, 'two lines and no name: not guessed');
});

test('history from a ledger: balances are the stated ones, pairs become one line, totals follow the rules, twice adds nothing', async () => {
  const { importHistory, userFor } = require(path.join(root, 'server', 'server.js'));
  const uid = userFor('ledger@test.local');
  const file = {
    rules: { outside: ['Friends:'], refunds: ['Refunds & credits'], loan_payments: { 'Housing: Mortgage': 'home-loan' } },
    accounts: [
      { key: 'chq-1', institution: 'Scotiabank', name: 'Ledger chequing 1111', kind: 'chequing', currency: 'CAD', balance: 500, balance_date: '2026-11-27', closed: false, last4: '1111' },
      { key: 'visa-2', institution: 'Scotiabank', name: 'Ledger Visa 2222', kind: 'credit_card', currency: 'CAD', balance: 120.5, balance_date: '2026-11-27', closed: false, last4: '2222', credit_limit: 5000 },
      { key: 'old-sav', institution: 'Neo', name: 'Old savings', kind: 'savings', currency: 'CAD', balance: 0, balance_date: '2026-11-27', closed: true },
      { key: 'home-loan', institution: 'Pine', name: 'Home mortgage', kind: 'loan', currency: 'CAD', balance: 300000, balance_date: '2026-11-27', closed: false, rate: 3.6, payment_amount: 1300, frequency: 'biweekly', next_due: '2026-12-04' },
      { key: 'loc', institution: 'Wealthsimple', name: 'Portfolio line of credit', kind: 'investment', currency: 'CAD', balance: -1000, balance_date: '2026-11-27', closed: false },
    ],
    lines: [
      { id: '1', date: '2026-11-20', account: 'visa-2', description: 'TIM HORTONS #1634 NORTH YORK, ON', amount: -4.5, currency: 'CAD', category: 'Restaurants & delivery', transfer_id: null },
      { id: '2', date: '2026-11-21', account: 'visa-2', description: 'AMAZON RETURN', amount: 20, currency: 'CAD', category: 'Refunds & credits', transfer_id: null },
      { id: '3', date: '2026-11-22', account: 'chq-1', description: 'VISA PAYMENT', amount: -100, currency: 'CAD', category: 'Transfer: Credit card payment', transfer_id: 'T1' },
      { id: '4', date: '2026-11-23', account: 'visa-2', description: 'PAYMENT THANK YOU', amount: 100, currency: 'CAD', category: 'Transfer: Credit card payment', transfer_id: 'T1' },
      { id: '5', date: '2026-11-24', account: 'chq-1', description: 'PAYROLL ACME', amount: 2000, currency: 'CAD', category: 'Income: Payroll', transfer_id: null },
      { id: '6', date: '2026-11-24', account: 'chq-1', description: 'E-TRANSFER TO SAM', amount: -50, currency: 'CAD', category: 'Friends: sent', transfer_id: null },
      { id: '7', date: '2026-11-25', account: 'chq-1', description: 'PINE MORTGAGE PAD', amount: -1300, currency: 'CAD', category: 'Housing: Mortgage', transfer_id: null },
      { id: '8', date: '2026-11-25', account: 'chq-1', description: 'TO OLD SAVINGS', amount: -30, currency: 'CAD', category: 'Transfer: Between own accounts', transfer_id: 'G1' },
      { id: '9', date: '2026-11-25', account: 'old-sav', description: 'DEPOSIT', amount: 10, currency: 'CAD', category: 'Transfer: Between own accounts', transfer_id: 'G1' },
      { id: '10', date: '2026-11-25', account: 'old-sav', description: 'DEPOSIT', amount: 20, currency: 'CAD', category: 'Transfer: Between own accounts', transfer_id: 'G1' },
      { id: '11', date: '2026-11-26', account: 'chq-1', description: 'memo line', amount: 0, currency: 'CAD', category: 'Groceries', transfer_id: null },
    ],
    assets: [{ name: 'Home: 1 Main St', value: 400000 }],
    schedules: [
      { id: 'visa-2222', kind: 'card', name: 'Visa', amount: 80, amount_kind: 'statement', minimum: 10, next: '2026-12-10', every: 'monthly', autopay: false, conf: 'confirmed' },
      { id: 'hydro', kind: 'bill', name: 'Hydro', payee: 'Hydro', amount: 85, next: '2026-12-01', every: 'monthly', remind: true },
      { id: 'tax-once', kind: 'tax', name: 'Tax owing', payee: 'CRA', amount: 410, next: '2026-12-31', every: 'once', remind: true },
      { id: 'pay', kind: 'income', name: 'Acme pay', payee: 'Acme', amount: 2000, next: '2026-12-08', every: 'biweekly', bank: 'Ledger chequing 1111' },
    ],
  };
  // A category the person already has under another id is used, not doubled.
  require(path.join(root, 'server', 'server.js')).db.prepare('INSERT INTO rows (tbl, id, user_id, data) VALUES (?,?,?,?)')
    .run('categories', 'dining-old', uid, JSON.stringify({ id: 'dining-old', user_id: uid, name: 'Dining', is_income: false, created_at: '2026-01-01T00:00:00.000Z' }));
  const out = importHistory(uid, file);
  assert.equal(out.merged, 0);
  assert.deepEqual([out.accounts, out.assets, out.lines, out.bills, out.pay], [5, 1, 7, 2, 1]);
  assert.equal(out.problems.length, 1);
  const again = importHistory(uid, file);
  assert.deepEqual([again.accounts, again.lines, again.already, again.bills, again.pay, again.categories, again.rules], [0, 0, 7, 0, 0, 0, 0]);

  // The ledger corrects one line's category: only that line is written again, as a refund against rent this time.
  const fix = { rules: { refunds: ['Housing: Rent'] }, accounts: file.accounts, lines: [{ ...file.lines[4], description: 'ROOMMATE RENT SHARE', category: 'Housing: Rent', counterparty: 'Sam (roommate)' }] };
  fix.accounts = file.accounts.map((a) => (a.key === 'loc' ? { ...a, credit_limit: 13000 } : a.key === 'visa-2' ? { ...a, credit_limit: 9999, limit_at_least: 700 } : a));
  // One side of the card payment sent alone is not a line here: a correction never adds one. The bill follows the file, then ends.
  fix.lines.push({ ...file.lines[3], category: 'Transfer: Between own accounts' });
  fix.schedules = [{ ...file.schedules[1], amount: 90, note: 'Now on the Visa.' }];
  const fixed = importHistory(uid, fix, { replace: true });
  assert.deepEqual([fixed.skipped, fixed.replaced, fixed.bills_changed], [0, 2, 1]);
  assert.equal(importHistory(uid, { accounts: fix.accounts, lines: [], rules: { ended_bills: ['hydro'] } }).bills_changed, 1);
  assert.deepEqual([fixed.replaced, fixed.lines, fixed.accounts, fixed.filled], [2, 0, 0, 2]);
  const { token } = await api('/api/dev-login', { email: 'ledger@test.local' });
  const mine = async (table) => (await (await realFetch(`${base}/api/db`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ table, action: 'select' }) })).json()).data;
  const [banks, cards, loans, tx] = [await mine('bank_accounts'), await mine('credit_cards'), await mine('loans'), await mine('transactions')];
  const hydro = (await mine('bills')).find((b) => b.name === 'Hydro');
  assert.equal((await mine('bills')).find((b) => b.name === 'Tax owing').frequency, 'once');
  assert.deepEqual([hydro.amount, hydro.status, tx.length], [90, 'ignored', 7]);
  const byKey = (rows, k) => rows.find((r) => r.external_key === k);
  // No line moved a balance: each account has the balance the file states, on the day it states.
  assert.equal(byKey(banks, 'chq-1').balance, 500);
  assert.equal(byKey(cards, 'visa-2').balance, 120.5);
  assert.equal(byKey(cards, 'visa-2').statement_balance, 80);
  // The ledger says whether the card's statement is paid, how much, when and from where; a later file updates it for the same statement.
  assert.equal(byKey(cards, 'visa-2').statement_status, undefined); // a file that says nothing about payments leaves it unknown
  const paidFile = { accounts: fix.accounts, lines: [], schedules: [{ ...file.schedules[0], statement: { due: '2026-12-10', balance: 80, status: 'paid', paid: 100, left: 0, paid_on: '2026-11-23', paid_from: 'Ledger chequing 1111' } }] };
  assert.equal(importHistory(uid, paidFile, { replace: true }).filled, 1);
  const visaNow = byKey(await mine('credit_cards'), 'visa-2');
  assert.deepEqual(['statement_status', 'statement_paid', 'statement_left', 'statement_paid_on', 'statement_paid_from'].map((k) => visaNow[k]), ['paid', 100, 0, '2026-11-23', 'Ledger chequing 1111']);
  // Upcoming shows it as paid: nothing left to pay, and when and from where it was paid.
  const upc = F.upcoming({ creditCards: [visaNow] }, new Date(2026, 11, 1)).find((x) => x.kind === 'card');
  assert.deepEqual([upc.amount, upc.paid], [0, true]);
  assert.match(upc.note, /paid \$100\.00 on Nov 23 from Ledger chequing 1111/);
  // The next statement, sent without a word on payments: the old "paid" goes, so it is asked for again.
  importHistory(uid, { accounts: fix.accounts, lines: [], schedules: [{ ...file.schedules[0], amount: 95, next: '2027-01-10' }] }, { replace: true });
  const visaNext = byKey(await mine('credit_cards'), 'visa-2');
  assert.deepEqual([visaNext.statement_due, visaNext.statement_balance, visaNext.statement_status, visaNext.statement_paid_on], ['2027-01-10', 95, null, null]);
  // The ledger learned that next date too early, before it read the statement: the card's statement is the one sent with it (its own due
  // date, amount and status), and the ledger corrects a date it set itself, back as well as forward.
  const stFile = (st, next) => ({ accounts: fix.accounts, lines: [], schedules: [{ ...file.schedules[0], amount: 431.38, next, statement: st }] });
  importHistory(uid, stFile({ date: '2026-11-04', due: '2026-11-25', balance: 431.38, minimum: 431.38, status: 'paid', paid: 431.38, left: 0, paid_on: '2026-11-25', paid_from: 'Ledger chequing 1111' }, '2026-12-25'), { replace: true });
  const visaBack = byKey(await mine('credit_cards'), 'visa-2');
  assert.deepEqual([visaBack.statement_due, visaBack.due_date, visaBack.statement_balance, visaBack.statement_status, visaBack.minimum_payment], ['2026-11-25', '2026-11-25', 431.38, 'paid', 431.38]);
  // A newer due date read from the person's picture is theirs: an older statement from the ledger does not undo it.
  require(path.join(root, 'server', 'server.js')).db.prepare("UPDATE rows SET data = json_set(data, '$.due_date', '2026-12-25', '$.statement_balance', 500) WHERE tbl = 'credit_cards' AND id = ?").run(visaBack.id);
  importHistory(uid, stFile({ date: '2026-11-04', due: '2026-11-25', balance: 431.38, minimum: 431.38, status: 'paid', paid: 431.38, left: 0 }, '2026-12-25'), { replace: true });
  const visaPic = byKey(await mine('credit_cards'), 'visa-2');
  assert.deepEqual([visaPic.due_date, visaPic.statement_balance], ['2026-12-25', 500]);
  // The next statement, before it is out, comes as an estimate and is shown as one; a file without it clears it.
  const est = { statement_date: '2026-12-04', due: '2026-12-25', amount: 1143.87, why: 'what the card owes today ($4,664.44), less $3,520.57 in payment plans' };
  importHistory(uid, { accounts: fix.accounts, lines: [], schedules: [{ ...file.schedules[0], next: '2026-12-25', estimate: est,
    statement: { date: '2026-11-04', due: '2026-11-25', balance: 431.38, minimum: 431.38, status: 'paid', paid: 431.38, left: 0 } }] }, { replace: true });
  const visaEst = byKey(await mine('credit_cards'), 'visa-2');
  assert.deepEqual(visaEst.next_estimate, est);
  // the person's picture already gave that statement's due date (Dec 25): the real one stands, no estimate beside it
  assert.equal(F.upcoming({ creditCards: [visaEst] }, new Date(2026, 11, 2)).filter((x) => x.estimated).length, 0);
  const upE = F.upcoming({ creditCards: [{ ...visaEst, due_date: '2026-11-25' }] }, new Date(2026, 11, 2)).filter((x) => x.kind === 'card' && x.estimated);
  assert.deepEqual(upE.map((x) => [x.date, x.amount, x.why]), [['2026-12-25', 1143.87, est.why]]);
  assert.match(upE[0].note, /statement out about Dec 4/);
  importHistory(uid, { accounts: fix.accounts, lines: [], schedules: [{ ...file.schedules[0], next: '2026-12-25' }] }, { replace: true });
  assert.equal(byKey(await mine('credit_cards'), 'visa-2').next_estimate, null);
  assert.equal(byKey(banks, 'old-sav').archived, true);
  assert.equal(byKey(loans, 'home-loan').loan_type, 'mortgage');
  assert.equal(byKey(loans, 'loc').balance, 1000);
  // What the ledger learned later is filled in, and a limit that came from the file follows the file.
  assert.equal(byKey(loans, 'loc').credit_limit, 13000);
  assert.equal(byKey(loans, 'loc').loan_type, 'line_of_credit');
  assert.equal(byKey(cards, 'visa-2').credit_limit, 9999);
  assert.equal(byKey(cards, 'visa-2').limit_at_least, 700);
  const kind = (id) => tx.find((t) => t.external_id === id);
  assert.equal(kind('1').type, 'expense');
  assert.equal(kind('1').category_name, 'Dining');
  assert.equal(kind('1').category_id, 'dining-old');
  assert.equal((await mine('categories')).filter((c) => c.name === 'Dining').length, 1);
  assert.equal(kind('2').type, 'refund');
  assert.equal(kind('3').type, 'payment');
  // The correction named only the card's side of the payment: the line is still one payment, with the new label kept for that side.
  assert.equal(kind('3').side_labels['4'], 'Transfer: Between own accounts');
  assert.equal(kind('3').amount, 100);
  assert.equal(kind('3').card_id, byKey(cards, 'visa-2').id);
  assert.deepEqual(kind('3').external_ids, ['3', '4']);
  assert.equal(kind('5').type, 'refund');
  assert.equal(kind('5').category_name, 'Housing');
  assert.equal(kind('5').description, 'ROOMMATE RENT SHARE');
  assert.equal(kind('5').notes, 'Sam (roommate)');
  assert.equal(kind('6').type, 'transfer');
  assert.equal(kind('7').type, 'loan_payment');
  assert.equal(kind('7').loan_id, byKey(loans, 'home-loan').id);
  assert.equal(kind('8').type, 'transfer');
  assert.equal(kind('8').amount, 30);
  assert.equal(tx.every((t) => !t._legs && t.history_only.length >= 1), true);
  // Spending and income for the month follow the rules: the coffee less the refund; the pay only.
  const spent = Object.values(S.spentByCategory(tx, '2026-11-01', '2026-11-30')).reduce((a, b) => a + b, 0);
  assert.equal(Math.round(spent * 100) / 100, -2015.5);
  // What is due on the card is its statement, not everything charged since.
  const due = F.upcoming({ creditCards: cards, loans: [], bankAccounts: banks, bills: [] }, new Date(2026, 10, 28));
  assert.equal(due.find((x) => x.kind === 'card').amount, 80);
  // A picture of the card later shows the same coffee under a shorter name: it is the line already there.
  assert.equal(CR.suggestCategoryId([{ key: 'timhortonsnorthyorkon', category_id: 'x', uses: 3 }], 'Tim Hortons', [{ id: 'x' }]), 'x');

  // The read-only way out answers only to its key.
  const dir = path.dirname(process.env.DB_PATH);
  assert.equal((await realFetch(`${base}/api/export`)).status, 404);
  fs.writeFileSync(path.join(dir, 'export.key'), 'k'.repeat(40)); fs.writeFileSync(path.join(dir, 'export.user'), 'ledger@test.local');
  assert.equal((await realFetch(`${base}/api/export`, { headers: { 'x-export-key': 'wrong' } })).status, 401);
  const ex = await (await realFetch(`${base}/api/export`, { headers: { 'x-export-key': 'k'.repeat(40) } })).json();
  assert.equal(ex.accounts.length, 6);
  const pay = ex.lines.find((l) => l.external_id === '3');
  assert.deepEqual(pay.moves.map((m) => [m.account_key, m.amount]), [['chq-1', -100], ['visa-2', 100]]);
  assert.equal(ex.lines.find((l) => l.external_id === '1').moves[0].amount, -4.5);
  const later = await (await realFetch(`${base}/api/export?since=2020-01-01T00:00:00Z`, { headers: { 'x-export-key': 'k'.repeat(40) } })).json();
  assert.equal(later.lines.length, 0);
  // The ledger sends its whole file, packed: only what differs is corrected, the answer says how the check came out.
  const zlib = require('zlib');
  const push = (body, key = 'k'.repeat(40), packed = true) => realFetch(`${base}/api/ledger-changes`, { method: 'POST', headers: { 'x-export-key': key, 'content-type': 'application/json', 'x-batch': 'abc123', ...(packed ? { 'content-encoding': 'gzip' } : {}) }, body: packed ? zlib.gzipSync(JSON.stringify(body)) : JSON.stringify(body) });
  assert.equal((await push({ accounts: file.accounts, lines: file.lines }, 'wrong')).status, 401);
  assert.equal((await push({ accounts: [], lines: [] })).status, 400);
  const now_ = (await (await realFetch(`${base}/api/export`, { headers: { 'x-export-key': 'k'.repeat(40) } })).json()).lines;
  const held = (id) => now_.find((l) => l.external_ids.includes(id));
  // The file as the app holds it now, with one coffee put under another category in the ledger.
  const sent = { ...file, lines: file.lines.map((l) => ({ ...l, category: held(l.id) && held(l.id).external_id === l.id ? held(l.id).ledger_category : l.category, description: held(l.id) && held(l.id).external_ids.length === 1 ? held(l.id).description : l.description })) };
  sent.lines[0] = { ...sent.lines[0], category: 'Coffee shops' };
  const first = await (await push(sent)).json();
  assert.equal(first.batch, 'abc123');
  assert.ok(first.differed >= 1 && first.differed < 5, `differed ${first.differed}`);
  assert.deepEqual(first.refused, []);
  assert.deepEqual(first.check.differences, []);
  assert.equal((await (await realFetch(`${base}/api/export`, { headers: { 'x-export-key': 'k'.repeat(40) } })).json()).lines.find((l) => l.external_id === '1').ledger_category, 'Coffee shops');
  assert.ok(fs.readdirSync(path.join(dir, 'ledger-push-copies')).length >= 1, 'a copy of the database is kept first');
  // Sent again, unpacked: nothing more to correct.
  const again2 = await (await push(sent, 'k'.repeat(40), false)).json();
  assert.ok(again2.differed <= first.differed - 1 && again2.check.ok, JSON.stringify(again2).slice(0, 300));
  // A row new to the ledger, on no line here yet, is brought in by the push, once.
  const grown = { ...sent, lines: [...sent.lines, { ...sent.lines[0], id: 'new-1', date: '2026-11-20', description: 'NEW ROW', amount: -12.34, category: sent.lines[0].category, transfer_id: null }] };
  const added = await (await push(grown)).json();
  assert.ok(added.applied >= 1 && added.check.ok, JSON.stringify(added).slice(0, 400));
  const withNew = (await (await realFetch(`${base}/api/export`, { headers: { 'x-export-key': 'k'.repeat(40) } })).json()).lines.filter((l) => l.external_ids.includes('new-1'));
  assert.equal(withNew.length, 1);
  assert.equal(withNew[0].amount, 12.34);
  const twice = await (await push(grown)).json();
  assert.ok(twice.check.ok && (await (await realFetch(`${base}/api/export`, { headers: { 'x-export-key': 'k'.repeat(40) } })).json()).lines.filter((l) => l.external_ids.includes('new-1')).length === 1);
  // A purchase read from email, dated after the balances were read, comes in; when the statement brings it at another amount
  // (a tip) the same line takes the bank's amount and words; and a purchase the statement never showed is taken out again.
  const exp = async () => (await (await realFetch(`${base}/api/export`, { headers: { 'x-export-key': 'k'.repeat(40) } })).json()).lines;
  const mail = { ...sent.lines[0], id: 'mail-1', date: '2026-11-29', description: 'Tim Hortons', amount: -24.72, transfer_id: null, note: 'From an email receipt; the statement will confirm it' };
  const hold = { ...sent.lines[0], id: 'mail-2', date: '2026-11-29', description: 'AMZN Mktp CA', amount: -18.07, transfer_id: null, note: 'From an email card alert; the statement will confirm it' };
  const withMail = await (await push({ ...grown, later_lines: 'history', lines: [...grown.lines, mail, hold] })).json();
  assert.ok(withMail.check.ok, JSON.stringify(withMail).slice(0, 600));
  assert.equal((await exp()).filter((l) => l.external_ids.includes('mail-1')).length, 1);
  const strict = await (await push({ ...grown, lines: [...grown.lines, mail, hold, { ...mail, id: 'mail-3', amount: -3.33 }] })).json();
  assert.ok(strict.refused.some((r) => r.external_id === 'mail-3'));
  const posted = await (await push({ ...grown, later_lines: 'history', lines: [...grown.lines, { ...mail, description: 'TIM HORTONS #1234', amount: -28.5, note: undefined }, hold] })).json();
  assert.ok(posted.check.ok, JSON.stringify(posted).slice(0, 600));
  const tip = (await exp()).filter((l) => l.external_ids.includes('mail-1'));
  assert.equal(tip.length, 1);
  assert.equal(tip[0].amount, 28.5);
  assert.equal(tip[0].description, 'TIM HORTONS #1234');
  const gone = await (await push({ ...grown, later_lines: 'history', lines: [...grown.lines, { ...mail, description: 'TIM HORTONS #1234', amount: -28.5, note: undefined }], withdrawn: ['mail-2', sent.lines[1].id] })).json();
  assert.ok(gone.check.ok, JSON.stringify(gone).slice(0, 600));
  assert.equal(gone.withdrawn, 1);
  assert.equal((await exp()).filter((l) => l.external_ids.includes('mail-2')).length, 0);
  // a row still in the file is never taken out, whatever the list says
  assert.ok((await exp()).some((l) => l.external_ids.includes(String(sent.lines[1].id))));
  // A file whose rows all carry new numbers changes nothing.
  const many = { ...sent, lines: Array.from({ length: 1600 }, (_, i) => ({ ...sent.lines[0], id: `n${i}` })) };
  const no = await push(many);
  assert.equal(no.status, 409);
  assert.match((await no.json()).error, /row ids shifted/);
  assert.equal((await (await realFetch(`${base}/api/export`, { headers: { 'x-export-key': 'k'.repeat(40) } })).json()).lines.find((l) => l.external_id === '1').ledger_category, 'Coffee shops');
  fs.rmSync(path.join(dir, 'export.key')); fs.rmSync(path.join(dir, 'export.user'));
});

test('ledger due dates: a bill and a loan carry what the ledger saw (paid, when, from where); it follows the ledger even after the bill was edited; upcoming shows it paid', async () => {
  const { importHistory, userFor } = require(path.join(root, 'server', 'server.js'));
  const uid = userFor('dues@test.local');
  const accounts = [
    { key: 'd-chq', institution: 'Bank', name: 'Dues chequing', kind: 'chequing', currency: 'CAD', balance: 900, balance_date: '2026-11-27', closed: false },
    { key: 'd-ikea', institution: 'RBC', name: 'IKEA loan', kind: 'loan', currency: 'CAD', balance: 2000, balance_date: '2026-11-27', closed: false, rate: 0, payment_amount: 264.43, frequency: 'monthly', next_due: '2026-12-16' },
  ];
  const hydro = { id: 'hydro', kind: 'bill', name: 'Hydro', payee: 'Hydro', amount: 85, next: '2026-12-01', every: 'monthly', remind: true,
    dues: [{ date: '2026-11-01', status: 'paid', expected: 85, paid: 85, left: 0, paid_on: '2026-11-02', paid_from: 'Triangle Mastercard 5826' }, { date: '2026-12-01', status: 'due', expected: 85, paid: 0, left: 85, paid_on: null, paid_from: null }] };
  const ikea = { id: 'ikea', kind: 'loan', name: 'IKEA loan', payee: 'IKEA', account: 'd-ikea', amount: 264.43, next: '2026-12-16', every: 'monthly',
    dues: [{ date: '2026-11-16', status: 'paid', expected: 264.43, paid: 264.43, left: 0, paid_on: '2026-11-17', paid_from: 'Dues chequing' }] };
  importHistory(uid, { accounts, lines: [], schedules: [hydro, ikea] });
  const { token } = await api('/api/dev-login', { email: 'dues@test.local' });
  const mine = async (table) => (await (await realFetch(`${base}/api/db`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ table, action: 'select' }) })).json()).data;
  let bill = (await mine('bills')).find((b) => b.name === 'Hydro');
  assert.deepEqual(bill.ledger_dues.map((d) => [d.date, d.status]), [['2026-11-01', 'paid'], ['2026-12-01', 'due']]);
  assert.deepEqual((await mine('loans')).find((l) => l.name === 'IKEA loan').ledger_dues.map((d) => [d.date, d.status, d.paid_from]), [['2026-11-16', 'paid', 'Dues chequing']]);
  // the person renames the bill; the ledger later sees Dec 1 paid: the name stays theirs, the status follows the ledger
  await (await realFetch(`${base}/api/db`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ table: 'bills', action: 'update', values: { name: 'Electricity' }, filters: [['id', 'eq', bill.id]] }) })).json();
  importHistory(uid, { accounts, lines: [], schedules: [{ ...hydro, dues: [hydro.dues[0], { ...hydro.dues[1], status: 'paid', paid: 85, left: 0, paid_on: '2026-12-01', paid_from: 'Triangle Mastercard 5826' }] }] }, { replace: true });
  bill = (await mine('bills')).find((b) => b.id === bill.id);
  assert.equal(bill.name, 'Electricity');
  assert.deepEqual(bill.ledger_dues.map((d) => [d.date, d.status]), [['2026-11-01', 'paid'], ['2026-12-01', 'paid']]);
  const up = F.upcoming({ bills: [bill] }, new Date(2026, 10, 28)).find((x) => x.kind === 'bill' && x.date === '2026-12-01');
  assert.deepEqual([up.paid, up.cash], [true, false]);
  assert.match(up.note, /paid \$85\.00 on Dec 1 from Triangle Mastercard 5826/);
});

test('a guess the ledger corrected: the guessed side is withdrawn and the other side pairs with the real row; the app follows, nothing doubled', async () => {
  const { importHistory, userFor } = require(path.join(root, 'server', 'server.js'));
  const uid = userFor('guess@test.local');
  const acc = [
    { key: 'g-neo', institution: 'Neo', name: 'Guess Neo', kind: 'chequing', currency: 'CAD', balance: 0, balance_date: '2026-12-01', closed: false },
    { key: 'g-ws', institution: 'WS', name: 'Guess WS', kind: 'chequing', currency: 'CAD', balance: 0, balance_date: '2026-12-01', closed: false },
    { key: 'g-loan', institution: 'RBC', name: 'Guess loan', kind: 'loan', currency: 'CAD', balance: 549.75, balance_date: '2026-12-01', closed: false },
  ];
  const L = (id, account, amount, transfer_id) => ({ id, date: '2026-11-30', account, description: `ROW ${id}`, amount, currency: 'CAD', category: 'Transfer: Loan/BNPL payment', transfer_id });
  // first the email named no account and the ledger guessed Neo: one payment line, Neo -> loan
  importHistory(uid, { accounts: acc, lines: [L('n1', 'g-neo', -549.75, 'P1'), L('l1', 'g-loan', 549.75, 'P1')] });
  const { token } = await api('/api/dev-login', { email: 'guess@test.local' });
  const mine = async () => (await (await realFetch(`${base}/api/db`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ table: 'transactions', action: 'select' }) })).json()).data;
  assert.deepEqual((await mine()).map((t) => (t.external_ids || [t.external_id]).slice().sort().join()), ['l1,n1']);
  // then the ledger corrects it: n1 is withdrawn, the loan side now pairs with the WS row w1
  const out = importHistory(uid, { accounts: acc, lines: [L('w1', 'g-ws', -549.75, 'P2'), L('l1', 'g-loan', 549.75, 'P2')] }, { replace: true, addNew: true, gone: new Set(['n1']) });
  assert.equal(out.kept_shape, 0);
  const tx = await mine();
  assert.deepEqual(tx.map((t) => (t.external_ids || [t.external_id]).slice().sort().join()), ['l1,w1']);
});

test('a ledger correction that pairs rows anew: two lines become one payment, a pair is split and paired again, nothing is doubled', async () => {
  const { importHistory, userFor } = require(path.join(root, 'server', 'server.js'));
  const uid = userFor('regroup@test.local');
  const acc = [
    { key: 'r-chq', institution: 'Bank', name: 'Regroup chequing', kind: 'chequing', currency: 'CAD', balance: 900, balance_date: '2026-11-27', closed: false },
    { key: 'r-visa', institution: 'Bank', name: 'Regroup Visa', kind: 'credit_card', currency: 'CAD', balance: 50, balance_date: '2026-11-27', closed: false },
  ];
  const L = (id, account, amount, category, transfer_id = null) => ({ id, date: '2026-10-05', account, description: `ROW ${id}`, amount, currency: 'CAD', category, transfer_id });
  const first = [L('a', 'r-chq', -100, 'Transfer: unmatched'), L('b', 'r-visa', 100, 'Refunds & credits'),
    L('x', 'r-chq', -40, 'Transfer: Credit card payment', 'T9'), L('y', 'r-visa', 40, 'Transfer: Credit card payment', 'T9'), L('z', 'r-chq', 40, 'Transfer: unmatched'),
    L('w', 'r-chq', -7, 'Groceries')];
  assert.equal(importHistory(uid, { accounts: acc, lines: first }).lines, 5);
  const { token } = await api('/api/dev-login', { email: 'regroup@test.local' });
  const mine = async () => (await (await realFetch(`${base}/api/db`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ table: 'transactions', action: 'select' }) })).json()).data;
  assert.equal((await mine()).filter((t) => t.type === 'refund').length, 1);
  const fix = [L('a', 'r-chq', -100, 'Transfer: Credit card payment', 'S1'), L('b', 'r-visa', 100, 'Transfer: Credit card payment', 'S1'),
    L('x', 'r-chq', -40, 'Transfer: Cancelled payment', 'R1'), L('z', 'r-chq', 40, 'Transfer: Cancelled payment', 'R1'), L('y', 'r-visa', 40, 'Transfer: Credit card payment')];
  const out = importHistory(uid, { accounts: acc, lines: fix }, { replace: true });
  assert.deepEqual([out.regrouped, out.kept_shape, out.lines], [3, 0, 0]);
  const tx = await mine();
  // Every row is on exactly one line, and the credit on the card is a payment now, not money back.
  assert.deepEqual(tx.flatMap((t) => t.external_ids || [t.external_id]).sort(), ['a', 'b', 'w', 'x', 'y', 'z']);
  // A payment and its reversal on one account stay two lines that cancel out.
  assert.equal(tx.length, 5);
  assert.equal(tx.filter((t) => t.type === 'refund').length, 0);
  assert.equal(tx.find((t) => (t.external_ids || []).includes('b')).type, 'payment');
  // A pairing that names only part of a line leaves the line as it is.
  const part = importHistory(uid, { accounts: acc, lines: [L('a', 'r-chq', -100, 'Transfer: unmatched')] }, { replace: true });
  assert.deepEqual([part.regrouped, part.kept_shape, (await mine()).length], [0, 1, 5]);
  // A correction holding only money in for a spending category does not turn it into income.
  importHistory(uid, { accounts: acc, lines: [...first, L('g1', 'r-chq', -9, 'Groceries'), L('g2', 'r-chq', 5, 'Groceries')] });
  importHistory(uid, { accounts: acc, lines: [{ ...L('g2', 'r-chq', 5, 'Groceries'), description: 'STORE CREDIT', note: 'Instalment 2 of 4' }] }, { replace: true });
  assert.equal((await mine()).find((t) => t.external_id === 'g2').type, 'refund');
  assert.equal((await mine()).find((t) => t.external_id === 'g2').notes, 'Instalment 2 of 4');
  // The ledger numbers its rows again: every line stands for the same rows under the new numbers, and none is lost or doubled.
  const { rekeyHistory } = require(path.join(root, 'server', 'server.js'));
  const before = (await mine()).map((t) => [t.amount, t.type, (t.external_ids || [t.external_id]).length]).sort().join();
  const swap = { a: 'b', b: 'a2', x: 'x', y: 'y', z: 'z', w: 'w9', g1: 'g1', g2: 'g2' };
  const done = rekeyHistory(uid, swap);
  const after = await mine();
  assert.equal(after.map((t) => [t.amount, t.type, (t.external_ids || [t.external_id]).length]).sort().join(), before);
  assert.deepEqual(after.find((t) => t.type === 'payment' && t.amount === 100).external_ids.slice().sort(), ['a2', 'b']);
  assert.ok(after.find((t) => t.id.startsWith('h_w9_')) && done.renumbered >= 2);
  assert.throws(() => rekeyHistory(uid, { b: 'q' }));
  rekeyHistory(uid, Object.fromEntries(Object.entries(swap).map(([k, v]) => [v, k])));
  // The same correction again changes nothing.
  assert.equal(importHistory(uid, { accounts: acc, lines: fix }, { replace: true }).regrouped, 0);
});

test('money paid inside an investment account is kept apart, unless the ledger names the category as income', async () => {
  const { plan } = require(path.join(root, 'server', 'history.js'));
  const file = (rules) => ({ rules,
    accounts: [{ key: 'inv-1', institution: 'Broker', name: 'Savings plan', kind: 'investment', currency: 'CAD', balance: 1000, balance_date: '2026-11-27', closed: false }],
    lines: [
      { id: 1, date: '2026-03-01', account: 'inv-1', amount: 12.5, currency: 'CAD', description: 'DIVIDEND', category: 'Investment activity: Dividend', transfer_id: null },
      { id: 2, date: '2026-03-02', account: 'inv-1', amount: 1.25, currency: 'CAD', description: 'INTEREST', category: 'Investment activity: Interest', transfer_id: null },
      { id: 3, date: '2026-03-03', account: 'inv-1', amount: -2, currency: 'CAD', description: 'INTEREST CHARGED', category: 'Investment activity: InterestCharged', transfer_id: null },
      { id: 4, date: '2026-03-04', account: 'inv-1', amount: -500, currency: 'CAD', description: 'BUY', category: 'Investment activity: Trade', transfer_id: null },
    ] });
  const kinds = (rules) => plan(file(rules), 'u1').rows.map((r) => r.type);
  assert.deepEqual(kinds({}), ['transfer', 'transfer', 'transfer', 'transfer']);
  // Named in full: interest charged is not swept in with interest earned.
  assert.deepEqual(kinds({ income: ['Investment activity: Dividend', 'Investment activity: Interest'] }), ['income', 'income', 'transfer', 'transfer']);
  assert.deepEqual(kinds({ income: ['Investment activity: Dividend'], spending: ['Investment activity: InterestCharged'] }), ['income', 'transfer', 'expense', 'transfer']);
  // A reward paid in another currency is not dollars: it stays apart even when its category is named.
  const usd = file({ income: ['Investment activity: Dividend'] }); usd.lines[0].currency = 'USD';
  assert.equal(plan(usd, 'u1').rows[0].type, 'transfer');
});

test('one learned rule per merchant: store numbers, towns and the card processor in front do not make a new merchant', async () => {
  const { relearn, userFor, db } = require(path.join(root, 'server', 'server.js'));
  const { brandWords } = require(path.join(root, 'server', 'reader.js'));
  assert.deepEqual(brandWords('TIM HORTONS #1769 ETOBICOKE ON'), ['tim', 'hortons']);
  assert.deepEqual(brandWords('Klarna*Uniqlo Canada Toronto [via Klarna: Uniqlo Canada Inc.]'), ['uniqlo', 'canada']);
  assert.deepEqual(brandWords('COSTCO GAS W524 ETOBICOKE'), ['costco', 'gas']);
  const uid = userFor('merchants@test.local');
  const put = db.prepare('INSERT INTO rows (tbl, id, user_id, data) VALUES (?,?,?,?)');
  const line = (i, description, category_id, date = '2026-05-01') => put.run('transactions', `m${i}`, uid, JSON.stringify({ id: `m${i}`, user_id: uid, type: 'expense', status: 'active',
    amount: 10, date, description, category_id, category_name: category_id }));
  line(1, 'Uniqlo Canada Inc. Toronto CAN', 'clothes');
  line(2, 'Uniqlo Canada POS_CA_V Concord ON', 'clothes');
  line(3, 'KLARNA* UNIQLO CANADA VANCOUVER BC [via Klarna: Uniqlo Canada]', 'clothes');
  line(4, 'UNIQLO EATON CENTRE', 'clothes');
  line(5, 'TIM HORTONS #1769 ETOBICOKE', 'dining');
  line(6, 'TIM HORTONS APP TORONTO, ON', 'dining');
  line(7, 'COSTCO WHOLESALE W524 ETOBICOKE', 'groceries');
  line(8, 'COSTCO GAS W524 ETOBICOKE', 'fuel');
  line(9, 'THE HOME DEPOT #7001', 'shopping');
  line(10, 'THE SOURCE #123', 'shopping');
  put.run('category_rules', `rule:${uid}:netflix`, uid, JSON.stringify({ id: `rule:${uid}:netflix`, user_id: uid, key: 'netflix', merchant: 'Netflix', category_id: 'fun', source: 'set' }));
  relearn(uid);
  const rules = db.prepare("SELECT data FROM rows WHERE tbl = 'category_rules' AND user_id = ?").all(uid).map((r) => JSON.parse(r.data));
  const of = (k) => rules.find((r) => r.key === k);
  assert.deepEqual(rules.map((r) => r.key).sort(), ['costcogas', 'costcowholesale', 'netflix', 'thehomedepot', 'thesource', 'timhortons', 'uniqlo']);
  assert.deepEqual([of('uniqlo').merchant, of('uniqlo').uses, of('uniqlo').category_id], ['Uniqlo', 4, 'clothes']);
  assert.equal(of('timhortons').uses, 2);
  // The same store under another category stays its own merchant, and what the person set is left alone.
  assert.equal(of('costcogas').category_id, 'fuel');
  assert.equal(of('netflix').source, 'set');
  // Working it out again changes nothing.
  relearn(uid);
  assert.equal(db.prepare("SELECT count(*) n FROM rows WHERE tbl = 'category_rules' AND user_id = ?").get(uid).n, 7);
});

test('amounts with half a cent, and many small ones, never leave a balance with more than two decimals', async () => {
  const acct = await add('bank_accounts', { name: 'Rounding chequing', balance: 1000, account_type: 'checking' });
  const src = `bank_account:${acct.id}`;
  let a = await accounts();
  for (const amount of [1.005, 49.995, 0.015, 0.1, 0.2, 33.33, 33.33, 33.34]) {
    try { await M.recordExpense({ amount, source: src, date: '2026-11-05', description: `Half cent ${amount}` }, a); } catch (e) { assert.match(String(e.message), /cent|amount|decimal/i); }
    a = await accounts();
  }
  const bal = (await get('bank_accounts', acct.id)).balance;
  assert.equal(Math.round(bal * 100) / 100, bal, `balance ${bal}`);
  const lines = (await db.from('transactions').select('*')).data.filter((t) => String(t.description).startsWith('Half cent'));
  for (const t of lines) assert.equal(Math.round(t.amount * 100) / 100, t.amount, `line amount ${t.amount}`);
  // What left the account is exactly what the lines say.
  const out = lines.reduce((n, t) => n + Math.round(t.amount * 100), 0);
  assert.equal(Math.round((1000 - bal) * 100), out);
});

test('amounts that are not real amounts are refused: zero, below zero, not a number, absurdly large', async () => {
  const a = await accounts();
  for (const amount of [0, -5, NaN, Infinity, 1e12, '12abc']) {
    await assert.rejects(M.recordExpense({ amount, source: `bank_account:${chq.id}`, date: '2026-11-05', description: 'Bad amount' }, a), undefined, `amount ${amount}`);
  }
  for (const date of ['2026-02-30', '2026-13-01', 'yesterday']) {
    await assert.rejects(M.recordExpense({ amount: 5, source: `bank_account:${chq.id}`, date, description: 'Bad date' }, a), undefined, `date ${date}`);
  }
  const bad = (await db.from('transactions').select('*')).data.filter((t) => ['Bad amount', 'Bad date'].includes(t.description));
  assert.equal(bad.length, 0);
});

test('repeating dates at the edges: leap day, the end of February, the turn of the year, the clock change', () => {
  assert.equal(S.nextDue('2028-02-29', 'yearly'), '2029-02-28');
  assert.equal(S.nextDue('2029-02-28', 'yearly', 29), '2030-02-28');
  assert.equal(S.nextDue('2031-02-28', 'yearly', 29), '2032-02-29');
  assert.equal(S.nextDue('2028-01-31', 'monthly'), '2028-02-29');
  assert.equal(S.nextDue('2028-02-29', 'monthly', 31), '2028-03-31');
  assert.equal(S.nextDue('2027-01-30', 'monthly'), '2027-02-28');
  assert.equal(S.nextDue('2026-12-15', 'monthly'), '2027-01-15');
  assert.equal(S.nextDue('2026-12-31', 'quarterly'), '2027-03-31');
  assert.equal(S.nextDue('2026-11-30', 'quarterly'), '2027-02-28');
  // Two weeks is fourteen days, whatever the clock does in between (clocks change on 1 November 2026 and 14 March 2027).
  assert.equal(S.nextDue('2026-10-25', 'biweekly'), '2026-11-08');
  assert.equal(S.nextDue('2027-03-07', 'biweekly'), '2027-03-21');
  assert.equal(S.nextDue('2026-12-28', 'weekly'), '2027-01-04');
  // Twice a month on the 16th and the 31st: February has its last day.
  assert.equal(S.nextDue('2027-02-16', 'semimonthly', 31), '2027-02-28');
  assert.equal(S.nextDue('2027-02-28', 'semimonthly', 31), '2027-03-16');
  // A date left years behind is brought to the first day on or after today, on its own day of the month.
  assert.equal(S.rollForward('2019-01-31', 'monthly', new Date(2026, 10, 28)), '2026-11-30');
  assert.equal(S.rollForward('2020-02-29', 'yearly', new Date(2026, 10, 28)), '2027-02-28');
  assert.deepEqual(S.dueDatesBetween('2026-12-31', 'monthly', 31, '2027-01-01', '2027-04-30'), ['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
});

test('money back in a month with nothing bought, and more money back than was spent, lowers spending below zero without breaking the budget', () => {
  const tx = [
    { id: 'r1', type: 'refund', status: 'active', amount: 80, date: '2026-12-02', category_id: 'shopping' },
    { id: 'e1', type: 'expense', status: 'active', amount: 30, date: '2026-12-03', category_id: 'shopping' },
    { id: 'x1', type: 'transfer', status: 'active', amount: 500, date: '2026-12-03' },
    { id: 'p1', type: 'payment', status: 'active', amount: 400, date: '2026-12-04', category_id: 'credit_card_payment' },
    { id: 'l1', type: 'loan_payment', status: 'active', amount: 300, date: '2026-12-04' },
    { id: 'i1', type: 'income', status: 'active', amount: 2000, date: '2026-12-05', category_id: 'salary' },
  ];
  const spent = S.spentByCategory(tx, '2026-12-01', '2026-12-31');
  // Only purchases and money back count: transfers, card payments, loan payments and income are not spending.
  assert.deepEqual(spent, { shopping: -50 });
  const b = S.budgetMonth(tx, { shopping: 100 }, [{ id: 'shopping', name: 'Shopping' }], '2026-12', new Date(2026, 11, 10));
  // A budget never shows less than nothing spent: the whole limit is left.
  assert.deepEqual([b[0].spent, b[0].left, b[0].over], [0, 100, false]);
});

test('the year lists money in by where it comes from, not by each wording the bank used', () => {
  const tx = [
    { type: 'income', amount: 3000, date: '2026-01-15', description: 'Deposit Aft INTERAC CORP.', category_name: 'Salary' },
    { type: 'income', amount: 3000, date: '2026-01-30', description: 'payroll deposit Interac Corp.', category_name: 'Salary' },
    { type: 'income', amount: 700, date: '2026-02-13', description: 'EFT Deposit from INTERAC CORP.', category_name: 'Salary' },
    { type: 'income', amount: 12, date: '2026-03-31', description: 'Dividend XEQT: cash distribution, record date 2026-03-25', category_name: 'Investment activity: Dividend' },
    { type: 'income', amount: 9, date: '2026-06-30', description: 'Dividend XDU: cash distribution, record date 2026-06-25', category_name: 'Investment activity: Dividend' },
    { type: 'income', amount: 40, date: '2026-04-01', description: 'EFT Deposit from ACME LTD. TORONTO' },
    { type: 'income', amount: 60, date: '2026-05-01', description: 'Deposit Aft Acme Ltd' },
    { type: 'expense', amount: 49.6, date: '2026-05-02', description: 'Margin interest', category_name: 'Investment activity: InterestCharged' },
  ];
  const s = P.yearSummary(tx, 2026);
  assert.deepEqual(s.income.by, [{ name: 'Salary', amount: 6700 }, { name: 'Acme', amount: 100 }, { name: 'Investment activity: Dividend', amount: 21 }]);
  assert.equal(s.interest, 49.6);
});

test('a pending purchase that posts for another amount takes the place of the pending line: a tip, a pump hold, and not a second visit', async () => {
  const { plan } = require(path.join(root, 'server', 'reader.js'));
  const pend = (id, description, amount, date) => ({ id, type: 'expense', status: 'active', pending: true, amount, date, description, payment_method: 'credit_card', payment_method_id: 'v1' });
  const ctx = { bankAccounts: [], creditCards: [{ id: 'v1', name: 'Visa', last4: '4321', balance: 300 }],
    transactions: [pend('t1', 'THE KEG TORONTO', 80, '2026-11-20'), pend('t2', 'ESSO 123 ETOBICOKE', 150, '2026-11-21'), pend('t3', 'STARBUCKS', 5, '2026-11-21'), pend('t4', 'STARBUCKS', 6, '2026-11-22')] };
  const p = plan({ kind: 'transactions', accounts: [{ name: 'Visa', last4: '4321', type: 'credit_card' }], lines: [
    { date: '2026-11-22', merchant: 'THE KEG TORONTO', amount: 94.4, direction: 'out', type: 'purchase' },
    { date: '2026-11-23', merchant: 'ESSO 123 ETOBICOKE', amount: 78.12, direction: 'out', type: 'purchase' },
    { date: '2026-11-23', merchant: 'THE KEG TORONTO', amount: 310, direction: 'out', type: 'purchase' },
    { date: '2026-11-23', merchant: 'STARBUCKS', amount: 5.5, direction: 'out', type: 'purchase' },
    { date: '2026-11-22', merchant: 'STARBUCKS', amount: 6, direction: 'out', type: 'purchase' },
  ] }, ctx, 's9');
  const [tip, fuel, big, coffee, posted] = p.lines;
  assert.deepEqual([tip.action, tip.replaces_id, tip.was_amount], ['record', 't1', 80]);
  assert.deepEqual([fuel.action, fuel.replaces_id], ['record', 't2']);
  // Far more than the pending amount is another visit; two pending lines that both fit decide nothing; the same amount simply posts.
  assert.deepEqual([big.action, big.replaces_id], ['record', undefined]);
  assert.equal(coffee.replaces_id, undefined);
  assert.deepEqual([posted.action, posted.existing_id], ['mark_posted', 't4']);
  // In the app: the pending line is taken back and the posted one recorded, so the card owes the posted amount once.
  const c = await add('credit_cards', { name: 'Tip card', balance: 0, credit_limit: 1000 });
  let a = await accounts();
  const first = await M.recordExpense({ amount: 80, source: `credit_card:${c.id}`, date: '2026-11-20', description: 'THE KEG TORONTO', extra: { pending: true } }, a);
  a = await accounts();
  await M.replaceTransaction(first.transaction.id, () => M.recordExpense({ amount: 94.4, source: `credit_card:${c.id}`, date: '2026-11-22', description: 'THE KEG TORONTO' }, a));
  assert.equal((await get('credit_cards', c.id)).balance, 94.4);
  const live = (await db.from('transactions').select('*')).data.filter((t) => t.description === 'THE KEG TORONTO' && String(t.card_id || t.payment_method_id) === String(c.id) && t.status === 'active');
  assert.deepEqual(live.map((t) => t.amount), [94.4]);
});

test('nothing recorded, an empty month, an end before a start: every figure is a plain number, never NaN, undefined or minus zero', () => {
  const today = new Date(2026, 10, 28);
  const flat = (v, out = []) => { if (v && typeof v === 'object') for (const x of Object.values(v)) flat(x, out); else out.push(v); return out; };
  const fine = (name, v) => { for (const x of flat(v)) { assert.ok(x !== undefined && !(typeof x === 'number' && (Number.isNaN(x) || !Number.isFinite(x) || Object.is(x, -0))), `${name}: ${String(x)} in ${JSON.stringify(v).slice(0, 200)}`); } };
  const none = { bankAccounts: [], creditCards: [], loans: [], investments: [], assets: [] };
  fine('position', F.position(none, today));
  fine('monthEnd', F.monthEnd({ liquid: 0 }, today));
  fine('upcoming', F.upcoming({ ...none, bills: [], transactions: [] }, today));
  fine('monthlyCost', F.monthlyCost(none, today));
  fine('year', (({ lines, ...rest }) => rest)(P.yearSummary([], 2026)));
  fine('spent', S.spentByCategory([], '2026-12-01', '2026-11-01'));
  fine('budget', S.budgetMonth([], { dining: 100 }, [{ id: 'dining', name: 'Dining' }], '2026-02', today));
  fine('budget with nothing', S.budgetMonth([{ type: 'refund', status: 'active', amount: 5, date: '2026-02-03', category_id: 'dining' }], { dining: 100 }, [{ id: 'dining', name: 'Dining' }], '2026-02', today));
  fine('recurring', S.findRecurring([], [], today));
  fine('charges', P.chargesToCheck([], today));
  fine('pace', P.spendingPace({}, {}));
  fine('payoff', P.payoffPlan([], 0));
  fine('goals', P.goalsProgress([], none, today));
  fine('rewards', P.rewardsEarned({ reward_percent: 1 }, [], '2026-11'));
  // A card with no limit, a loan with no rate and an account with no balance are still plain numbers.
  fine('odd accounts', F.position({ bankAccounts: [{ id: 'b', name: 'B' }], creditCards: [{ id: 'c', name: 'C', balance: 10 }], loans: [{ id: 'l', name: 'L', balance: 100 }], investments: [], assets: [] }, today));
  fine('odd cost', F.monthlyCost({ creditCards: [{ id: 'c', name: 'C', balance: 10 }], loans: [{ id: 'l', name: 'L', balance: 100 }], bankAccounts: [] }, today));
});

test('pay every two weeks: a month with three pay days counts all three, and a bill on the 30th still falls in February', () => {
  // Fridays from 2 January 2026: January has the 2nd, 16th and 30th.
  assert.deepEqual(S.dueDatesBetween('2026-01-02', 'biweekly', undefined, '2026-01-01', '2026-01-31'), ['2026-01-02', '2026-01-16', '2026-01-30']);
  assert.deepEqual(S.dueDatesBetween('2026-01-02', 'biweekly', undefined, '2026-02-01', '2026-02-28'), ['2026-02-13', '2026-02-27']);
  assert.deepEqual(S.dueDatesBetween('2026-01-30', 'monthly', 30, '2026-02-01', '2026-03-31'), ['2026-02-28', '2026-03-30']);
  const m = F.monthEnd({ liquid: 100, incomeSchedules: [{ id: 'p', source: 'Pay', amount: 1000, frequency: 'biweekly', next_date: '2026-01-02', is_active: true }] }, new Date(2026, 0, 1));
  assert.equal(m.coming, 3000);
});

test('words that hold page code or a spreadsheet formula are kept as plain words', async () => {
  const a = await accounts();
  const text = '<img src=x onerror=alert(1)> =HYPERLINK("http://x") "quoted", comma';
  const r = await M.recordExpense({ amount: 1, source: `bank_account:${chq.id}`, date: '2026-11-06', description: text }, a);
  assert.equal((await get('transactions', r.transaction.id)).description, text);
  const csv = P.toCsv([[text, '-1+2', '+3', '@x', 5]]);
  // Each cell a spreadsheet would run starts with a quote mark instead, and quotes inside are doubled.
  assert.ok(!/(^|,)"?[=+\-@]/.test(csv.split('\n')[0]) , csv);
  assert.ok(csv.includes('""quoted""'));
});

test('a full card number typed into any words is kept only as its last four digits', async () => {
  const a = await accounts();
  const r = await M.recordExpense({ amount: 2, source: `bank_account:${chq.id}`, date: '2026-11-06', description: 'Paid with 4111 1111 1111 1111 at the till', notes: 'ref 4111-1111-1111-1111, order 1234567890123456' }, a);
  const t = await get('transactions', r.transaction.id);
  assert.equal(t.description, 'Paid with card ending 1111 at the till');
  // A long number that is not a card number (an order number) is left as it is.
  assert.equal(t.notes, 'ref card ending 1111, order 1234567890123456');
  const acct = await add('bank_accounts', { name: 'Card 5555555555554444 account', balance: 1, account_type: 'checking' });
  assert.equal(acct.name, 'Card card ending 4444 account');
});

test('an amount a hair from zero is shown as $0.00, and half a cent rounds up', async () => {
  const H = await import(pathToFileURL(path.join(lib, 'helpers.mjs')));
  assert.deepEqual([-0.001, -0.004, 0, 1e-9, 1.005, 0.005, -1.005, 1234.5].map(H.formatCurrency), ['$0.00', '$0.00', '$0.00', '$0.00', '$1.01', '$0.01', '-$1.01', '$1,234.50']);
});

test('pay-later plans under one account become bills tied to it, and interest put off by a promotion costs nothing until it ends', () => {
  const { plan } = require(path.join(root, 'server', 'history.js'));
  const p = plan({
    accounts: [
      { key: 'chq', institution: 'Bank', name: 'Chequing', kind: 'chequing', currency: 'CAD', balance: 500, balance_date: '2026-11-27' },
      { key: 'paylater', institution: 'Affirm', name: 'Affirm loans', kind: 'bnpl', currency: 'CAD', balance: 900, balance_date: '2026-11-27' },
      { key: 'store', institution: 'Flexiti', name: 'Store card', kind: 'bnpl', currency: 'CAD', balance: 4000, balance_date: '2026-11-27', rate: 31.99, payment_amount: 485, frequency: 'monthly', next_due: '2026-12-09', deferred_interest_until: '2027-08-30' },
    ],
    lines: [],
    schedules: [
      { id: 'affirm-phone', name: 'Affirm: phone', kind: 'bnpl', payee: 'Affirm', amount: 78.5, next: '2026-12-18', every: 'monthly', autopay: true, pay_account: 'chq' },
      { id: 'affirm-sofa', name: 'Affirm: sofa', kind: 'bnpl', payee: 'Affirm', amount: 151.77, next: '2026-12-28', every: 'once', autopay: true, pay_account: 'chq' },
      { id: 'store-plan', name: 'Store card plan', kind: 'bnpl', payee: 'Flexiti', account: 'store', amount: 485, next: '2026-12-09', every: 'monthly' },
    ],
  }, 'u1');
  const loan = (k) => p.accounts.find((a) => a.key === k).values;
  assert.deepEqual(p.bills.map((b) => [b.name, b.amount, b.frequency, b.loan_id === loan('paylater').id, b.payment_method]), [['Affirm: phone', 78.5, 'monthly', true, 'bank_account'], ['Affirm: sofa', 151.77, 'once', true, 'bank_account']]);
  assert.deepEqual([loan('paylater').paid_by_bills, loan('store').paid_by_bills, loan('store').deferred_until], [true, undefined, '2027-08-30']);
  // The account with plans is not asked for a payment, and the put-off interest is no monthly cost until the day after it ends.
  const need = (l) => I.issues({ loans: [l], today: '2026-11-28' }).filter((x) => x.kind === 'need').length;
  assert.deepEqual([need({ ...loan('paylater') }), need({ ...loan('paylater'), paid_by_bills: false })], [0, 1]);
  const cost = (d) => F.monthlyCost({ loans: [loan('store')] }, d).total;
  assert.equal(cost(new Date(2026, 10, 28)), 0);
  assert.ok(cost(new Date(2027, 7, 31)) > 100);
});

test('a bill that ends: its last instalment is the last day it falls due', () => {
  const bill = { id: 'k', name: 'Klarna: shirt', amount: 54.79, frequency: 'biweekly', next_date: '2026-12-05', end_date: '2027-01-02', status: 'active', key: 'x' };
  const dates = (today, end) => F.billDates([bill], [], today, end).map((x) => x.date);
  assert.deepEqual(dates(new Date(2026, 10, 28), '2027-03-31'), ['2026-12-05', '2026-12-19', '2027-01-02']);
  assert.deepEqual(dates(new Date(2027, 1, 1), '2027-03-31'), []);
  // With no end it keeps going.
  assert.equal(F.billDates([{ ...bill, end_date: null }], [], new Date(2026, 10, 28), '2027-03-31').length, 9);
});

test('a plan the ledger later marks closed (moved to another firm) is put away at $0, once, and reopening it stays yours', async () => {
  const S = require(path.join(root, 'server', 'server.js'));
  const uid = S.userFor('closed-plan@test.local');
  const line = { id: '1', date: '2026-03-20', account: 'chq', description: 'PAYROLL', amount: 100, currency: 'CAD', category: 'Income: Payroll', transfer_id: null };
  const chq = { key: 'chq', institution: 'Bank', name: 'Chequing', kind: 'chequing', currency: 'CAD', balance: 100, balance_date: '2026-11-27', closed: false };
  const plan = (closed) => ({ key: 'grrsp-1', institution: 'Manulife', name: 'Group RRSP', kind: 'investment', currency: 'CAD',
    balance: closed ? 0 : 4508.91, balance_date: closed ? '2026-05-25' : '2026-03-31', closed, note: closed ? 'Moved to the WS RRSP.' : 'Last statement.' });
  S.importHistory(uid, { accounts: [chq, plan(false)], lines: [line] });
  const get = () => S.db.prepare("SELECT data FROM rows WHERE tbl = 'investments' AND user_id = ?").all(uid).map((r) => JSON.parse(r.data)).find((x) => x.external_key === 'grrsp-1');
  assert.equal(get().archived, false);
  assert.equal(get().balance, 4508.91);
  S.importHistory(uid, { accounts: [chq, plan(true)], lines: [line] }, { replace: true, addNew: true });
  const shut = get();
  assert.deepEqual([shut.archived, shut.balance, shut.balance_as_of, shut.notes], [true, 0, '2026-05-25', 'Moved to the WS RRSP.']);
  // Opened again by hand: the next push leaves it open.
  S.db.prepare("UPDATE rows SET data = json_set(data, '$.archived', json('false')) WHERE tbl = 'investments' AND user_id = ? AND id = ?").run(uid, String(shut.id));
  S.importHistory(uid, { accounts: [chq, plan(true)], lines: [line] }, { replace: true, addNew: true });
  assert.equal(get().archived, false);
});

test('an account whose balance the ledger keeps without lines (a plan, a lender schedule) follows each newer balance, unless you set it here', async () => {
  const S = require(path.join(root, 'server', 'server.js'));
  const uid = S.userFor('kept-balance@test.local');
  const line = { id: '1', date: '2026-03-20', account: 'chq', description: 'PAYROLL', amount: 100, currency: 'CAD', category: 'Income: Payroll', transfer_id: null };
  const chq = { key: 'chq', institution: 'Bank', name: 'Chequing', kind: 'chequing', currency: 'CAD', balance: 100, balance_date: '2026-11-27', closed: false };
  const plan = (balance, day, source = 'Klarna: 5 instalments not yet paid') => ({ key: 'klarna', institution: 'Klarna', name: 'Klarna (Pay in 4)', kind: 'bnpl', currency: 'CAD', balance, balance_date: day, closed: false, ...(source ? { balance_source: source } : {}) });
  S.importHistory(uid, { accounts: [chq, plan(221.14, '2026-11-27')], lines: [line] });
  const get = () => S.db.prepare("SELECT data FROM rows WHERE tbl = 'loans' AND user_id = ?").all(uid).map((r) => JSON.parse(r.data)).find((x) => x.external_key === 'klarna');
  assert.deepEqual([get().balance, get().balance_source], [221.14, 'Klarna: 5 instalments not yet paid']);
  S.importHistory(uid, { accounts: [chq, plan(202.22, '2026-11-30')], lines: [line] }, { replace: true, addNew: true });
  assert.deepEqual([get().balance, get().balance_as_of], [202.22, '2026-11-30']);
  const pts = S.db.prepare("SELECT data FROM rows WHERE tbl = 'balance_points' AND user_id = ?").all(uid).map((r) => JSON.parse(r.data)).filter((p) => p.account_id === get().id);
  assert.ok(pts.some((p) => p.date === '2026-11-30' && p.value === 202.22), 'the new balance is a dated point in the history');
  // An older reading never replaces a newer one.
  S.importHistory(uid, { accounts: [chq, plan(250, '2026-11-01')], lines: [line] }, { replace: true, addNew: true });
  assert.equal(get().balance, 202.22);
  // An account with lines follows the file's balance on a newer day too (the lines brought in do not move it here), while
  // nothing was changed here since its last balance from the file.
  S.importHistory(uid, { accounts: [{ ...chq, balance: 999, balance_date: '2026-12-01' }, plan(202.22, '2026-11-30')], lines: [line] }, { replace: true, addNew: true });
  const c = S.db.prepare("SELECT data FROM rows WHERE tbl = 'bank_accounts' AND user_id = ?").all(uid).map((r) => JSON.parse(r.data)).find((x) => x.external_key === 'chq');
  assert.equal(c.balance, 999);
  // A balance set here by hand stays until you change it again.
  S.db.prepare("UPDATE rows SET data = json_set(data, '$.balance', 180, '$.balance_as_of', '2026-12-01') WHERE tbl = 'loans' AND user_id = ? AND id = ?").run(uid, String(get().id));
  S.importHistory(uid, { accounts: [chq, plan(150, '2026-12-02')], lines: [line] }, { replace: true, addNew: true });
  assert.equal(get().balance, 180);
});

test('plans inside a card come from the ledger tied to their card, and follow each newer reading even after an instalment was billed here', async () => {
  const S = require(path.join(root, 'server', 'server.js'));
  const uid = S.userFor('card-plans@test.local');
  const line = { id: '1', date: '2026-11-20', account: 'mbna', description: 'AMAZON', amount: -500, currency: 'CAD', category: 'Shopping', transfer_id: null };
  const card = { key: 'mbna', institution: 'MBNA', name: 'MBNA Mastercard 6274', kind: 'credit_card', currency: 'CAD', balance: -500, balance_date: '2026-11-27', closed: false };
  const plan = (balance, day, next, extra = {}) => ({ key: 'mbna-plans-2027-09', institution: 'MBNA', name: 'MBNA plans ending Sep 2027', kind: 'plan', on_card: 'mbna', currency: 'CAD',
    balance, balance_date: day, balance_source: 'MBNA plan list of 2026-11-27, one instalment billed per statement', payment_amount: 40, frequency: 'monthly', next_due: next, rate: 0, closed: false, ...extra });
  const r = S.importHistory(uid, { accounts: [card, plan(400, '2026-11-27', '2026-12-04')], lines: [line] });
  assert.ok(!(r.problems || []).some((x) => /plans/.test(x)), JSON.stringify(r.problems));
  const loans = () => S.db.prepare("SELECT data FROM rows WHERE tbl = 'loans' AND user_id = ?").all(uid).map((x) => JSON.parse(x.data));
  const cardRow = S.db.prepare("SELECT data FROM rows WHERE tbl = 'credit_cards' AND user_id = ?").all(uid).map((x) => JSON.parse(x.data))[0];
  const p = () => loans().find((x) => x.external_key === 'mbna-plans-2027-09');
  assert.deepEqual([p().on_card_id, p().loan_type, p().balance, p().payment_amount, p().next_payment_date], [cardRow.id, 'plan', 400, 40, '2026-12-04']);
  // The app bills the instalment on its day (as loanPayments does): balance down, next date on.
  S.db.prepare("UPDATE rows SET data = json_set(data, '$.balance', 360, '$.next_payment_date', '2027-01-04', '$.last_billed', '2026-12-04', '$.balance_as_of', '2026-12-05') WHERE tbl = 'loans' AND user_id = ? AND id = ?").run(uid, String(p().id));
  // The ledger's next reading (after the Jan statement) still wins, with its next due date.
  S.importHistory(uid, { accounts: [card, plan(320, '2027-01-04', '2027-02-04')], lines: [line] }, { replace: true, addNew: true });
  assert.deepEqual([p().balance, p().next_payment_date, p().balance_as_of], [320, '2027-02-04', '2027-01-04']);
  // A plan that is paid off is put away.
  S.importHistory(uid, { accounts: [card, plan(0, '2027-09-04', null, { closed: true })], lines: [line] }, { replace: true, addNew: true });
  assert.equal(p().archived, true);
});

test('a card\'s purchase rate comes from the ledger and follows a newer one; a rate typed here stays', async () => {
  const S = require(path.join(root, 'server', 'server.js'));
  const uid = S.userFor('card-rate@test.local');
  const line = { id: '1', date: '2026-11-20', account: 'pc', description: 'SHOPPERS', amount: -20, currency: 'CAD', category: 'Health', transfer_id: null };
  const card = (rate) => ({ key: 'pc', institution: 'PC Financial', name: 'PC Mastercard 3189', kind: 'credit_card', currency: 'CAD', balance: -20, balance_date: '2026-11-27', closed: false, rate });
  S.importHistory(uid, { accounts: [card(21.99)], lines: [line] });
  const get = () => S.db.prepare("SELECT data FROM rows WHERE tbl = 'credit_cards' AND user_id = ?").all(uid).map((x) => JSON.parse(x.data))[0];
  assert.equal(get().interest_rate, 21.99);
  S.importHistory(uid, { accounts: [card(22.99)], lines: [line] }, { replace: true, addNew: true });
  assert.equal(get().interest_rate, 22.99);
  S.db.prepare("UPDATE rows SET data = json_set(data, '$.interest_rate', 19.99) WHERE tbl = 'credit_cards' AND user_id = ?").run(uid);
  S.importHistory(uid, { accounts: [card(23.99)], lines: [line] }, { replace: true, addNew: true });
  assert.equal(get().interest_rate, 19.99);
});

test('questions from the ledger come in with the file, keep your answer, go back out in the export, and leave once the ledger stops asking', async () => {
  const S = require(path.join(root, 'server', 'server.js'));
  const uid = S.userFor('ledger-questions@test.local');
  const line = { id: '1', date: '2026-11-20', account: 'chq', description: 'PAYROLL', amount: 100, currency: 'CAD', category: 'Income: Payroll', transfer_id: null };
  const chq = { key: 'chq', institution: 'Bank', name: 'Chequing', kind: 'chequing', currency: 'CAD', balance: 100, balance_date: '2026-11-27', closed: false };
  const q1 = { id: 'refund:3405', kind: 'refund', title: 'Did Amazon refund $112.99 for the Nanoleaf return?', text: 'Returned Oct 17; no refund seen.', money: 112.99, options: ['Refund received', 'I kept the item', 'Still waiting'] };
  const q2 = { id: 'row:99', kind: 'category', title: 'What was $40.00 at SQ *CAFE on Nov 3?', text: 'Not yet filed.', money: 40, options: ['Restaurants & delivery', 'Groceries'], free: 'Or type the category' };
  // The ledger's sync keeps them on the way in (the file it imports is the part that differs, questions whole).
  assert.deepEqual(require(path.join(root, 'server', 'ledger-sync')).differing({ accounts: [chq], lines: [line], questions: [q1, q2] }, S.exportData(uid)).questions.map((q) => q.id), ['refund:3405', 'row:99']);
  S.importHistory(uid, { accounts: [chq], lines: [line], questions: [q1, q2] });
  const qs = () => S.db.prepare("SELECT data FROM rows WHERE tbl = 'ledger_questions' AND user_id = ?").all(uid).map((x) => JSON.parse(x.data));
  assert.deepEqual(qs().map((q) => q.id).sort(), ['refund:3405', 'row:99']);
  S.db.prepare("UPDATE rows SET data = json_set(data, '$.answer', 'I kept the item', '$.answered_at', '2026-12-03T10:00:00Z') WHERE tbl = 'ledger_questions' AND user_id = ? AND id = ?").run(uid, 'refund:3405');
  // The next file still asks both (the ledger has not read the answer yet): the answer stays; the wording follows the file.
  S.importHistory(uid, { accounts: [chq], lines: [line], questions: [{ ...q1, text: 'Returned Oct 17; 47 days, no refund seen.' }, q2] }, { replace: true, addNew: true });
  const a1 = qs().find((q) => q.id === 'refund:3405');
  assert.deepEqual([a1.answer, a1.text], ['I kept the item', 'Returned Oct 17; 47 days, no refund seen.']);
  const ex = S.exportData(uid);
  assert.deepEqual(ex.answers.map((a) => [a.id, a.answer]), [['refund:3405', 'I kept the item']]);
  // The ledger took the answer and stops asking; the unanswered question it no longer asks goes too.
  S.importHistory(uid, { accounts: [chq], lines: [line], questions: [] }, { replace: true, addNew: true });
  assert.deepEqual(qs().map((q) => q.id), []);
});

test('the ledger\'s questions are in To sort out: most money first, each option one tap, a typed answer where it asks for one, the answer shown once given', () => {
  const asks = [
    { id: 'row:9', title: 'What was $40.00 at SQ *CAFE?', text: 'Not filed.', money: 40, options: ['Groceries', 'Restaurants & delivery'], free: 'Or type the category' },
    { id: 'refund:3405:0', title: 'Did Amazon refund $112.99?', text: 'No refund seen.', money: 112.99, options: ['Refund received', 'I kept the item', 'Still waiting'] },
  ];
  const list = I.issues({ asks }).filter((i) => i.kind === 'ledger');
  assert.deepEqual(list.map((i) => i.id), ['ledger:refund:3405:0', 'ledger:row:9']);
  assert.deepEqual(list[0].fixes.filter((f) => f.do === 'answer').map((f) => f.value), ['Refund received', 'I kept the item', 'Still waiting']);
  const typed = list[1].fixes.find((f) => f.do === 'answer' && f.input === 'text');
  assert.ok(typed && typed.ask === 'Or type the category' && typed.max === 200);
  const done = I.issues({ asks: [{ ...asks[1], answer: 'I kept the item' }] }).find((i) => i.kind === 'ledger');
  assert.ok(done.text.includes('You answered "I kept the item"'));
  assert.deepEqual(done.fixes.map((f) => f.label), ['Change the answer', 'Leave it']);
});

test('what the ledger notes about an account follows the file (a closed one: when and where the money went), unless you changed the note', async () => {
  const S = require(path.join(root, 'server', 'server.js'));
  const uid = S.userFor('account-notes@test.local');
  const line = { id: '1', date: '2026-01-10', account: 'old', description: 'TRANSFER OUT', amount: -50, currency: 'CAD', category: 'Groceries', transfer_id: null };
  const acct = (note, extra = {}) => ({ key: 'old', institution: 'Neo', name: 'Old savings', kind: 'savings', currency: 'CAD', balance: 0, balance_date: '2026-11-27', closed: true, note, ...extra });
  S.importHistory(uid, { accounts: [acct('First note.')], lines: [line] });
  const get = () => S.db.prepare("SELECT data FROM rows WHERE tbl = 'bank_accounts' AND user_id = ?").all(uid).map((r) => JSON.parse(r.data)).find((x) => x.external_key === 'old');
  assert.equal(get().notes, 'First note.');
  S.importHistory(uid, { accounts: [acct('Closed after 2026-01-10. Last money out: $50.00 to Chequing on 2026-01-10. History kept.', { balance_date: '2026-01-10' })], lines: [line] }, { replace: true, addNew: true });
  assert.deepEqual([get().notes.slice(0, 25), get().balance_as_of], ['Closed after 2026-01-10. ', '2026-01-10']);
  // A note written here stays.
  S.db.prepare("UPDATE rows SET data = json_set(data, '$.notes', 'Mine.') WHERE tbl = 'bank_accounts' AND user_id = ?").run(uid);
  S.importHistory(uid, { accounts: [acct('Another file note.', { balance_date: '2026-01-10' })], lines: [line] }, { replace: true, addNew: true });
  assert.equal(get().notes, 'Mine.');
});

test('copies kept before a sync go by age: frequent syncs never push out yesterday or last week', () => {
  const { keepCopies } = require(path.join(root, 'server', 'server.js'));
  const now = Date.UTC(2026, 11, 1, 12, 0);
  const at = (d, h, m = 0) => `finance.db.${new Date(Date.UTC(2026, 11, d, h, m)).toISOString().replace(/[^0-9]/g, '').slice(0, 14)}`;
  const today = Array.from({ length: 40 }, (_, i) => at(1, 0, i * 15 % 60).replace(/(\d{8})(\d\d)/, (x, a) => a + String(Math.floor(i / 4)).padStart(2, '0')));
  const older = [at(-1, 10), at(-1, 22), at(-10, 9), at(-30, 9), at(-100, 9)];   // Nov 29, Nov 20, Oct 31, Aug 22
  const names = [...older, ...today].sort();
  const kept = keepCopies(names, now);
  assert.ok(today.slice(-10).every((f) => kept.has(f)), 'the last ten are kept');
  assert.ok(kept.has(at(-1, 22)) && !kept.has(at(-1, 10)), 'the last copy of an earlier day is kept, not every copy');
  assert.ok(kept.has(at(-30, 9)), 'a copy from a month ago is kept as its week\'s last');
  assert.ok(!kept.has(at(-100, 9)), 'a copy older than three months goes');
  assert.ok(kept.size < 25);
});

test('a change made here to a line from the ledger goes back to the ledger: category, description and note, nothing else', async () => {
  const { runQuery, userFor, importHistory } = require(path.join(root, 'server', 'server.js'));
  const uid = userFor('edits@test.local', 'Edits');
  const dir = path.dirname(process.env.DB_PATH);
  fs.writeFileSync(path.join(dir, 'export.key'), 'k'.repeat(40)); fs.writeFileSync(path.join(dir, 'export.user'), 'edits@test.local');
  importHistory(uid, { accounts: [{ key: 'visa-7', institution: 'Scotiabank', name: 'Edits Visa 7777', kind: 'credit_card', currency: 'CAD', balance: 30, balance_date: '2026-11-27', closed: false, last4: '7777' }],
    lines: [{ id: '1', date: '2026-11-20', account: 'visa-7', description: 'TIM HORTONS #1', amount: -4.5, currency: 'CAD', category: 'Restaurants & delivery', transfer_id: null },
      { id: '2', date: '2026-11-21', account: 'visa-7', description: 'LOBLAWS', amount: -25.5, currency: 'CAD', category: 'Groceries', transfer_id: null }] });
  const get = async () => (await (await realFetch(`${base}/api/export`, { headers: { 'x-export-key': 'k'.repeat(40) } })).json()).lines;
  const before = await get();
  const line = before.find((l) => l.source === 'import' && l.type === 'expense');
  assert.ok(line, 'an imported purchase to change');
  assert.equal(line.user_set, null, 'nothing changed yet');
  const cats = runQuery(uid, { table: 'categories', action: 'select' }).data.filter((c) => !c.is_income);
  const t = runQuery(uid, { table: 'transactions', action: 'select', filters: [['id', 'eq', line.id]] }).data[0];
  const other = cats.find((c) => String(c.id) !== String(t.category_id));
  // the same description sent again is not a change; a new category and a note are
  runQuery(uid, { table: 'transactions', action: 'update', filters: [['id', 'eq', line.id]], values: { description: t.description, category_id: other.id, category_name: other.name, notes: 'shared with Monika' } });
  const after = (await get()).find((l) => l.id === line.id);
  assert.equal(after.user_set.category, other.name);
  assert.equal(after.user_set.notes, 'shared with Monika');
  assert.ok(!('description' in after.user_set), 'an unchanged description is not reported');
  assert.ok(after.user_set.at);
  // a later rename keeps the earlier changes
  runQuery(uid, { table: 'transactions', action: 'update', filters: [['id', 'eq', line.id]], values: { description: 'Lunch with Monika' } });
  const last = (await get()).find((l) => l.id === line.id);
  assert.deepEqual([last.user_set.category, last.user_set.description, last.user_set.notes], [other.name, 'Lunch with Monika', 'shared with Monika']);
});

test('estimates say so: a bill whose amount the ledger estimated is marked, a stated one is not, an estimate of nothing is not listed', async () => {
  const bill = (name, basis) => ({ id: name, name, amount: 85, frequency: 'monthly', next_date: '2026-12-10', status: 'active',
    ledger_dues: [{ date: '2026-12-10', status: 'coming', expected: 85, amount_basis: basis, amount_why: basis === 'estimated' ? 'it varies; learned from 14 payments' : 'the same amount each time' }] });
  const up = F.upcoming({ bills: [bill('Hydro', 'estimated'), bill('Internet', 'stated')], transactions: [] }, new Date(2026, 11, 2));
  const by = (n) => up.find((x) => x.name === n);
  assert.deepEqual([by('Hydro').estimated, by('Hydro').why], [true, 'it varies; learned from 14 payments']);
  assert.equal(!!by('Internet').estimated, false);
  const card = { id: 'c', name: 'Card', balance: 0, next_estimate: { due: '2026-12-20', amount: 0, why: 'what the card owes today ($0.00)' } };
  assert.equal(F.upcoming({ creditCards: [card] }, new Date(2026, 11, 2)).filter((x) => x.estimated).length, 0);
});

test('a plan whose dates the ledger estimated says so: the date is marked, the stated amount is not called an estimate', () => {
  const { plan } = require(path.join(root, 'server', 'history.js'));
  const p = plan({
    accounts: [{ key: 'paylater', institution: 'Affirm', name: 'Affirm loans', kind: 'bnpl', currency: 'CAD', balance: 0, balance_date: '2026-12-02' }],
    lines: [],
    schedules: [{ id: 'plan-new', name: 'Affirm: vacuum', kind: 'bnpl', payee: 'Affirm', amount: 94.16, next: '2027-01-01', every: 'monthly', until: '2027-06-01',
      dues: [{ date: '2027-01-01', status: 'coming', expected: 94.16, paid: 0, left: 0, amount_basis: 'stated', amount_why: 'the instalment set by the plan',
        date_basis: 'estimated', date_why: 'approved on Dec 1; the plan starts when the shop processes the order' }] }],
  }, 'u1');
  const b = p.bills.find((x) => x.name === 'Affirm: vacuum');
  assert.deepEqual([b.ledger_dues[0].date_basis, b.ledger_dues[0].date_why], ['estimated', 'approved on Dec 1; the plan starts when the shop processes the order']);
  const up = F.upcoming({ bills: [{ ...b, status: 'active' }], transactions: [] }, new Date(2026, 11, 2)).find((x) => x.name === 'Affirm: vacuum');
  assert.deepEqual([up.estimated, up.date_estimated, up.why], [true, true, 'approved on Dec 1; the plan starts when the shop processes the order']);
  // a stated date with a stated amount is not marked
  const s = { ...b, status: 'active', ledger_dues: [{ ...b.ledger_dues[0], date_basis: 'stated' }] };
  assert.equal(!!F.upcoming({ bills: [s], transactions: [] }, new Date(2026, 11, 2)).find((x) => x.name === 'Affirm: vacuum').estimated, false);
});

test('a refund the ledger ties to an earlier purchase counts in the month of that purchase', async () => {
  const { importHistory, userFor } = require(path.join(root, 'server', 'server.js'));
  const { differing } = require(path.join(root, 'server', 'ledger-sync.js'));
  const uid = userFor('refundday@test.local');
  const acc = [{ key: 'rd-visa', institution: 'Bank', name: 'Refund day Visa', kind: 'credit_card', currency: 'CAD', balance: 0, balance_date: '2026-11-27', closed: false }];
  const L = (id, date, amount, category, more = {}) => ({ id, uid: `u-${id}`, date, account: 'rd-visa', description: `SHOP ${id}`, amount, currency: 'CAD', category, transfer_id: null, ...more });
  const lines = [
    L('p1', '2026-10-28', -100, 'Shopping: General'),
    L('r1', '2026-11-05', 100, 'Shopping: General', { refund_of_uid: 'u-p1', refund_kind: 'full' }),
    L('p2', '2026-10-20', -60, 'Groceries'),
    // Another category than its purchase: it keeps its own day.
    L('r2', '2026-11-06', 20, 'Shopping: General', { refund_of_uid: 'u-p2', refund_kind: 'partial' }),
    // No link at all.
    L('r3', '2026-11-07', 5, 'Shopping: General'),
    // The purchase is not in the file.
    L('r4', '2026-11-08', 7, 'Shopping: General', { refund_of_uid: 'u-gone', refund_kind: 'full' }),
  ];
  const rules = { refunds: ['Shopping: General', 'Groceries'] };
  assert.equal(importHistory(uid, { rules, accounts: acc, lines }).lines, 6);
  const { token } = await api('/api/dev-login', { email: 'refundday@test.local' });
  const mine = async () => (await (await realFetch(`${base}/api/db`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ table: 'transactions', action: 'select' }) })).json()).data;
  let tx = await mine();
  const of = (id) => tx.find((t) => t.external_id === id);
  assert.equal(of('r1').type, 'refund');
  assert.equal(of('r1').date, '2026-11-05', 'its own day stays the day the money came back');
  assert.deepEqual([of('r1').counts_on, of('r1').refund_of, of('r1').refund_kind], ['2026-10-28', 'p1', 'full']);
  for (const id of ['r2', 'r3', 'r4', 'p1']) assert.equal(of(id).counts_on, undefined, id);
  assert.equal(S.countDay(of('r1')), '2026-10-28');
  assert.equal(S.countDay(of('r3')), '2026-11-07');
  const total = (o) => Math.round(Object.values(o).reduce((a, b) => a + b, 0) * 100) / 100;
  assert.equal(total(S.spentByCategory(tx, '2026-10-01', '2026-10-31')), 60, 'October: 100 + 60 less the 100 that came back');
  assert.equal(total(S.spentByCategory(tx, '2026-11-01', '2026-11-30')), -32, 'November keeps only the refunds that stay on their own day');
  // The year a refund counts in is the year of its purchase.
  const ny = [{ ...of('p1'), id: 'a', date: '2025-12-30' }, { ...of('r1'), id: 'b', date: '2026-01-04', counts_on: '2025-12-30' }];
  assert.equal(P.yearSummary(ny, 2025).spending.total, 0);
  assert.equal(P.yearSummary(ny, 2026).spending.total, 0);
  // The ledger withdraws the link: the next push sends the row again and the line goes back to its own day.
  const key = 'k'.repeat(40), dir = path.dirname(process.env.DB_PATH);
  fs.writeFileSync(path.join(dir, 'export.key'), key); fs.writeFileSync(path.join(dir, 'export.user'), 'refundday@test.local');
  const live = async () => (await realFetch(`${base}/api/export`, { headers: { 'x-export-key': key } })).json();
  const held = await live();
  assert.equal(held.lines.find((l) => l.external_id === 'r1').counts_on, '2026-10-28');
  const same = { rules, accounts: acc, lines: lines.map((l) => ({ ...l })) };
  assert.ok(!differing(same, held, rules).lines.some((l) => l.id === 'r1'), 'nothing to send while the link is the same');
  const cut = { rules, accounts: acc, lines: lines.map((l) => (l.id === 'r1' ? L('r1', '2026-11-05', 100, 'Shopping: General') : { ...l })) };
  assert.ok(differing(cut, held, rules).lines.some((l) => l.id === 'r1'), 'a withdrawn link is sent');
  const res = await (await realFetch(`${base}/api/ledger-changes`, { method: 'POST', headers: { 'x-export-key': key, 'content-type': 'application/json' }, body: JSON.stringify(cut) })).json();
  assert.deepEqual(res.check.differences, []);
  tx = await mine();
  assert.equal(of('r1').counts_on, undefined);
  assert.equal(total(S.spentByCategory(tx, '2026-10-01', '2026-10-31')), 160);
  // And adds it again.
  await realFetch(`${base}/api/ledger-changes`, { method: 'POST', headers: { 'x-export-key': key, 'content-type': 'application/json' }, body: JSON.stringify(same) });
  tx = await mine();
  assert.equal(of('r1').counts_on, '2026-10-28');
  fs.rmSync(path.join(dir, 'export.key')); fs.rmSync(path.join(dir, 'export.user'));
});
