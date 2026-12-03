// Tax room from the ledger file: fills the TFSA, RRSP and FHSA cards; a figure entered by hand or from a picture
// that is as new or newer stays. Run: npm run test:scenarios
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-room-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.NODE_ENV = 'development';
process.env.DEV_USER = 'room@test.local';
const require = createRequire(import.meta.url);
const { server, importHistory, userFor, db, insertRow } = require(path.join(here, '..', 'server.js'));
test.after(() => { try { server.close(); } catch (e) { /* never listened */ } fs.rmSync(tmp, { recursive: true, force: true }); });

const acct = { key: 'chq', institution: 'Bank', name: 'Chequing', kind: 'chequing', currency: 'CAD', balance: 10, balance_date: '2026-12-02' };
const room = [
  { plan: 'TFSA', year: 2026, room: 18595.67, as_of: '2026-01-01', source: 'CRA My Account' },
  { plan: 'RRSP', year: 2026, room: 23109, as_of: '2026-04-08', source: '2025 notice of assessment', unused_contributions: 0 },
  { plan: 'RRSP', year: 2025, room: 20000, as_of: '2025-04-08', source: 'old' },
  { plan: 'FHSA', year: 2026, room: 16500, as_of: '2026-01-01', source: 'CRA', expected: 16250, note: 'Our own count gives 16,250; open with the CRA' },
];
const stated = (uid) => { const r = db.prepare("SELECT data FROM rows WHERE tbl = 'settings' AND user_id = ?").all(uid).map((x) => JSON.parse(x.data)).find((s) => s.key === 'tax_room'); return (r && r.value) || {}; };

test('room: the ledger file fills the cards with its newest figure per plan', () => {
  const uid = userFor('room1@test.local');
  importHistory(uid, { accounts: [acct], lines: [], room });
  const s = stated(uid);
  assert.equal(s.TFSA.room, 18595.67); assert.equal(s.TFSA.as_of, '2026-01-01'); assert.equal(s.TFSA.source, 'ledger');
  assert.equal(s.RRSP.room, 23109); assert.equal(s.RRSP.as_of, '2026-04-08');
  assert.equal(s.FHSA.room, 16500); assert.match(s.FHSA.note, /16,250/);
});

test('room: a figure entered here that is as new or newer stays; an older one gives way', () => {
  const uid = userFor('room2@test.local');
  importHistory(uid, { accounts: [acct], lines: [] });
  insertRow(uid, 'settings', { key: 'tax_room', value: { TFSA: { room: 9000, as_of: '2026-06-01' }, RRSP: { room: 1, as_of: '2025-01-01' } } });
  importHistory(uid, { accounts: [acct], lines: [], room });
  const s = stated(uid);
  assert.equal(s.TFSA.room, 9000);
  assert.equal(s.RRSP.room, 23109);
  assert.equal(s.FHSA.room, 16500);
});

test('room: the ledger push passes the room list through to the import', () => {
  const { differing } = require(path.join(here, '..', 'ledger-sync.js'));
  const f = differing({ accounts: [acct], lines: [{ id: 'l1', date: '2026-12-01', account: 'chq', description: 'X', amount: -1 }], room }, { accounts: [], lines: [] });
  assert.equal(f.room.length, 4);
});
