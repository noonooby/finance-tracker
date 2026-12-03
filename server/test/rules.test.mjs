// Server money rules found by the 2026-12-03 check: amounts, dates, snapshots, bills, undo of cash, request shape,
// and a ledger push that is all or nothing. Runs against a throwaway database. Run: npm run test:scenarios
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-rules-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.NODE_ENV = 'development';
process.env.DEV_USER = 'rules@test.local';
process.env.FX_STUB = '1.4';
process.env.PUSH_STUB = '1';
delete process.env.GEMINI_API_KEY;
delete process.env.ALLOWED_EMAILS;
const require = createRequire(import.meta.url);
const srv = require(path.join(root, 'server', 'server.js'));
const { server, importHistory, userFor } = srv;
test.after(() => { try { server.close(); } catch (e) { /* never listened */ } fs.rmSync(tmp, { recursive: true, force: true }); });
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
const post = async (p, body, token = TOKEN) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
let TOKEN = (await (await fetch(base + '/api/dev-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()).token;
const q = (table, action, more = {}) => post('/api/db', { table, action, ...more });
const ins = async (table, values) => { const r = await q(table, 'insert', { values }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.data[0]; };
const one = async (table, id) => (await q(table, 'select', { filters: [['id', 'eq', id]] })).body.data[0];
const toronto = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
const plus = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const TODAY = toronto();

test('snapshot: an empty or missing value is refused, not read as zero', async () => {
  const a = await ins('bank_accounts', { name: 'Snap empty', balance: 250 });
  for (const value of ['', null, undefined, 'abc', NaN]) {
    const r = await post('/api/snapshot', { table: 'bank_accounts', id: a.id, value, apply: true });
    assert.equal(r.status, 400, `value ${String(value)}`);
    assert.match(r.body.error, /number/i);
  }
  assert.equal((await one('bank_accounts', a.id)).balance, 250);
  assert.equal((await post('/api/snapshot', { table: 'bank_accounts', id: a.id, value: 0, apply: true })).status, 200, 'a real zero is allowed');
});

test('snapshot: a day in the future or a day that does not exist is refused; tomorrow is allowed', async () => {
  const a = await ins('bank_accounts', { name: 'Snap days', balance: 100 });
  const far = await post('/api/snapshot', { table: 'bank_accounts', id: a.id, value: 90, date: plus(TODAY, 5), apply: true });
  assert.equal(far.status, 400);
  assert.match(far.body.error, /future/i);
  for (const date of ['2026-02-30', '2026-11-31', 'garbage']) {
    const r = await post('/api/snapshot', { table: 'bank_accounts', id: a.id, value: 90, date, apply: true });
    assert.equal(r.status, 400, date);
    assert.match(r.body.error, /does not exist|real day/i);
  }
  assert.equal((await one('bank_accounts', a.id)).balance, 100);
  assert.equal((await post('/api/snapshot', { table: 'bank_accounts', id: a.id, value: 95, date: plus(TODAY, 1), apply: true })).status, 200);
  // a balance stated by hand on a day that does not exist is refused the same way
  const bad = await q('bank_accounts', 'update', { filters: [['id', 'eq', a.id]], values: { balance: 5, balance_as_of: '2026-02-30' } });
  assert.equal(bad.status, 400);
});

test('a stored snapshot dated in the future does not cover today\'s lines', async () => {
  const a = await ins('bank_accounts', { name: 'Snap stored future', balance: 100 });
  await q('bank_accounts', 'update', { filters: [['id', 'eq', a.id]], values: { snapshot_date: plus(TODAY, 30) } });
  const r = await post('/api/money', { legs: [{ table: 'bank_accounts', id: a.id, delta: -10 }], rows: [{ table: 'transactions', values: { type: 'expense', amount: 10, date: TODAY, description: 'Lunch' } }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await one('bank_accounts', a.id)).balance, 90);
});

test('credit score: a phone one day ahead of Toronto can still save its own today; a far date is refused', async () => {
  assert.equal((await q('credit_scores', 'insert', { values: { bureau: 'Equifax', score: 700, date: plus(TODAY, 1) } })).status, 200);
  const r = await q('credit_scores', 'insert', { values: { bureau: 'Equifax', score: 700, date: plus(TODAY, 3) } });
  assert.equal(r.status, 400);
});

test('bills: a bill kept from a picture under scan: and a typed bill for the same merchant are one merchant', async () => {
  await ins('bills', { name: 'Netflix', key: 'scan:netflix', amount: 20, frequency: 'monthly', next_date: plus(TODAY, 5), status: 'active' });
  const typed = await q('bills', 'insert', { values: { name: 'Netflix', key: 'netflix', amount: 20, frequency: 'monthly', next_date: plus(TODAY, 5), status: 'active' } });
  assert.equal(typed.status, 409);
  assert.match(typed.body.error, /already tracked/);
  const byName = await q('bills', 'insert', { values: { name: 'NETFLIX', key: 'scan:other', amount: 20, frequency: 'monthly', next_date: plus(TODAY, 5), status: 'active' } });
  assert.equal(byName.status, 409);
});

test('transactions through the data API: the amount must be above zero and is kept in cents', async () => {
  const base_ = { type: 'expense', date: TODAY, description: 'Odd amounts' };
  for (const amount of [-50, 0, 'abc', '', null]) {
    const r = await q('transactions', 'insert', { values: { ...base_, amount } });
    assert.equal(r.status, 400, `insert ${String(amount)}`);
  }
  const ok = await ins('transactions', { ...base_, amount: 10.005 });
  assert.equal(ok.amount, 10.01);
  const imported = await ins('transactions', { ...base_, amount: 5, source: 'import', external_id: 'x1' });
  for (const amount of [-50, 0, 'abc']) {
    const r = await q('transactions', 'update', { filters: [['id', 'eq', imported.id]], values: { amount } });
    assert.equal(r.status, 400, `update ${amount}`);
  }
  assert.equal((await one('transactions', imported.id)).amount, 5);
  assert.equal((await q('transactions', 'update', { filters: [['id', 'eq', imported.id]], values: { amount: 7.499 } })).body.data[0].amount, 7.5);
  // a line that moved money keeps the 409 rule
  const a = await ins('bank_accounts', { name: 'Moved money', balance: 100 });
  const m = await post('/api/money', { legs: [{ table: 'bank_accounts', id: a.id, delta: -10 }], rows: [{ table: 'transactions', values: { type: 'expense', amount: 10, description: 'Moved' } }] });
  const moved = await q('transactions', 'update', { filters: [['id', 'eq', m.body.rows[0].id]], values: { amount: 12 } });
  assert.equal(moved.status, 409);
});

test('the server alone writes history_only: the data API and a restore cannot make it up', async () => {
  const a = await ins('bank_accounts', { name: 'History only', balance: 100 });
  const t = await ins('transactions', { type: 'expense', amount: 10, date: TODAY, description: 'Fake history', history_only: [{ table: 'bank_accounts', id: a.id, amount: 500 }] });
  assert.equal(t.history_only, undefined);
  const up = await q('transactions', 'update', { filters: [['id', 'eq', t.id]], values: { history_only: [{ table: 'bank_accounts', id: a.id, amount: 500 }] } });
  assert.equal(up.body.data[0].history_only, undefined);
  const rs = await post('/api/restore', { table: 'transactions', rows: [{ id: 'restored-h', type: 'expense', amount: 1, date: TODAY, history_only: [{ table: 'bank_accounts', id: a.id, amount: 'x' }, { table: 'bank_accounts', id: a.id, amount: 3 }] }] });
  assert.equal(rs.status, 200);
  const back = await one('transactions', 'restored-h');
  assert.deepEqual(back.history_only, [{ table: 'bank_accounts', id: a.id, amount: 3 }]);
});

test('a money step needs its line when it moves money, and the line starts active', async () => {
  const a = await ins('bank_accounts', { name: 'No line', balance: 100 });
  const none = await post('/api/money', { legs: [{ table: 'bank_accounts', id: a.id, delta: -50 }], rows: [] });
  assert.equal(none.status, 400);
  assert.equal((await one('bank_accounts', a.id)).balance, 100);
  const sneaky = await post('/api/money', { legs: [{ table: 'bank_accounts', id: a.id, delta: -5 }], rows: [{ table: 'transactions', values: { type: 'expense', amount: 5, description: 'Sneaky', status: 'undone', undone_at: '2026-01-01' } }] });
  assert.equal(sneaky.status, 200);
  assert.equal(sneaky.body.rows[0].status, 'active');
  assert.equal(sneaky.body.rows[0].undone_at, null);
});

test('a line dated with a time is saved as its day', async () => {
  const a = await ins('bank_accounts', { name: 'Timed', balance: 100 });
  const r = await post('/api/money', { legs: [{ table: 'bank_accounts', id: a.id, delta: -1 }], rows: [{ table: 'transactions', values: { type: 'expense', amount: 1, description: 'Timed', date: '2026-11-05T10:30:00' } }] });
  assert.equal(r.body.rows[0].date, '2026-11-05');
  const t = await ins('transactions', { type: 'expense', amount: 2, description: 'Timed 2', date: '2026-11-06T23:59:00Z' });
  assert.equal(t.date, '2026-11-06');
  const up = await q('transactions', 'update', { filters: [['id', 'eq', t.id]], values: { date: '2026-11-07T01:00:00' } });
  assert.equal(up.body.data[0].date, '2026-11-07');
});

test('cents: halves round away from zero, and a transfer never creates or loses a cent', async () => {
  const a = await ins('bank_accounts', { name: 'Round A', balance: 100 });
  const b = await ins('bank_accounts', { name: 'Round B', balance: 100 });
  const r = await post('/api/money', { legs: [{ table: 'bank_accounts', id: a.id, delta: -0.125 }, { table: 'bank_accounts', id: b.id, delta: 0.125 }],
    rows: [{ table: 'transactions', values: { type: 'transfer', amount: 0.125, description: 'Half cent' } }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const A = (await one('bank_accounts', a.id)).balance, B = (await one('bank_accounts', b.id)).balance;
  assert.equal(Math.round((A + B) * 100), 20000);
  assert.equal(r.body.rows[0].amount, 0.13);
  const c = await ins('bank_accounts', { name: 'Round C', balance: 0 });
  await post('/api/money', { legs: [{ table: 'bank_accounts', id: c.id, delta: 1.005 }], rows: [{ table: 'transactions', values: { type: 'income', amount: 1.005, description: 'Float' } }] });
  assert.equal((await one('bank_accounts', c.id)).balance, 1.01);
});

test('cash: undoing or editing a line is not held to zero; a new purchase still is', async () => {
  const c = await ins('bank_accounts', { name: 'Cash rules', account_type: 'cash', balance: 0 });
  const inc = await post('/api/money', { legs: [{ table: 'bank_accounts', id: c.id, delta: 50 }], rows: [{ table: 'transactions', values: { type: 'income', amount: 50, description: 'Gift' } }] });
  const spend = await post('/api/money', { legs: [{ table: 'bank_accounts', id: c.id, delta: -40 }], rows: [{ table: 'transactions', values: { type: 'expense', amount: 40, description: 'Spent' } }] });
  assert.equal(spend.status, 200);
  const more = await post('/api/money', { legs: [{ table: 'bank_accounts', id: c.id, delta: -20 }], rows: [{ table: 'transactions', values: { type: 'expense', amount: 20, description: 'Too much' } }] });
  assert.equal(more.status, 409);
  // editing the gift down to 45 nets out to 5 below the spending, still above zero
  const edit = await post('/api/money', { replace: [inc.body.rows[0].id], legs: [{ table: 'bank_accounts', id: c.id, delta: 45 }], rows: [{ table: 'transactions', values: { type: 'income', amount: 45, description: 'Gift' } }] });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  assert.equal((await one('bank_accounts', c.id)).balance, 5);
  // undoing the gift altogether takes cash below zero: an undo is not held to limits
  const un = await post(`/api/transactions/${edit.body.rows[0].id}/reverse`, {});
  assert.equal(un.status, 200, JSON.stringify(un.body));
  assert.equal((await one('bank_accounts', c.id)).balance, -40);
});

test('wrong-shape requests are 400 with a reason, never a server error', async () => {
  const bad = [
    ['/api/db', { table: 'transactions', action: 'select', filters: 'x' }],
    ['/api/db', { table: 'transactions', action: 'select', filters: [['amount', 'eq', { a: 1 }]] }],
    ['/api/db', { table: 'transactions', action: 'select', filters: [['amount', 'in', [{ a: 1 }]]] }],
    ['/api/db', { table: 'transactions', action: 'select', or: 5 }],
    ['/api/db', { table: 'transactions', action: 'select', order: 'date' }],
    ['/api/db', { table: 'transactions', action: 'select', filters: [5] }],
    ['/api/money', { legs: 'x', rows: [] }],
    ['/api/money', { legs: [], rows: 5 }],
    ['/api/money', { legs: [], rows: [], updates: 'x' }],
    ['/api/money', { legs: [], rows: [null] }],
  ];
  for (const [p, b] of bad) { const r = await post(p, b); assert.equal(r.status, 400, JSON.stringify(b)); assert.ok(r.body.error); }
});

test('history: a ledger day that does not exist (February 30th) is left out', () => {
  const uid = userFor('days@test.local');
  const acc = [{ key: 'd-chq', institution: 'Bank', name: 'Days chequing', kind: 'chequing', currency: 'CAD', balance: 0, balance_date: '2026-02-30' }];
  const out = importHistory(uid, { accounts: [{ ...acc[0], balance_date: '2026-11-30' }], lines: [
    { id: 'd1', date: '2026-11-31', account: 'd-chq', description: 'GHOST', amount: -5, currency: 'CAD', category: 'Groceries' },
    { id: 'd2', date: '2026-11-30', account: 'd-chq', description: 'REAL', amount: -5, currency: 'CAD', category: 'Groceries' }] });
  assert.equal(out.lines, 1);
  assert.ok(out.problems.some((p) => /d1/.test(p)));
  const out2 = importHistory(uid, { accounts: acc, lines: [] });
  assert.equal(out2.accounts, 0);
  assert.ok(out2.problems.some((p) => /d-chq/.test(p)));
});

// ---------- the ledger push ----------
const dir = path.dirname(process.env.DB_PATH);
fs.writeFileSync(path.join(dir, 'export.key'), 'k'.repeat(40)); fs.writeFileSync(path.join(dir, 'export.user'), 'ledgerpush@test.local');
const push = async (body) => { const r = await fetch(`${base}/api/ledger-changes`, { method: 'POST', headers: { 'x-export-key': 'k'.repeat(40), 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const exported = async () => (await (await fetch(`${base}/api/export`, { headers: { 'x-export-key': 'k'.repeat(40) } })).json()).lines;
const pacct = { key: 'lp-chq', institution: 'Bank', name: 'Push chequing', kind: 'chequing', currency: 'CAD', balance: 500, balance_date: '2026-12-01' };
const pline = (id, amount) => ({ id, date: '2026-11-20', account: 'lp-chq', description: `SHOP ${id}`, amount, currency: 'CAD', category: 'Groceries' });

test('ledger push: a bill for a merchant already tracked does not stop the push', async () => {
  const uid = userFor('ledgerpush@test.local');
  const tok = (await (await fetch(base + '/api/dev-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'ledgerpush@test.local' }) })).json()).token;
  const mine = await post('/api/db', { table: 'bills', action: 'insert', values: { name: 'Hydro One', key: 'hydroone', amount: 90, frequency: 'monthly', next_date: '2026-12-20', status: 'active' } }, tok);
  assert.equal(mine.status, 200);
  const lines = [1, 2, 3].map((i) => ({ ...pline(`hb${i}`, -90), date: `2026-1${i - 1}-15`, description: 'HYDRO ONE' }));
  const file = { accounts: [pacct], lines, schedules: [{ id: 'sch-hydro', name: 'Hydro One', payee: 'Hydro One', amount: 90, every: 'monthly', next: '2026-12-15', remind: true }] };
  const r = await push(file);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const bills = (await post('/api/db', { table: 'bills', action: 'select' }, tok)).body.data;
  assert.equal(bills.filter((b) => b.status === 'active' && String(b.key).replace(/^import:/, '') !== 'x').length, 2);
  assert.equal(bills.filter((b) => b.key === 'hydroone').length, 1);
  assert.ok(bills.some((b) => /^import:/.test(b.key)));
  assert.ok(uid);
});

test('ledger push: a refused push keeps the lines it was going to withdraw', async () => {
  const file = { accounts: [pacct], lines: [pline('w1', -10), pline('w2', -20)] };
  assert.equal((await push(file)).status, 200);
  assert.equal((await exported()).filter((l) => ['w1', 'w2'].includes(l.external_id)).length, 2);
  // the file now drops w2 (withdrawn) but carries a bill with no name, which cannot be saved
  const broken = { accounts: [pacct], lines: [pline('w1', -10)], withdrawn: ['w2'], schedules: [{ id: 'sch-bad', name: '', payee: '', amount: 15, every: 'monthly', next: '2026-12-15' }] };
  const r = await push(broken);
  assert.ok(r.status >= 400, JSON.stringify(r.body));
  assert.equal((await exported()).filter((l) => l.external_id === 'w2').length, 1, 'w2 is still there');
  const ok = await push({ accounts: [pacct], lines: [pline('w1', -10)], withdrawn: ['w2'] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.withdrawn, 1);
  assert.equal((await exported()).filter((l) => l.external_id === 'w2').length, 0);
});

test('ledger push: a file that renumbers many rows already here is refused and changes nothing', async () => {
  const base_ = Array.from({ length: 40 }, (_, i) => pline(`rn${i}`, -(i + 1)));
  assert.equal((await push({ accounts: [pacct], lines: base_ })).status, 200);
  // the same purchases under new ids (the ledger read its files in another order)
  const renumbered = base_.map((l, i) => ({ ...l, id: `rnX${i}` }));
  const r = await push({ accounts: [pacct], lines: renumbered });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  const ex = (await exported()).filter((l) => /^rn/.test(String(l.external_id)));
  assert.equal(ex.filter((l) => /^rnX/.test(l.external_id)).length, 0, 'no renumbered copy came in');
  assert.equal(ex.filter((l) => /^rn\d/.test(l.external_id)).length, 40, 'the lines here stay');
  // a few rows gone (the ledger merged or dropped them) is a normal push
  assert.equal((await push({ accounts: [pacct], lines: base_.slice(0, 37) })).status, 200);
});
