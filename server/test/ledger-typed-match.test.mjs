// A line typed here and the ledger's row for the same purchase become one line (spec docs/specs/2026-12-03-typed-entry-reconciles-with-bank.md).
// The ledger sends app_line on the row it matched to a typed line; that typed line is undone (its money goes back) and the ledger's line
// stays, carrying the typed note. Runs against a throwaway database. Run: npm run test:scenarios
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-typed-match-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.NODE_ENV = 'development';
process.env.DEV_USER = 'typed@test.local';
process.env.FX_STUB = '1.4';
process.env.PUSH_STUB = '1';
delete process.env.GEMINI_API_KEY;
delete process.env.ALLOWED_EMAILS;
const require = createRequire(import.meta.url);
const { server } = require(path.join(root, 'server', 'server.js'));
test.after(() => { try { server.close(); } catch (e) { /* never listened */ } fs.rmSync(tmp, { recursive: true, force: true }); });
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
fs.writeFileSync(path.join(tmp, 'export.key'), 'k'.repeat(40)); fs.writeFileSync(path.join(tmp, 'export.user'), 'typed@test.local');
const TOKEN = (await (await fetch(base + '/api/dev-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json()).token;
const post = async (p, body) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const push = async (body) => { const r = await fetch(`${base}/api/ledger-changes`, { method: 'POST', headers: { 'x-export-key': 'k'.repeat(40), 'content-type': 'application/json' }, body: JSON.stringify({ later_lines: 'history', ...body }) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const all = async (table) => (await post('/api/db', { table, action: 'select' })).body.data;
const card = (key) => ({ key, institution: 'Rogers', name: `Card ${key}`, kind: 'credit_card', currency: 'CAD', balance: -100, balance_date: '2026-11-15' });
const row = (id, acct, extra = {}) => ({ id, date: '2026-11-20', account: acct, description: 'TIM HORTONS #1769', amount: -2.8, currency: 'CAD', category: 'Restaurants & delivery', ...extra });
const accountOf = async (key) => (await all('credit_cards')).find((c) => c.external_key === key || c.key === key);
const type = async (acctId, amount, notes) => {
  const r = await post('/api/money', { legs: [{ table: 'credit_cards', id: acctId, delta: amount }], rows: [{ table: 'transactions', values: { type: 'expense', amount, date: '2026-11-20', description: 'coffee', notes, credit_card_id: acctId } }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return (r.body.rows || []).find((x) => x && x.type === 'expense');
};
const lines = async (key) => (await all('transactions')).filter((t) => t.status === 'active' && (t.credit_card_id === (key && key.id) || (t._legs || []).some((l) => l.id === key.id) || (t.history_only || []).some((l) => l.id === key.id)));

test('typed first, then the bank row with app_line: one line, the ledger\'s, with the typed note; the card balance is back', async () => {
  { const r0 = await push({ accounts: [card('tm1')], lines: [row('S1', 'tm1', { amount: -40, date: '2026-11-01' })] }); assert.equal(r0.status, 200, JSON.stringify(r0.body)); }
  const c = await accountOf('tm1'); const before = c.balance;
  const t = await type(c.id, 2.52, 'with Sam');
  assert.notEqual((await accountOf('tm1')).balance, before, 'the typed line moved the balance');
  const r = await push({ accounts: [card('tm1')], lines: [row('S1', 'tm1', { amount: -40, date: '2026-11-01' }), row('L1', 'tm1', { app_line: String(t.id) })] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reconciled, 1);
  const act = (await all('transactions')).filter((x) => x.status === 'active' && (x.external_id === 'L1' || String(x.id) === String(t.id)));
  assert.equal(act.length, 1, JSON.stringify(act));
  assert.equal(act[0].external_id, 'L1');
  assert.equal(Number(act[0].amount), 2.8);
  assert.match(act[0].notes || '', /with Sam/);
  const gone = (await all('transactions')).find((x) => String(x.id) === String(t.id));
  assert.equal(gone.status, 'deleted'); assert.ok(gone.merged_into);
  assert.equal((await accountOf('tm1')).balance, before, 'the typed line\'s money went back');
});

test('bank first, then typed, then the push with app_line: one line', async () => {
  { const r0 = await push({ accounts: [card('tm2')], lines: [row('L2', 'tm2')] }); assert.equal(r0.status, 200, JSON.stringify(r0.body)); }
  const c = await accountOf('tm2');
  const t = await type(c.id, 2.52);
  const r = await push({ accounts: [card('tm2')], lines: [row('L2', 'tm2', { app_line: String(t.id) })] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const act = (await all('transactions')).filter((x) => x.status === 'active' && (x.external_id === 'L2' || String(x.id) === String(t.id)));
  assert.equal(act.length, 1, JSON.stringify(act));
  assert.equal(act[0].external_id, 'L2');
});

test('app_line naming no line here: the push succeeds and removes nothing', async () => {
  const r = await push({ accounts: [card('tm3')], lines: [row('L3', 'tm3', { app_line: 'no-such-line' })] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reconciled || 0, 0);
  const l3 = (await all('transactions')).filter((x) => x.external_id === 'L3' && x.status === 'active'); assert.equal(l3.length, 1, JSON.stringify((await all('transactions')).slice(-3)));
});

test('app_line naming a line that came from the ledger: ignored', async () => {
  { const r0 = await push({ accounts: [card('tm4')], lines: [row('L4a', 'tm4')] }); assert.equal(r0.status, 200, JSON.stringify(r0.body)); }
  const imp = (await all('transactions')).find((x) => x.external_id === 'L4a');
  const r = await push({ accounts: [card('tm4')], lines: [row('L4a', 'tm4'), row('L4b', 'tm4', { amount: -5, app_line: String(imp.id) })] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reconciled || 0, 0);
  assert.equal((await all('transactions')).find((x) => x.external_id === 'L4a').status, 'active');
});

test('the same push again changes nothing', async () => {
  const c = await accountOf('tm1'); const bal = c.balance;
  const t = (await all('transactions')).find((x) => x.merged_into && x.status === 'deleted');
  const r = await push({ accounts: [card('tm1')], lines: [row('S1', 'tm1', { amount: -40, date: '2026-11-01' }), row('L1', 'tm1', { app_line: String(t.id) })] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reconciled || 0, 0);
  assert.equal((await accountOf('tm1')).balance, bal);
});

test('a typed line the ledger did not match stays as typed', async () => {
  { const r0 = await push({ accounts: [card('tm6')], lines: [row('S6', 'tm6', { amount: -41, date: '2026-11-01' })] }); assert.equal(r0.status, 200, JSON.stringify(r0.body)); }
  const c = await accountOf('tm6');
  const t = await type(c.id, 7);
  { const r0 = await push({ accounts: [card('tm6')], lines: [row('S6', 'tm6', { amount: -41, date: '2026-11-01' }), row('L6', 'tm6', { amount: -40 })] }); assert.equal(r0.status, 200, JSON.stringify(r0.body)); }
  assert.equal((await all('transactions')).find((x) => String(x.id) === String(t.id)).status, 'active');
});

test('the typed note stays on the line through later pushes that no longer carry app_line', async () => {
  const r = await push({ accounts: [card('tm1')], lines: [row('S1', 'tm1', { amount: -40, date: '2026-11-01' }), row('L1', 'tm1', { category: 'Coffee shops' })] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const l1 = (await all('transactions')).find((x) => x.external_id === 'L1' && x.status === 'active');
  assert.match(l1.notes || '', /with Sam/);
  assert.equal(l1.ledger_category, 'Coffee shops', 'the ledger still updates the line');
  const again = await push({ accounts: [card('tm1')], lines: [row('S1', 'tm1', { amount: -40, date: '2026-11-01' }), row('L1', 'tm1', { category: 'Coffee shops' })] });
  assert.equal(again.body.differed, 0, 'nothing differs once the line holds the typed note');
});

test('a typed line whose bank line was deleted here stays: the purchase is never left with no line', async () => {
  { const r0 = await push({ accounts: [card('tm7')], lines: [row('L7', 'tm7')] }); assert.equal(r0.status, 200, JSON.stringify(r0.body)); }
  const imp = (await all('transactions')).find((x) => x.external_id === 'L7');
  assert.equal((await post('/api/db', { table: 'transactions', action: 'update', filters: [['id', 'eq', imp.id]], values: { status: 'deleted', undone_at: '2026-11-21' } })).status, 200);
  const c = await accountOf('tm7');
  const t = await type(c.id, 2.52);
  const r = await push({ accounts: [card('tm7')], lines: [row('L7', 'tm7', { app_line: String(t.id) })] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reconciled || 0, 0);
  assert.equal((await all('transactions')).find((x) => String(x.id) === String(t.id)).status, 'active');
});
