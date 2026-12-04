// Ledger push: the check, split transfers, same-day re-reads, estimate fields, one preferences row.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-ledgerint-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.NODE_ENV = 'development';
const require = createRequire(import.meta.url);
const S = require(path.join(root, 'server', 'server.js'));
const { differing } = require(path.join(root, 'server', 'ledger-sync.js'));
const { check } = require(path.join(root, 'server', 'ledger-check.js'));
test.after(() => { try { S.server.close(); } catch (e) { /* never listened */ } fs.rmSync(tmp, { recursive: true, force: true }); });
const rows = (uid, tbl) => S.db.prepare('SELECT data FROM rows WHERE tbl = ? AND user_id = ?').all(tbl, uid).map((r) => JSON.parse(r.data));
// what a push does: send only what differs, import it, compare
const push = (uid, b) => { const f = differing(b, S.exportData(uid)); S.importHistory(uid, f, { replace: true, addNew: true }); return { sent: f.lines.length, check: check(b, S.exportData(uid)) }; };

test('push check: balances the import refuses on purpose do not fail the check, and a repeat push settles', () => {
  const uid = S.userFor('lc1@test.local');
  const acc = (bal, day) => [{ key: 'lc-chq', institution: 'B', name: 'Chq', kind: 'chequing', currency: 'CAD', balance: bal, balance_date: day }];
  const line = { id: 'a1', date: '2026-11-20', account: 'lc-chq', description: 'SHOP', amount: -10, currency: 'CAD', category: 'Groceries' };
  const b1 = { accounts: acc(100, '2026-11-25'), lines: [line] };
  assert.equal(push(uid, b1).check.ok, true);
  // a newer balance for an account that has lines and nothing changed here: the import follows it and the check settles
  const b2 = { accounts: acc(150, '2026-12-01'), lines: [line] };
  const r1 = push(uid, b2), r2 = push(uid, b2);
  assert.equal(r1.check.ok, true, JSON.stringify(r1.check.differences));
  assert.equal(r2.check.ok, true);
  assert.equal(r2.sent, 0);
  assert.ok(!r2.check.behind || r2.check.behind.length === 0, JSON.stringify(r2.check.behind));
  // a balance set here by hand after that stays, and the file's newer one is only "behind"
  const row = S.db.prepare("SELECT id, data FROM rows WHERE tbl = 'bank_accounts' AND user_id = ?").all(uid).map((r) => ({ id: r.id, d: JSON.parse(r.data) })).find((x) => x.d.external_key === 'lc-chq');
  S.db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ?').run(JSON.stringify({ ...row.d, balance: 333, balance_as_of: '2026-12-02' }), 'bank_accounts', row.id);
  const r3 = push(uid, { accounts: acc(170, '2026-12-03'), lines: [line] });
  assert.equal(r3.check.ok, true);
  const after = JSON.parse(S.db.prepare('SELECT data FROM rows WHERE tbl = ? AND id = ?').get('bank_accounts', row.id).data);
  assert.equal(Number(after.balance), 333);
  // an older file balance for a balance-only account is also not a difference
  const bo = (bal, day) => ({ accounts: [{ key: 'lc-plan', institution: 'B', name: 'Plan', kind: 'loan', currency: 'CAD', balance: bal, balance_date: day, balance_source: 'Plan statement' }], lines: [line] });
  push(uid, bo(500, '2026-12-01'));
  const old = push(uid, bo(900, '2026-11-01'));
  assert.equal(old.check.ok, true);
});

test('a split transfer (one account out, two in) is sent once and then left alone', () => {
  const uid = S.userFor('lc2@test.local');
  const accounts = ['x', 'y', 'z'].map((k) => ({ key: `sp-${k}`, institution: 'B', name: `Acct ${k}`, kind: 'chequing', currency: 'CAD', balance: 1000, balance_date: '2026-12-01' }));
  const L = (id, account, amount) => ({ id, date: '2026-11-20', account, description: 'MOVE', amount, currency: 'CAD', category: 'Transfer', transfer_id: 't1' });
  const b = { accounts, lines: [L('s1', 'sp-x', -100), L('s2', 'sp-y', 60), L('s3', 'sp-z', 40)] };
  assert.ok(push(uid, b).sent > 0);
  assert.equal(push(uid, b).sent, 0);
  assert.equal(push(uid, b).sent, 0);
});

test('a same-day re-read of an account with no lines moves balance and source together', () => {
  const uid = S.userFor('lc3@test.local');
  const f = (bal, src) => ({ accounts: [{ key: 'sd-plan', institution: 'B', name: 'Plan', kind: 'loan', currency: 'CAD', balance: bal, balance_date: '2026-12-01', balance_source: src }], lines: [{ id: 'q', date: '2026-11-01', account: 'sd-plan', description: 'x', amount: 0, currency: 'CAD', category: 'Groceries' }] });
  S.importHistory(uid, f(500, 'Reading one'));
  S.importHistory(uid, f(520, 'Reading two'), { replace: true, addNew: true });
  const a = rows(uid, 'loans').find((x) => x.external_key === 'sd-plan');
  assert.equal(a.balance_source === 'Reading two' ? a.balance === 520 : a.balance === 500, true, `balance ${a.balance}, source ${a.balance_source}`);
});

test('a newer bank reading on the same day replaces the older one; an older or untimed one does not', () => {
  const uid = S.userFor('lc5@test.local');
  const line = { id: 's1', date: '2026-12-01', account: 'sd-chq', description: 'SHOP', amount: -10, currency: 'CAD', category: 'Groceries' };
  const f = (bal, at) => ({ accounts: [{ key: 'sd-chq', institution: 'B', name: 'Chq', kind: 'chequing', currency: 'CAD', balance: bal, balance_date: '2026-12-04', ...(at ? { balance_read_at: at } : {}) }], lines: [line] });
  const bal = () => rows(uid, 'bank_accounts').find((x) => x.external_key === 'sd-chq').balance;
  push(uid, { accounts: [{ ...f(90).accounts[0], balance_date: '2026-12-03' }], lines: [line] });
  let r = push(uid, f(100));                               // the day's first push, no reading time
  assert.equal(bal(), 100);
  r = push(uid, f(150, '2026-12-04 12:01'));               // the bank stated a figure later that day
  assert.equal(bal(), 150); assert.equal(r.check.ok, true, JSON.stringify(r.check));
  r = push(uid, f(120, '2026-12-04 09:00'));               // an earlier reading does not undo it, and is only behind
  assert.equal(bal(), 150); assert.equal(r.check.ok, true, JSON.stringify(r.check));
  r = push(uid, f(130));                                   // nor does one with no time
  assert.equal(bal(), 150);
  r = push(uid, f(175, '2026-12-04 13:20'));
  assert.equal(bal(), 175);
  // a balance set here by hand stays
  const row = S.db.prepare("SELECT id, data FROM rows WHERE tbl = 'bank_accounts' AND user_id = ?").all(uid).map((x) => ({ id: x.id, d: JSON.parse(x.data) })).find((x) => x.d.external_key === 'sd-chq');
  S.db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ?').run(JSON.stringify({ ...row.d, balance: 333 }), 'bank_accounts', row.id);
  push(uid, f(180, '2026-12-04 14:00'));
  assert.equal(bal(), 333);
});

test('estimate fields from the ledger are kept as estimates beside the confirmed balance', () => {
  const uid = S.userFor('lc4@test.local');
  const a = { key: 'es-chq', institution: 'B', name: 'Est', kind: 'chequing', currency: 'CAD', balance: 1000, balance_date: '2026-12-01', estimated_balance: 940.5, pending_from_email: -59.5, balance_note: 'Bank balance less 59.50 seen in email' };
  S.importHistory(uid, { accounts: [a], lines: [{ id: 'e1', date: '2026-11-20', account: 'es-chq', description: 'X', amount: -5, currency: 'CAD', category: 'Groceries' }] });
  const got = rows(uid, 'bank_accounts').find((x) => x.external_key === 'es-chq');
  assert.equal(got.balance, 1000);
  assert.equal(got.estimated_balance, 940.5);
  assert.equal(got.pending_from_email, -59.5);
  assert.match(got.balance_note, /seen in email/);
  assert.equal(got.balance_estimated, false);
});

test('user_preferences: a second insert for the same user updates the one row', () => {
  const uid = S.userFor('lc5@test.local');
  S.insertRow(uid, 'user_preferences', { theme: 'dark' });
  S.insertRow(uid, 'user_preferences', { currency: 'CAD' });
  const p = rows(uid, 'user_preferences');
  assert.equal(p.length, 1);
  assert.equal(p[0].theme, 'dark');
  assert.equal(p[0].currency, 'CAD');
});
