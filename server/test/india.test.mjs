// India accounts and other currencies: kept apart from Canadian totals, shown as their own estimated lines.
// Run: npm run test:scenarios
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-india-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.NODE_ENV = 'development';
process.env.DEV_USER = 'india@test.local';
const require = createRequire(import.meta.url);
const { server, importHistory, userFor, db } = require(path.join(root, 'server', 'server.js'));
test.after(() => { try { server.close(); } catch (e) { /* never listened */ } fs.rmSync(tmp, { recursive: true, force: true }); });

const lib = path.join(tmp, 'lib'); fs.mkdirSync(lib);
for (const f of ['server.js', 'money.js', 'helpers.js', 'finance.js', 'spending.js', 'categoryRules.js', 'plans.js', 'room.js', 'issues.js', 'merchants.js', 'lines.js', 'cards.js', 'accounts.js', 'ledger.js']) {
  const src = fs.readFileSync(path.join(root, 'src', 'utils', f), 'utf8').replace(/from '\.\/(\w+)'/g, "from './$1.mjs'");
  fs.writeFileSync(path.join(lib, f.replace('.js', '.mjs')), src);
}
const F = await import(pathToFileURL(path.join(lib, 'finance.mjs')));
const S = await import(pathToFileURL(path.join(lib, 'spending.mjs')));
const PL = await import(pathToFileURL(path.join(lib, 'plans.mjs')));

const file = {
  accounts: [
    { key: 'chq-1', institution: 'Scotiabank', name: 'Chequing 1111', kind: 'chequing', currency: 'CAD', balance: 1000, balance_date: '2026-12-02' },
    { key: 'idfc-india-1926', institution: 'IDFC FIRST', name: 'IDFC savings 1926 (India)', kind: 'savings', currency: 'CAD', balance: 500, balance_date: '2026-12-02',
      balance_source: 'Estimated: INR 25000 at 0.02 on Dec 2' },
    { key: 'idfc-card', institution: 'IDFC FIRST', name: 'IDFC card', kind: 'credit_card', currency: 'CAD', balance: 7, balance_date: '2026-12-02' },
    { key: 'usd-1', institution: 'Bank', name: 'US dollar account', kind: 'savings', currency: 'USD', balance: 300, balance_date: '2026-12-02' },
  ],
  lines: [
    { id: 'i1', date: '2026-12-01', account: 'idfc-india-1926', description: 'SALARY IN INDIA', amount: 900, currency: 'CAD', category: 'Income: Payroll' },
    { id: 'i2', date: '2026-12-01', account: 'idfc-india-1926', description: 'SHOP', amount: -40, currency: 'CAD', category: 'Groceries' },
    { id: 'c1', date: '2026-12-01', account: 'chq-1', description: 'GROCER', amount: -25, currency: 'CAD', category: 'Groceries' },
    { id: 'u1', date: '2026-12-01', account: 'usd-1', description: 'US INTEREST', amount: 3, currency: 'USD', category: 'Income: Interest' },
  ],
};

test('india: the ledger marker region "india" and balance_basis "estimated" are taken as they are sent', () => {
  const uid = userFor('india-marker@test.local');
  importHistory(uid, { accounts: [
    { key: 'acct-x', institution: 'Some bank', name: 'Savings x', kind: 'savings', currency: 'CAD', balance: 118.06, balance_date: '2026-12-02',
      region: 'india', balance_basis: 'estimated', original_currency: 'INR', original_balance: 7000, balance_note: 'INR 7,000 at the Dec 2 close' },
    { key: 'card-y', institution: 'Some bank', name: 'Card y', kind: 'credit_card', currency: 'CAD', balance: 5.34, balance_date: '2026-12-02', region: 'india', balance_basis: 'estimated' },
  ], lines: [] });
  const rows = (tbl) => db.prepare('SELECT data FROM rows WHERE tbl = ? AND user_id = ?').all(tbl, uid).map((r) => JSON.parse(r.data));
  const sav = rows('bank_accounts').find((a) => a.external_key === 'acct-x');
  assert.equal(sav.region, 'IN');
  assert.equal(sav.balance_estimated, true);
  assert.equal(sav.balance_note, 'INR 7,000 at the Dec 2 close');
  assert.equal(rows('credit_cards').find((a) => a.external_key === 'card-y').region, 'IN');
});

test('india: an estimated balance corrected for the same day (new rate) replaces the earlier figure', () => {
  const uid = userFor('india-rerate@test.local');
  const acct = (balance, rate_date) => ({ key: 'acct-r', institution: 'Some bank', name: 'Savings r', kind: 'savings', currency: 'CAD', balance, balance_date: '2026-12-02',
    region: 'india', balance_basis: 'estimated', original_currency: 'INR', original_balance: 7000, rate_date });
  const line = { id: 'r1', date: '2026-12-01', account: 'acct-r', description: 'SHOP', amount: -1, currency: 'CAD', category: 'Groceries' };
  importHistory(uid, { accounts: [acct(111.83, '2026-12-02')], lines: [line] });
  importHistory(uid, { accounts: [acct(113.07, '2026-12-02')], lines: [line] });
  const rows = (tbl) => db.prepare('SELECT data FROM rows WHERE tbl = ? AND user_id = ?').all(tbl, uid).map((r) => JSON.parse(r.data));
  assert.equal(Number(rows('bank_accounts').find((a) => a.external_key === 'acct-r').balance), 113.07);
});

test('india: accounts are marked on import, with the estimate and its note', () => {
  const uid = userFor('india@test.local');
  importHistory(uid, file);
  const rows = (tbl) => db.prepare('SELECT data FROM rows WHERE tbl = ? AND user_id = ?').all(tbl, uid).map((r) => JSON.parse(r.data));
  const banks = rows('bank_accounts'), cards = rows('credit_cards');
  const sav = banks.find((a) => a.external_key === 'idfc-india-1926');
  assert.equal(sav.region, 'IN');
  assert.equal(sav.balance_estimated, true);
  assert.match(sav.balance_note, /^Estimated: INR 25000/);
  assert.equal(cards.find((a) => a.external_key === 'idfc-card').region, 'IN');
  assert.equal(banks.find((a) => a.external_key === 'chq-1').region, undefined);
  const tr = rows('transactions');
  assert.equal(tr.find((t) => t.external_id === 'i2').region, 'IN');
  assert.equal(tr.find((t) => t.external_id === 'c1').region, undefined);
  // Run again: still marked, nothing doubled.
  importHistory(uid, file);
  assert.equal(rows('bank_accounts').length, 3);
  const book = { bankAccounts: banks, creditCards: cards, loans: [], investments: [], assets: [], transactions: tr };
  const p = F.position(book, new Date(2026, 11, 3));
  // Spendable is the Canadian account only; the India balance is its own estimated line in net worth.
  assert.equal(p.liquid, 1000);
  assert.equal(p.india.length, 2);
  assert.equal(p.india.find((x) => x.kind === 'india_bank').estimated, true);
  assert.match(p.india.find((x) => x.kind === 'india_bank').note, /Estimated/);
  assert.equal(p.netWorth, 1000 + 500 - 7);
  assert.equal(p.foreign.length, 1);
  // Month end starts from spendable and ignores the India card.
  const m = F.monthEndFor({ ...book, incomeSchedules: [], bills: [] }, p.liquid, new Date(2026, 11, 3));
  assert.equal(m.atEnd, 1000);
  // Spending and income leave India and USD lines out.
  assert.equal(tr.filter((t) => S.spendingSign(t)).length, 1);
  const y = PL.yearSummary(tr, 2026);
  assert.equal(y.income.total, 0);
  assert.equal(y.spending.total, 25);
});

test('other currency: a foreign balance is never added to Canadian totals', () => {
  const p = F.position({ bankAccounts: [{ id: 'a', name: 'CAD', balance: 100, balance_as_of: '2026-12-01' }, { id: 'b', name: 'USD', balance: 900, currency: 'USD', balance_as_of: '2026-12-01' }] }, new Date(2026, 11, 3));
  assert.equal(p.liquid, 100);
  assert.equal(p.totalHave, 100);
  assert.equal(p.foreign[0].currency, 'USD');
  assert.equal(S.inDollars({ currency: 'USD' }), false);
  assert.equal(S.inDollars({}), true);
});
