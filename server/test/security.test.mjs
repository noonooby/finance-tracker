// Security: push destinations and ids, sign-in before reading a body, rate limits, category seeding, sign-out clearing.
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-sec-'));
process.env.DB_PATH = path.join(tmp, 'sec.db');
process.env.NODE_ENV = 'development';
process.env.DEV_USER = 'sec@test.local';
process.env.PUSH_STUB = '1';
delete process.env.ALLOWED_EMAILS;
const require = createRequire(import.meta.url);
const S = require(path.join(root, 'server', 'server.js'));
await new Promise((r) => S.server.listen(0, r));
const base = `http://127.0.0.1:${S.server.address().port}`;
test.after(() => { S.server.close(); S.server.closeAllConnections?.(); fs.rmSync(tmp, { recursive: true, force: true }); });
const call = async (p, body, token, method = 'POST') => { const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) }); return { status: r.status, json: await r.json().catch(() => ({})) }; };
const login = async (email) => (await call('/api/dev-login', { email })).json.token;
const sub = async (t, endpoint) => call('/api/push/subscribe', { subscription: { endpoint, keys: { p256dh: (await call('/api/push/key', null, t, 'GET')).json.key, auth: 'AAAAAAAAAAAAAAAAAAAAAA' } } }, t);
const count = () => S.db.prepare("SELECT COUNT(*) n FROM rows WHERE tbl = 'push_subscriptions'").get().n;

test('push: only the browser makers push services are accepted', async () => {
  const t = await login('p1@test.local');
  for (const e of ['https://evil.example.com/x', 'https://push.attacker.net/x', 'https://fcm.googleapis.com.evil.com/x']) assert.equal((await sub(t, e)).status, 400, e);
  for (const e of ['https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/abc', 'https://wns2-par02p.notify.windows.com/w/?token=x', 'https://web.push.apple.com/abc']) assert.equal((await sub(t, e)).status, 200, e);
});

test('push: the same browser address for two people keeps both subscriptions', async () => {
  const a = await login('pa@test.local'), b = await login('pb@test.local');
  const before = count();
  assert.equal((await sub(a, 'https://fcm.googleapis.com/fcm/send/shared')).status, 200);
  assert.equal((await sub(b, 'https://fcm.googleapis.com/fcm/send/shared')).status, 200);
  assert.equal(count(), before + 2);
  await call('/api/push/unsubscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/shared' }, b);
  assert.equal(count(), before + 1);
});

test('push: a subscription stored under the old id is replaced, not doubled, and unsubscribe removes it', async () => {
  const t = await login('old@test.local');
  const ep = 'https://fcm.googleapis.com/fcm/send/oldshape';
  assert.equal((await sub(t, ep)).status, 200);
  const mine = S.db.prepare("SELECT id, user_id, data FROM rows WHERE tbl = 'push_subscriptions' AND json_extract(data, '$.endpoint') = ?").all(ep);
  assert.equal(mine.length, 1);
  // Make it look like the old shape: id from the endpoint alone.
  const oldId = 'push:' + require('node:crypto').createHash('sha256').update(ep).digest('hex').slice(0, 32);
  S.db.prepare("UPDATE rows SET id = ? WHERE tbl = 'push_subscriptions' AND id = ?").run(oldId, mine[0].id);
  assert.equal((await sub(t, ep)).status, 200);
  const n = () => S.db.prepare("SELECT COUNT(*) n FROM rows WHERE tbl = 'push_subscriptions' AND json_extract(data, '$.endpoint') = ?").get(ep).n;
  assert.equal(n(), 1, 'subscribing again must not leave the old row beside the new one');
  S.db.prepare("UPDATE rows SET id = ? WHERE tbl = 'push_subscriptions' AND json_extract(data, '$.endpoint') = ?").run(oldId, ep);
  await call('/api/push/unsubscribe', { endpoint: ep }, t);
  assert.equal(n(), 0, 'unsubscribe must remove an old-shape row');
});

test('push: a message is never sent along a redirect', async () => {
  const src = fs.readFileSync(path.join(root, 'server', 'push.js'), 'utf8');
  assert.match(src, /redirect: 'error'/);
});

test('sign-in is checked before the body is read, and failures are limited', async () => {
  // A huge body from someone not signed in gets 401, not a read of all of it.
  const r = await fetch(base + '/api/db', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ x: 'a'.repeat(13_000_000) }) });
  assert.equal(r.status, 401);
  assert.equal((await call('/api/config', null, null, 'GET')).status, 200);
  let last = 0;
  for (let i = 0; i < 40; i++) last = (await call('/api/db', {}, 'bad')).status;
  assert.equal(last, 429);
  // A person who is signed in is not blocked by someone else's failures only for open routes; config stays open.
  assert.equal((await call('/api/config', null, null, 'GET')).status, 200);
});

test('readings are limited per person', async () => {
  const t = await login('rl@test.local');
  const codes = new Set();
  for (let i = 0; i < 70; i++) codes.add((await call('/api/ask', {}, t)).status);
  assert.ok(codes.has(429));
});

test('categories: seeding gives each person their own row ids and one fault does not stop the rest', () => {
  const u1 = S.userFor('c1@test.local'), u2 = S.userFor('c2@test.local');
  for (const u of [u1, u2]) S.db.prepare("INSERT INTO rows (tbl, id, user_id, data) VALUES ('categories', ?, ?, ?)").run('food_' + u, u, JSON.stringify({ id: 'food_' + u, name: 'Food' }));
  assert.doesNotThrow(() => S.seedNewCategories());
  const ids = S.db.prepare("SELECT id FROM rows WHERE tbl = 'categories' AND id LIKE 'housing%'").all().map((r) => r.id);
  assert.equal(new Set(ids).size, 2);
  assert.ok(ids.every((i) => /^housing_[\w-]{1,8}$/.test(i)));
});

test('sign-out clears everything kept on the device', async () => {
  const deleted = []; const removed = [];
  globalThis.indexedDB = { deleteDatabase: (n) => { deleted.push(n); const r = {}; setTimeout(() => r.onsuccess && r.onsuccess(), 0); return r; } };
  globalThis.sessionStorage = { removeItem: (k) => removed.push(k) };
  const lib = path.join(tmp, 'lib'); fs.mkdirSync(lib);
  fs.writeFileSync(path.join(lib, 'localStore.mjs'), fs.readFileSync(path.join(root, 'src', 'utils', 'localStore.js'), 'utf8'));
  const m = await import(pathToFileURL(path.join(lib, 'localStore.mjs')));
  await m.clearAllLocal();
  assert.deepEqual(deleted.sort(), ['finance-local', 'finance-scan']);
  assert.deepEqual(removed, ['transactionFilters']);
  assert.match(fs.readFileSync(path.join(root, 'src', 'utils', 'server.js'), 'utf8'), /async signOut[\s\S]*clearAllLocal/);
  delete globalThis.indexedDB; delete globalThis.sessionStorage;
});
