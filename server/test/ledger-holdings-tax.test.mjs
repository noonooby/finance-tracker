// Holdings and tax years from the ledger file. Run: npm run test:scenarios
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-hold-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.NODE_ENV = 'development';
process.env.DEV_USER = 'hold@test.local';
const require = createRequire(import.meta.url);
const { server, importHistory, userFor, db, insertRow } = require(path.join(here, '..', 'server.js'));
test.after(() => { try { server.close(); } catch (e) { /* never listened */ } fs.rmSync(tmp, { recursive: true, force: true }); });

const inv = { key: 'tfsa1', institution: 'Broker', name: 'TFSA', kind: 'investment', currency: 'CAD', balance: 100, balance_date: '2026-12-01' };
const chq = { key: 'chq', institution: 'Bank', name: 'Chequing', kind: 'chequing', currency: 'CAD', balance: 10, balance_date: '2026-12-02' };
const holdings = [
  { account: 'tfsa1', symbol: 'XEQT', name: 'iShares Equity', units: 10, currency: 'CAD', price: 30, price_time: '2026-12-01', stale: false, value_cad: 300, cost_cad: 250 },
  { account: 'tfsa1', symbol: 'AAPL', name: 'Apple', units: 2, currency: 'USD', price: 200, price_time: '2026-12-01', stale: true, value_cad: 560, cost_cad: 400 },
];
const rowsOf = (uid, t) => db.prepare('SELECT data FROM rows WHERE tbl = ? AND user_id = ?').all(t, uid).map((x) => JSON.parse(x.data));
const invOf = (uid) => rowsOf(uid, 'investments').find((r) => r.external_key === 'tfsa1');
const base = { accounts: [chq, inv], lines: [] };

test('holdings: the ledger list fills the account and its value follows', () => {
  const uid = userFor('h1@test.local');
  importHistory(uid, { ...base, holdings, holdings_as_of: '2026-12-01' });
  const a = invOf(uid);
  assert.equal(a.holdings.length, 2);
  assert.equal(a.holdings[0].symbol, 'XEQT'); assert.equal(a.holdings[0].units, 10); assert.equal(a.holdings[0].value, 300);
  assert.equal(a.holdings_source, 'ledger'); assert.equal(a.holdings_as_of, '2026-12-01');
  assert.equal(a.balance, 860);
});

test('holdings: a list entered here that is as new or newer stays; an older one gives way', () => {
  const uid = userFor('h2@test.local');
  importHistory(uid, base);
  const a = invOf(uid);
  const mineNew = { ...a, holdings: [{ symbol: 'VTI', units: 1, value: 50 }], holdings_source: 'hand', holdings_as_of: '2026-12-01', balance: 50 };
  db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(mineNew), 'investments', String(a.id), uid);
  importHistory(uid, { ...base, holdings, holdings_as_of: '2026-12-01' });
  assert.equal(invOf(uid).holdings[0].symbol, 'VTI');
  assert.equal(invOf(uid).balance, 50);
  db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify({ ...mineNew, holdings_as_of: '2026-11-01' }), 'investments', String(a.id), uid);
  importHistory(uid, { ...base, holdings, holdings_as_of: '2026-12-01' });
  assert.equal(invOf(uid).holdings[0].symbol, 'XEQT');
  assert.equal(invOf(uid).balance, 860);
});

test('holdings: the ledger push passes holdings and tax years through', () => {
  const { differing } = require(path.join(here, '..', 'ledger-sync.js'));
  const f = differing({ accounts: [chq], lines: [{ id: 'l1', date: '2026-12-01', account: 'chq', description: 'X', amount: -1 }], holdings, holdings_as_of: '2026-12-01', tax_years: [{ year: 2024 }] }, { accounts: [], lines: [] });
  assert.equal(f.holdings.length, 2); assert.equal(f.holdings_as_of, '2026-12-01'); assert.equal(f.tax_years.length, 1);
});

const ty = { year: 2024, status: 'assessed', employer: 'Acme', employment: 90000, total_income: 91000, taxable: 85000, tax_payable: 15000, tax_deducted: 16000, refund: 1000,
  rrsp_ded: 6000, fhsa_ded: 8000, rpp: 2000, rent_paid: 18000, notes: 'n', investments: { gains: 5, losses: 1, denied: 0, dividends: 2, withheld: 0, net: 4, taxable: 2, loss_left: 0 } };
const yearsOf = (uid) => rowsOf(uid, 'tax_years');

test('tax years: a year from the ledger fills the store with the app field names', () => {
  const uid = userFor('t1@test.local');
  importHistory(uid, { ...base, tax_years: [ty] });
  const y = yearsOf(uid).find((r) => r.year === 2024);
  assert.equal(y.source, 'ledger'); assert.equal(y.total_income, 91000); assert.equal(y.taxable_income, 85000);
  assert.equal(y.employment_income, 90000); assert.equal(y.rrsp_deducted, 6000); assert.equal(y.refund, 1000);
  assert.equal(y.tax_payable, 15000); assert.equal(y.employer, 'Acme'); assert.equal(y.investments.net, 4);
  importHistory(uid, { ...base, tax_years: [ty] });
  assert.equal(yearsOf(uid).filter((r) => r.year === 2024).length, 1);
});

test('tax years: a field the owner set stays; empty ones are filled; later ledger changes follow only its own fields', () => {
  const uid = userFor('t2@test.local');
  importHistory(uid, base);
  insertRow(uid, 'tax_years', { year: 2024, total_income: 99999, refund: null, created_at: '2026-01-01' });
  importHistory(uid, { ...base, tax_years: [ty] });
  let y = yearsOf(uid).find((r) => r.year === 2024);
  assert.equal(y.total_income, 99999); assert.equal(y.taxable_income, 85000); assert.equal(y.refund, 1000);
  importHistory(uid, { ...base, tax_years: [{ ...ty, total_income: 1, taxable: 86000 }] });
  y = yearsOf(uid).find((r) => r.year === 2024);
  assert.equal(y.total_income, 99999); assert.equal(y.taxable_income, 86000);
});
