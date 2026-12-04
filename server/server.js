// Finance tracker server. Run: node --experimental-sqlite server/server.js
// Plain Node http + built-in SQLite, no dependencies.
// Every row belongs to one user; the server sets and checks user_id itself, the browser cannot choose it.
// Every balance change goes through /api/money, which applies all of its changes and its records in one database transaction.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const db = new DatabaseSync(process.env.DB_PATH || path.join(__dirname, 'finance.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), last_used INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rows (tbl TEXT NOT NULL, id TEXT NOT NULL, user_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (tbl, id));
CREATE INDEX IF NOT EXISTS rows_user ON rows (user_id, tbl);
CREATE TABLE IF NOT EXISTS money_keys (user_id TEXT NOT NULL, k TEXT NOT NULL, result TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (user_id, k));
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
`);
const SESSION_MS = 30 * 864e5;

const TABLES = new Set(['snapshots', 'activities', 'alert_history', 'bank_accounts', 'budget_tracking', 'categories', 'credit_card_payments', 'credit_cards',
  'income', 'income_schedules', 'known_entities', 'loan_payments', 'loans', 'report_templates', 'saved_filters', 'scheduled_payments',
  'settings', 'transactions', 'user_preferences', 'uploads', 'investments', 'assets', 'balance_points',
  // remembered form entries (descriptions, sources), used for suggestions
  'card_payment_contexts', 'expense_description_contexts', 'gift_card_purchase_contexts', 'income_source_contexts',
  'loan_creation_contexts', 'loan_payment_contexts', 'transfer_description_contexts',
  // merchant -> category, learned from what you record or set by you
  'category_rules',
  // bills that repeat (found in your history or added by you); browsers that get reminders
  'bills', 'push_subscriptions',
  // what the ledger asks the person (its questions, with the answer once given)
  'ledger_questions',
  // every picture read, kept with what was read from it; lines whose account is not known yet
  'scans', 'held_lines',
  // savings goals; credit scores you typed in, by bureau and day
  'goals', 'credit_scores',
  // one row for each tax year, from your returns and notices of assessment
  'tax_years']);
// Tables whose balance /api/money may change, and the fields it may change.
const MONEY_FIELDS = { bank_accounts: ['balance'], credit_cards: ['balance'], loans: ['balance'], investments: ['balance'], assets: ['balance'] };
// Tables only the server writes.
const SERVER_ONLY = new Set(['balance_points', 'snapshots', 'push_subscriptions', 'scans']);
// The user's calendar day (balances are dated by it). APP_TZ defaults to Toronto, like the Telegram bot.
const APP_TZ = process.env.APP_TZ || 'America/Toronto';
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: APP_TZ });
// The last day a "not in the future" check accepts: tomorrow, so a phone already in the next day (India, say) can still
// save its own today. It catches typos, never the person's own today.
const futureLimit = () => { const [y, m, d] = today().split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10); };
// The day a request names: today when it names none, a real day when it does, and an error for a day that does not exist.
const dayOrToday = (v) => {
  if (v == null || v === '') return today();
  if (!isDay(v)) fail(400, 'That date does not exist. Choose a real day.');
  return v;
};
const { isDay, cents } = require('./days');

class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
const fail = (s, m) => { throw new HttpError(s, m); };
const tx = (fn) => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
const now = () => new Date().toISOString();
// Money is added up in whole cents so 0.1 + 0.2 stays 0.30.
const fromCents = (c) => c / 100;
const COL = /^[a-z_][a-z0-9_]*$/;
const col = (c) => { if (!COL.test(String(c))) fail(400, 'Unknown field: ' + c); return `json_extract(data, '$.${c}')`; };

// ---------- sign-in ----------
function authUser(req) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  const u = t && db.prepare('SELECT u.id, u.name, u.email, s.last_used FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?').get(t);
  if (!u || Date.now() - u.last_used > SESSION_MS) { if (u) db.prepare('DELETE FROM sessions WHERE token = ?').run(t); fail(401, 'Not signed in'); }
  if (Date.now() - u.last_used > 3600e3) db.prepare('UPDATE sessions SET last_used = ? WHERE token = ?').run(Date.now(), t);
  delete u.last_used;
  return u;
}
function newSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, last_used) VALUES (?, ?, ?)').run(token, userId, Date.now());
  db.prepare('DELETE FROM sessions WHERE last_used < ?').run(Date.now() - SESSION_MS);
  return token;
}
function userFor(email, name) {
  email = String(email).toLowerCase();
  let u = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (!u) {
    u = { id: crypto.randomUUID() };
    db.prepare('INSERT INTO users (id, name, email) VALUES (?,?,?)').run(u.id, String(name || email.split('@')[0]).slice(0, 60), email);
  }
  return u.id;
}
// Who may sign in: ALLOWED_EMAILS (comma separated). Empty means anyone with a Google account.
const ALLOWED = String(process.env.ALLOWED_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);

// ---------- rows (the data API the app's tables use) ----------
const rowOut = (r) => JSON.parse(r.data);
function where(uid, tbl, filters = [], orGroups = []) {
  const parts = ['tbl = ?', 'user_id = ?'], args = [tbl, uid];
  const one = ([c, op, v]) => {
    const x = col(c);
    switch (op) {
      case 'eq': return v === null ? [`${x} IS NULL`, []] : [`${x} = ?`, [typeof v === 'boolean' ? (v ? 1 : 0) : v]];
      case 'neq': return v === null ? [`${x} IS NOT NULL`, []] : [`(${x} IS NULL OR ${x} != ?)`, [typeof v === 'boolean' ? (v ? 1 : 0) : v]];
      case 'gt': return [`${x} > ?`, [v]];
      case 'gte': return [`${x} >= ?`, [v]];
      case 'lt': return [`${x} < ?`, [v]];
      case 'lte': return [`${x} <= ?`, [v]];
      case 'is': return v === null ? [`${x} IS NULL`, []] : [`${x} = ?`, [v ? 1 : 0]];
      case 'not_is': return v === null ? [`${x} IS NOT NULL`, []] : [`${x} != ?`, [v ? 1 : 0]];
      case 'like': return [`${x} LIKE ?`, [v]];
      case 'ilike': return [`lower(${x}) LIKE lower(?)`, [v]];
      case 'in': if (!Array.isArray(v) || !v.length) return ['0', []]; return [`${x} IN (${v.map(() => '?').join(',')})`, v];
      case 'contains': return [`${x} LIKE ?`, ['%' + JSON.stringify(v).replace(/^[[{]|[\]}]$/g, '') + '%']];
      default: fail(400, 'Unknown filter: ' + op);
    }
  };
  for (const f of filters) { const [s, a] = one(f); parts.push(s); args.push(...a); }
  for (const g of orGroups) {
    if (!g.length) continue;
    const ss = []; for (const f of g) { const [s, a] = one(f); ss.push(s); args.push(...a); }
    parts.push('(' + ss.join(' OR ') + ')');
  }
  return [parts.join(' AND '), args];
}
function selectRows(uid, q) {
  const [w, args] = where(uid, q.table, q.filters, q.or);
  let sql = `SELECT data FROM rows WHERE ${w}`;
  if (q.order && q.order.length) sql += ' ORDER BY ' + q.order.map(([c, asc]) => `${col(c)} ${asc === false ? 'DESC' : 'ASC'}`).join(', ');
  if (q.limit != null) sql += ` LIMIT ${Math.max(0, Math.min(10000, +q.limit | 0))}`;
  if (q.offset) sql += ` OFFSET ${Math.max(0, +q.offset | 0)}`;
  return db.prepare(sql).all(...args).map(rowOut);
}
// Every balance carries the day it was last known (balance_as_of) and leaves a dated point in balance_points,
// one per account per day (the last figure of the day wins). That history drives net worth over time and
// investment snapshots; the date tells the user how current each figure is.
function stamp(uid, tbl, row, field, day) {
  if (!MONEY_FIELDS[tbl] || !MONEY_FIELDS[tbl].includes(field)) return row;
  const d = dayOrToday(day);
  const acct = tbl;
  row.balance_as_of = d;
  db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(row), tbl, String(row.id), uid);
  const pid = `${acct}:${row.id}:${d}`;
  const point = { id: pid, user_id: uid, account_table: acct, account_id: row.id, date: d, value: Number(row[field]) || 0, updated_at: now() };
  db.prepare('INSERT INTO rows (tbl, id, user_id, data) VALUES (?,?,?,?) ON CONFLICT(tbl, id) DO UPDATE SET data = excluded.data WHERE rows.user_id = excluded.user_id')
    .run('balance_points', pid, uid, JSON.stringify(point));
  return row;
}

// A full card number is never kept, wherever it was typed or read from: only its last four digits are.
const luhn = (s) => { let t = 0, alt = false; for (let i = s.length - 1; i >= 0; i--) { let n = Number(s[i]); if (alt) { n *= 2; if (n > 9) n -= 9; } t += n; alt = !alt; } return t % 10 === 0; };
const noCardNumbers = (text) => String(text).replace(/(?<![\d.])\d(?:[ -]?\d){14,15}(?![\d.])/g, (m) => { const d = m.replace(/\D/g, ''); return /^[3-6]/.test(d) && luhn(d) ? `card ending ${d.slice(-4)}` : m; });
function clean(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) fail(400, 'A row must be an object');
  const v = { ...values };
  for (const k of Object.keys(v)) if (!COL.test(k)) fail(400, 'Unknown field: ' + k);
  if (typeof v.institution === 'string' && v.institution.trim()) v.institution = bankName(v.institution);
  for (const k of Object.keys(v)) if (typeof v[k] === 'string' && v[k].length >= 15 && !/(^|_)(id|key|at)$/.test(k)) v[k] = noCardNumbers(v[k]);
  delete v._legs; // only /api/money writes the record of what a transaction moved
  delete v._undo; // and the record of the plain fields it changed along the way
  delete v.history_only; // and the record of the lines kept as history (a snapshot already counted them)
  return v;
}
// A purchase split across categories: 2 to 20 parts, each a positive amount, adding up to the purchase to the cent.
// The money moves once for the whole amount; the parts only say which categories it was for.
function checkSplits(t) {
  if (t.splits == null) return;
  if (!Array.isArray(t.splits) || t.splits.length < 2 || t.splits.length > 20) fail(400, 'A split needs 2 to 20 parts.');
  t.splits = t.splits.map((p) => {
    const a = cents(p && p.amount);
    if (!(a > 0)) fail(400, 'Every part of a split needs an amount above zero.');
    return { category_id: p.category_id ? String(p.category_id) : null, category_name: p.category_name ? String(p.category_name).slice(0, 60) : null,
      amount: fromCents(a), ...(p.note ? { note: String(p.note).slice(0, 80) } : {}) };
  });
  const sum = t.splits.reduce((x, p) => x + cents(p.amount), 0);
  if (sum !== cents(t.amount)) fail(400, `The parts add up to ${fromCents(sum).toFixed(2)}, not the amount of ${fromCents(cents(t.amount)).toFixed(2)}.`);
}
// A tracked bill: a name its payments can be matched by, an amount above zero, a known rhythm, a real date,
// and only one tracked bill per merchant (two would both remind and both count in the month end).
const BILL_FREQ = new Set(['weekly', 'biweekly', 'monthly', 'quarterly', 'yearly', 'once']);
function checkBill(uid, b) {
  if (b.status !== 'active') return;
  if (!String(b.name || '').trim() || String(b.key || '').length < 3) fail(400, 'Give the bill a name with at least 3 letters.');
  if (!(cents(b.amount) > 0)) fail(400, 'Enter the usual amount, above zero.');
  if (!BILL_FREQ.has(b.frequency)) fail(400, 'Choose how often the bill repeats.');
  if (!isDay(String(b.next_date || '').slice(0, 10))) fail(400, 'Choose the next due date.');
  // A bill kept from a picture carries a 'scan:' key and a typed one the merchant's key: one merchant either way.
  const { mkey } = require('./reader');
  const norm = (k) => mkey(String(k || '').replace(/^scan:/, ''));
  // A bill brought in from the ledger is compared by key only: its name may match a merchant the person tracks, and that must not stop a push.
  const mine = new Set([norm(b.key), ...(b.source === 'import' ? [] : [mkey(b.name)])].filter((k) => k.length >= 3));
  const twin = selectRows(uid, { table: 'bills', filters: [['status', 'eq', 'active']] })
    .find((x) => String(x.id) !== String(b.id) && (x.key === b.key || mine.has(norm(x.key))));
  if (twin) fail(409, `${twin.name} is already tracked. Change that one instead.`);
}
// Figures on an account, card or loan are numbers: a balance may be below zero, the rest may not.
const AMOUNTS = ['credit_limit', 'overdraft_limit', 'payment_amount', 'minimum_payment', 'interest_rate', 'annual_fee', 'autopay_fixed', 'principal'];
// A transaction's date, however it is saved, is a real calendar day.
// Only the day is kept (a time on it is dropped), so a line is always compared with a snapshot by its day.
function checkWhen(v) {
  if (v.date == null || v.date === '') return;
  const d = String(v.date).slice(0, 10);
  if (!isDay(d)) fail(400, 'That date does not exist. Choose the day it happened.');
  v.date = d;
}
// An amount on a transaction written through the data API: a number above zero, kept in whole cents.
function checkAmount(v) {
  if (!('amount' in v)) return;
  if (v.amount === '' || v.amount == null || !Number.isFinite(Number(v.amount)) || !(cents(v.amount) > 0)) fail(400, 'Enter an amount above zero.');
  v.amount = fromCents(cents(v.amount));
}
// Percentages a person types (a card's rewards, a payment service's fee): a number from 0 to 10.
function checkPercents(v) {
  for (const f of ['reward_percent', 'reward_bills_percent', 'fee_percent']) {
    if (!(f in v) || v[f] == null || v[f] === '') continue;
    const n = Number(v[f]);
    if (!Number.isFinite(n) || n < 0 || n > 10) fail(400, 'Enter a percentage from 0 to 10.');
  }
  // A card's own rates for some categories: six at most, each a category once and a percentage from 0 to 10.
  if (v.reward_rules != null) {
    const rules = v.reward_rules;
    if (!Array.isArray(rules) || rules.length > 6) fail(400, 'A card can have its own rate for six categories at most.');
    const ids = rules.map((r) => String((r && r.category_id) || ''));
    if (ids.some((x) => !x) || new Set(ids).size !== ids.length) fail(400, 'Choose a different category for each rewards rate.');
    if (rules.some((r) => r.percent === '' || r.percent == null || !Number.isFinite(Number(r.percent)) || Number(r.percent) < 0 || Number(r.percent) > 10)) fail(400, 'Enter a percentage from 0 to 10.');
  }
}
// A savings goal: a name, an amount above zero, a real date when one is given.
function checkGoal(g) {
  if (!String(g.name || '').trim()) fail(400, 'Give the goal a name.');
  if (!(cents(g.target) > 0)) fail(400, 'Enter the amount to reach, above zero.');
  if (g.date != null && g.date !== '' && !isDay(String(g.date).slice(0, 10))) fail(400, 'That date does not exist. Choose a real day.');
  if (g.saved != null && g.saved !== '' && !(Number(g.saved) >= 0)) fail(400, 'Enter what is saved so far as a number, zero or more.');
}
// A credit score: which bureau, a whole number from 300 to 900, and the day it was checked (not in the future).
function checkScore(s) {
  const n = Number(s.score);
  if (!String(s.bureau || '').trim()) fail(400, 'Say which bureau the score is from.');
  if (!Number.isInteger(n) || n < 300 || n > 900) fail(400, 'A credit score is a whole number from 300 to 900.');
  const d = String(s.date || '').slice(0, 10);
  if (!isDay(d)) fail(400, 'Choose the day you checked it.');
  if (d > futureLimit()) fail(400, 'That day has not come yet.');
}
function checkFigures(tbl, v) {
  if (!MONEY_FIELDS[tbl]) return;
  for (const f of MONEY_FIELDS[tbl]) {
    if (!(f in v) || v[f] == null || v[f] === '') continue;
    if (!Number.isFinite(Number(v[f]))) fail(400, 'Enter the balance as a number.');
    v[f] = fromCents(cents(v[f]));
  }
  for (const f of AMOUNTS) {
    if (!(f in v) || v[f] == null || v[f] === '') continue;
    if (!Number.isFinite(Number(v[f])) || Number(v[f]) < 0) fail(400, `Enter ${f.replace(/_/g, ' ')} as a number, zero or more.`);
  }
  // Due dates on cards and loans are real calendar days (reminders and month end step from them).
  for (const f of ['due_date', 'next_payment_date', 'start_date']) {
    if (!(f in v) || v[f] == null || v[f] === '') continue;
    if (!isDay(String(v[f]).slice(0, 10))) fail(400, 'That date does not exist. Choose a real day.');
  }
}
// Pay that repeats: who it is from, an amount above zero, a known rhythm and a real next day (while it is running).
const PAY_FREQ = new Set(['weekly', 'biweekly', 'semimonthly', 'monthly', 'bimonthly', 'quarterly', 'yearly']);
function checkSchedule(sc) {
  if (sc.is_active === false) return;
  if (!String(sc.source || '').trim()) fail(400, 'Say who the pay is from.');
  if (!(cents(sc.amount) > 0)) fail(400, 'Enter the pay amount, above zero.');
  if (!PAY_FREQ.has(sc.frequency)) fail(400, 'Choose how often the pay comes.');
  if (!isDay(String(sc.next_date || '').slice(0, 10))) fail(400, 'Choose the next pay day.');
  // Part of the pay sent to other accounts: two at most, each its own account and an amount above zero, and something left for the main one.
  if (sc.splits != null) {
    if (!Array.isArray(sc.splits) || sc.splits.length > 2) fail(400, 'Pay can be sent to two other accounts at most.');
    const ids = sc.splits.map((x) => String((x && x.account_id) || ''));
    if (ids.some((x) => !x) || new Set(ids).size !== ids.length || ids.includes(String(sc.deposit_account_id || ''))) fail(400, 'Choose a different account for each part of the pay.');
    if (sc.splits.some((x) => !(cents(x.amount) > 0))) fail(400, 'Enter an amount above zero for each part of the pay.');
    if (sc.splits.reduce((s, x) => s + cents(x.amount), 0) >= cents(sc.amount)) fail(400, 'The amounts sent to other accounts must leave something for the main account.');
  }
}
// Only one account is the main one: making an account the main one takes the mark off the others.
function onePrimary(uid, row) {
  if (!row || !row.is_primary) return;
  for (const x of selectRows(uid, { table: 'bank_accounts', filters: [] })) {
    if (String(x.id) === String(row.id) || !x.is_primary) continue;
    db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify({ ...x, is_primary: false, updated_at: now() }), 'bank_accounts', String(x.id), uid);
  }
}
// A category needs a name, and only one category of each kind (spending or income) may carry that name.
function checkCategory(uid, c) {
  const name = String(c.name || '').trim().toLowerCase();
  if (!name) fail(400, 'Give the category a name.');
  const twin = selectRows(uid, { table: 'categories', filters: [] })
    .find((x) => String(x.id) !== String(c.id) && !!x.is_income === !!c.is_income && String(x.name || '').trim().toLowerCase() === name);
  if (twin) fail(409, `You already have a category called ${twin.name}.`);
}
function insertRow(uid, tbl, values, upsertOn) {
  const v = clean(values);
  if (tbl === 'transactions') { checkAmount(v); checkSplits(v); checkWhen(v); }
  v.user_id = uid;
  if (tbl === 'categories') checkCategory(uid, v);
  if (tbl === 'income_schedules') checkSchedule(v);
  if (tbl === 'goals') checkGoal(v);
  if (tbl === 'credit_scores') checkScore(v);
  checkPercents(v);
  checkFigures(tbl, v);
  if (tbl === 'bills') {
    checkBill(uid, v);
    // A merchant you turned down earlier and now add yourself: that row becomes the tracked bill.
    const old = v.key && v.id == null && selectRows(uid, { table: 'bills', filters: [['key', 'eq', v.key]], limit: 1 })[0];
    if (old) return updateRows(uid, tbl, [['id', 'eq', old.id]], v)[0];
  }
  // One preferences row per person: a second one (two first loads at once) becomes an update of the first.
  if (tbl === 'user_preferences' && !(v.id != null && db.prepare('SELECT 1 FROM rows WHERE tbl = ? AND id = ? AND user_id = ?').get(tbl, String(v.id), uid))) {
    const one = selectRows(uid, { table: tbl, limit: 1 })[0];
    if (one) { const { id, ...rest } = v; return updateRows(uid, tbl, [['id', 'eq', one.id]], rest)[0]; }
  }
  if (upsertOn && upsertOn !== 'id') {
    const keys = upsertOn.split(',').map(s => s.trim());
    const ex = selectRows(uid, { table: tbl, filters: keys.map(k => [k, 'eq', v[k] ?? null]), limit: 1 })[0];
    if (ex) return updateRows(uid, tbl, [['id', 'eq', ex.id]], v)[0];
  }
  if (v.id != null) {
    const ex = db.prepare('SELECT user_id, data FROM rows WHERE tbl = ? AND id = ?').get(tbl, String(v.id));
    if (ex && ex.user_id !== uid) fail(409, 'That id is taken');
    if (ex && !upsertOn) fail(409, 'That row already exists');
    if (ex) return updateRows(uid, tbl, [['id', 'eq', v.id]], v)[0];
  }
  if (v.id == null) v.id = crypto.randomUUID();
  v.created_at = v.created_at || now(); v.updated_at = v.updated_at || v.created_at;
  db.prepare('INSERT INTO rows (tbl, id, user_id, data) VALUES (?,?,?,?)').run(tbl, String(v.id), uid, JSON.stringify(v));
  for (const f of MONEY_FIELDS[tbl] || []) if (f in v) stamp(uid, tbl, v, f, values.balance_as_of);
  if (tbl === 'transactions') learnCategory(uid, v);
  if (tbl === 'bank_accounts') onePrimary(uid, v);
  return v;
}
// ---------- learning categories ----------
// Every saved purchase or income with a category teaches the app that merchant's category (one rule per merchant,
// keyed like the screenshot reader's merchant key). A rule you set yourself (source 'set') is never changed by learning.
// Learning stops when the setting learn_categories is false. Rules are plain rows you can edit or delete.
function learnCategory(uid, t) {
  // A split purchase teaches the category of its largest part.
  if (Array.isArray(t.splits) && t.splits.length) {
    const big = [...t.splits].sort((a, b) => Number(b.amount) - Number(a.amount))[0];
    t = { ...t, category_id: big.category_id, category_name: big.category_name };
  }
  if (!t || !t.category_id || !t.description || t.status === 'undone' || t.status === 'deleted') return;
  if (!['expense', 'income', 'refund'].includes(t.type)) return;
  const { brandWords, bkey, brandName } = require('./reader');
  let key = bkey(t.description);
  if (key.length < 3) return;
  const off = selectRows(uid, { table: 'settings', filters: [['key', 'eq', 'learn_categories']], limit: 1 })[0];
  if (off && (off.value === false || off.value === 'false')) return;
  // One rule per merchant: a rule that already stands for this merchant (its key starts this one) and says the same is the one that counts.
  const all = selectRows(uid, { table: 'category_rules' });
  const over = all.filter((r) => r.key && r.key !== key && r.key.length >= 4 && key.startsWith(r.key)).sort((a, b) => b.key.length - a.key.length)[0];
  if (over && (over.source === 'set' || String(over.category_id) === String(t.category_id))) { if (over.source === 'set') return; key = over.key; }
  const id = `rule:${uid}:${key}`;
  const ex = all.find((r) => r.id === id);
  if (ex && ex.source === 'set') return;
  const row = { key, merchant: ex ? ex.merchant : brandName(brandWords(t.description)), category_id: t.category_id, category_name: t.category_name || null,
    source: 'learned', uses: ex && String(ex.category_id) === String(t.category_id) ? (Number(ex.uses) || 0) + 1 : 1, last_date: t.date || today() };
  if (ex) db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify({ ...ex, ...row, updated_at: now() }), 'category_rules', id, uid);
  else db.prepare('INSERT INTO rows (tbl, id, user_id, data) VALUES (?,?,?,?)').run('category_rules', id, uid, JSON.stringify({ id, user_id: uid, ...row, created_at: now(), updated_at: now() }));
}
function updateRows(uid, tbl, filters, values, orGroups) {
  const v = clean(values); delete v.user_id; delete v.id;
  checkFigures(tbl, v);
  if (tbl === 'transactions') { checkAmount(v); if ('date' in v) checkWhen(v); }
  const out = [];
  // A plain edit that sets a balance is the user stating the figure (opening balance or a correction from the edit form).
  // Purchases, payments, income and transfers change balances only through /api/money.
  for (const r of selectRows(uid, { table: tbl, filters, or: orGroups })) {
    const n = { ...r, ...v, id: r.id, user_id: uid, updated_at: now() };
    // A line brought in from the ledger remembers which of its words the person changed here, so the ledger can take the
    // same change (GET /api/export carries it as user_set): the category, the description and the note.
    if (tbl === 'transactions' && r.source === 'import') {
      const said = {};
      if ('category_id' in v && String(v.category_id ?? '') !== String(r.category_id ?? '')) said.category = n.category_name || null;
      if ('description' in v && String(v.description ?? '') !== String(r.description ?? '')) said.description = n.description || '';
      if ('notes' in v && String(v.notes ?? '') !== String(r.notes ?? '')) said.notes = n.notes || null;
      if (Object.keys(said).length) n.user_set = { ...(r.user_set || {}), ...said, at: now() };
    }
    if (r._legs) n._legs = r._legs;
    if (r._undo) n._undo = r._undo;
    if (tbl === 'transactions' && ('splits' in v || 'amount' in v)) checkSplits(n);
    // A transaction that moved money keeps its amount, kind and account in a plain edit: the balances it moved would no
    // longer match. Undoing it (which puts the money back) and recording it again is the way to change those.
    if (tbl === 'transactions' && Array.isArray(r._legs) && r._legs.length && r.status !== 'undone' && r.status !== 'deleted') {
      const fixed = ['amount', 'type', 'payment_method', 'payment_method_id', 'card_id', 'loan_id', 'status'];
      const same = (x, y) => (x == null && y == null) || String(x) === String(y) || (x !== '' && y !== '' && Number(x) === Number(y));
      if (fixed.some((k) => k in v && !same(v[k], r[k]))) fail(409, 'This transaction moved money. Undo it and record it again to change the amount, kind or account.');
    }
    if (tbl === 'bills') checkBill(uid, n);
    if (tbl === 'income_schedules') checkSchedule(n);
    if (tbl === 'goals') checkGoal(n);
    checkPercents(v);
    if (tbl === 'credit_scores') checkScore(n);
    // Checked when the name or kind really changes, so two that shared a name before this rule can still be edited.
    const nm = (x) => String(x || '').trim().toLowerCase();
    if (tbl === 'categories' && (nm(n.name) !== nm(r.name) || !!n.is_income !== !!r.is_income || !nm(n.name))) checkCategory(uid, n);
    db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(n), tbl, String(r.id), uid);
    // Stating a balance (even the same figure) confirms it as of today, or as of the date given.
    for (const f of MONEY_FIELDS[tbl] || []) if (f in v) stamp(uid, tbl, n, f, values.balance_as_of);
    if (tbl === 'transactions' && ('category_id' in v || 'splits' in v)) learnCategory(uid, n);
    if (tbl === 'bank_accounts' && 'is_primary' in v) onePrimary(uid, n);
    out.push(n);
  }
  return out;
}
function deleteRows(uid, tbl, filters, orGroups) {
  const rs = selectRows(uid, { table: tbl, filters, or: orGroups });
  for (const r of rs) {
    if (tbl === 'transactions' && r._legs && r.status !== 'undone' && r.status !== 'deleted') fail(409, 'Undo this transaction first so its money goes back');
    db.prepare('DELETE FROM rows WHERE tbl = ? AND id = ? AND user_id = ?').run(tbl, String(r.id), uid);
    // A loan or card that was paid automatically from an account that is gone goes back to "you pay it yourself"
    // (so its reminders come back), instead of failing quietly at every due date.
    if (tbl === 'bank_accounts' || tbl === 'credit_cards') {
      for (const t of ['loans', 'credit_cards']) {
        for (const x of selectRows(uid, { table: t, filters: [['connected_payment_source_id', 'eq', String(r.id)]] })) {
          const n = { ...x, connected_payment_source: null, connected_payment_source_id: null, updated_at: now() };
          db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(n), t, String(x.id), uid);
        }
      }
    }
    // What was learned for a category goes with it, so a new purchase is not filed under a category that is gone.
    if (tbl === 'categories') db.prepare("DELETE FROM rows WHERE tbl = 'category_rules' AND user_id = ? AND json_extract(data, '$.category_id') = ?").run(uid, String(r.id));
  }
  return rs;
}
// The one rule for anything the browser asks to write, whichever route it comes through.
function mayWrite(table) {
  if (!TABLES.has(table)) fail(400, 'Unknown table');
  if (SERVER_ONLY.has(table)) fail(403, 'That table is kept by the server');
}
function runQuery(uid, q) {
  if (!TABLES.has(q.table)) fail(400, 'Unknown table');
  if (q.action !== 'select') mayWrite(q.table);
  const filters = q.filters || [], orG = q.or || [];
  const scalar = (x) => x === null || ['string', 'number', 'boolean'].includes(typeof x);
  const okFilter = (f) => Array.isArray(f) && f.length >= 2 && f.length <= 3 && typeof f[0] === 'string' && typeof f[1] === 'string' && (f[1] === 'in' ? Array.isArray(f[2]) && f[2].every(scalar) : f[1] === 'contains' || scalar(f[2]));
  if (!Array.isArray(filters) || !Array.isArray(orG) || !filters.every(okFilter) || !orG.every((g) => Array.isArray(g) && g.every(okFilter))
    || (q.order != null && (!Array.isArray(q.order) || !q.order.every((o) => Array.isArray(o) && typeof o[0] === 'string')))) fail(400, 'That request is not valid.');
  switch (q.action) {
    case 'select': {
      if (q.head) { const [w, a] = where(uid, q.table, filters, orG); return { data: null, count: db.prepare(`SELECT COUNT(*) n FROM rows WHERE ${w}`).get(...a).n }; }
      const data = selectRows(uid, { ...q, filters, or: orG });
      return { data, count: q.count ? data.length : null };
    }
    case 'insert': case 'upsert': {
      const list = Array.isArray(q.values) ? q.values : [q.values];
      return { data: tx(() => list.map(v => insertRow(uid, q.table, v, q.action === 'upsert' ? (q.onConflict || 'id') : null))) };
    }
    case 'update': return { data: tx(() => updateRows(uid, q.table, filters, q.values, orG)) };
    case 'delete': return { data: tx(() => deleteRows(uid, q.table, filters, orG)) };
    default: fail(400, 'Unknown action');
  }
}

// ---------- money: one step, all or nothing ----------
// body: { key?, legs: [{ table, id? | key?, field?, delta, floor? }], rows: [{ table, values }], note? }
//  - a leg adds delta to one balance; floor (optional) refuses the whole step if the new balance would fall below it
//  - cash is an ordinary bank account (account_type 'cash'); the server never lets it go below zero
//  - rows are inserted in the same transaction; a 'transactions' row gets _legs, the record used to reverse it exactly
//  - key makes the step happen once: the same key again returns the first result and changes nothing (schedules, double clicks)
function legTarget(uid, l) {
  if (!MONEY_FIELDS[l.table]) fail(400, 'That table has no balance');
  const field = l.field || MONEY_FIELDS[l.table][0];
  if (!MONEY_FIELDS[l.table].includes(field)) fail(400, 'That field is not a balance');
  const r = selectRows(uid, { table: l.table, filters: [['id', 'eq', l.id]], limit: 1 })[0];
  if (!r) fail(404, 'That account no longer exists');
  return { r, field };
}
// A confirmed snapshot (the balance you saw on a given day) already includes every line dated before it.
// Such a line is kept as history and does not move the balance again. A line on the snapshot's own day counts
// only when it says it was part of that snapshot (in_snapshot); anything you add for today by hand still counts.
// A snapshot dated after today (stored before that was refused) covers nothing: it would freeze the balance.
const coveredBySnapshot = (r, line) => { const d = line && String(line.date || '').slice(0, 10); return !!(line && isDay(d) && isDay(r.snapshot_date) && r.snapshot_date <= futureLimit() && line.type !== 'adjustment'
  && (d < r.snapshot_date || (d === r.snapshot_date && line.in_snapshot))); };
const isCash = (table, r) => table === 'bank_accounts' && r && r.account_type === 'cash';
// How low a balance may go when money leaves it, worked out here from the account as it is now (never from what the
// browser sent): a bank account stops at zero or at its overdraft limit, cash and a gift card at zero, and a loan or an
// investment cannot give more than it holds. A credit card has no such limit here. -> a figure, or null for no limit.
function lowest(table, r) {
  if (table === 'bank_accounts') return isCash(table, r) || !r.allows_overdraft ? 0 : -(Number(r.overdraft_limit) || 0);
  if (table === 'credit_cards') return r.is_gift_card ? 0 : null;
  if (table === 'loans' || table === 'investments') return 0;
  return null;
}
function applyLegs(uid, legs, line, opts = {}) {
  const done = [];
  for (const l of legs || []) {
    const d = cents(l.delta);
    if (!Number.isFinite(d)) fail(400, 'Amount is not a number');
    if (!d) continue;
    const { r, field } = legTarget(uid, l);
    if (coveredBySnapshot(r, line)) {
      done.push({ table: l.table, id: r.id, field, delta: 0, history_only: fromCents(d), before: fromCents(cents(r[field])), after: fromCents(cents(r[field])) });
      continue;
    }
    const before = cents(r[field]);
    let delta = d, interest = 0, paidTo = null;
    // A payment on a loan with interest: the interest for the period comes off first, worked out here from the balance
    // as it stands inside this step (never from a figure the browser had). Only the rest lowers what is owed.
    if (l.periodic_rate != null && l.table === 'loans' && d < 0) {
      let rate = Number(l.periodic_rate);
      if (!(rate >= 0 && rate < 1)) fail(400, 'Interest rate is not valid');
      // Interest builds by the day and is taken once. A payment made before a full period has passed since the last one
      // (an extra payment the same week) pays only for the days in between; the rest of it lowers what is owed.
      const per = Number(l.period_days), day = line && isDay(String(line.date).slice(0, 10)) ? String(line.date).slice(0, 10) : null;
      if (day) {
        if (per > 0 && isDay(r.interest_paid_to)) {
          const gap = Math.round((Date.parse(day) - Date.parse(r.interest_paid_to)) / 86400000);
          if (gap >= 0 && gap < per) rate = rate * gap / per;
        }
        if (!isDay(r.interest_paid_to) || day > r.interest_paid_to) paidTo = { before: r.interest_paid_to ?? null, set: day };
      }
      const pay = -d;
      interest = Math.min(pay, Math.max(0, Math.round(before * rate)));
      delta = -(pay - interest);
    }
    const after = before + delta;
    // In a money step the limit is the server's own (cash stops at zero, whatever the browser sent); a stated balance
    // (adjustment), an undo and a move of a line are not held to it.
    const own = opts.limits && delta < 0 && !(line && line.type === 'adjustment') ? lowest(l.table, r) : null;
    const floor = own != null ? own : l.floor;
    // A line read from a picture or a statement already happened at the bank, so it is never refused for lack of money:
    // the balance in the app was behind, and the next balance read from a picture puts it right.
    const happened = !!(line && line.from_screenshot) && l.table !== 'loans';
    if (floor != null && after < cents(floor) && !happened) {
      const name = r.name || 'This account', m = (c) => `$${(Math.abs(c) / 100).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      if (l.table === 'loans') fail(409, `You owe ${m(before)} on ${name}. ${m(delta)} is more than that.`);
      if (cents(floor) >= 0 && before >= 0) fail(409, `${name} has ${m(before)}. ${m(delta)} is ${m(after - cents(floor))} more than it can pay.`);
      fail(409, `${name} would be ${m(after)} below zero. Its overdraft limit is ${m(cents(floor))}.`);
    }
    const n = { ...r, [field]: fromCents(after), ...(paidTo ? { interest_paid_to: paidTo.set } : {}), updated_at: now() };
    db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(n), l.table, String(r.id), uid);
    stamp(uid, l.table, n, field, l.as_of);
    done.push({ table: l.table, id: r.id, field, delta: fromCents(delta), before: fromCents(before), after: fromCents(after),
      ...(l.periodic_rate != null && l.table === 'loans' && d < 0 ? { interest: fromCents(interest), principal: fromCents(-delta) } : {}), ...(paidTo ? { paid_to: paidTo } : {}) });
  }
  return done;
}
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
function money(uid, b) {
  if (!isObj(b)) fail(400, 'That request is not valid.');
  for (const f of ['legs', 'rows', 'updates', 'replace']) if (b[f] != null && !Array.isArray(b[f])) fail(400, 'That request is not valid.');
  if ((b.legs || []).some((l) => !isObj(l)) || (b.rows || []).some((x) => !isObj(x) || !isObj(x.values)) || (b.updates || []).some((u) => !isObj(u))) fail(400, 'That request is not valid.');
  const key = b.key ? String(b.key).slice(0, 200) : null;
  return tx(() => {
    if (key) {
      const seen = db.prepare('SELECT result FROM money_keys WHERE user_id = ? AND k = ?').get(uid, key);
      if (seen) return { ...JSON.parse(seen.result || '{}'), repeated: true };
    }
    for (const x of [...(b.rows || []), ...(b.updates || [])]) mayWrite(x && x.table);
    // replace: an edit undoes the old transaction in the same step, so a failed edit leaves the old one as it was
    const replaced = (b.replace || []).map(id => reverseInner(uid, String(id), { remove: true }));
    const line = ((b.rows || []).find(x => x.table === 'transactions') || {}).values;
    // Money is recorded on a real day; with no date given it is today.
    if (line) {
      // Every line is for an amount above zero (which way the money went is in its kind, not its sign).
      if (!Number.isFinite(Number(line.amount)) || !(cents(line.amount) > 0)) fail(400, 'Enter an amount above zero.');
      if (line.date == null || line.date === '') line.date = today();
      else if (!isDay(String(line.date).slice(0, 10))) fail(400, 'That date does not exist. Choose the day it happened.');
      else line.date = String(line.date).slice(0, 10);
      line.amount = fromCents(cents(line.amount));
      // The step's own record: always live, never already undone.
      line.status = 'active'; line.undone_at = null;
    }
    const legs = applyLegs(uid, b.legs, line, { limits: true });
    // Money moves only with the line that records it (undo works from that line); the whole step is refused otherwise.
    if (!line && legs.length) fail(400, 'A payment that moves money needs its line. Record it as a transaction.');
    const rows = (b.rows || []).map(({ table, values }) => {
      const v = insertRow(uid, table, values);
      const split = legs.find(x => x.interest != null);
      if (table === 'transactions' && split) { v.interest_amount = split.interest; v.principal_amount = split.principal; }
      if (table === 'transactions' && legs.length) {
        v._legs = legs.map(({ table, id, key, field, delta }) => ({ table, id, key, field, delta }));
        const hist = legs.filter(x => x.history_only != null);
        if (hist.length) v.history_only = hist.map(x => ({ table: x.table, id: x.id, amount: x.history_only }));
        db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ?').run(JSON.stringify(v), table, String(v.id));
      }
      return v;
    });
    // Plain fields changed in the same step (a loan's next payment date, a card's last payment): what each was before is
    // kept on the transaction, so undoing the transaction puts those back too.
    // The day a loan's interest is paid up to goes back with the payment that moved it.
    const undo = legs.filter((x) => x.paid_to).map((x) => ({ table: x.table, id: x.id, before: { interest_paid_to: x.paid_to.before }, set: { interest_paid_to: x.paid_to.set } }));
    for (const u of b.updates || []) {
      // In a money step a balance moves only by the step's own amounts, never by a field written alongside.
      if (u.values && (MONEY_FIELDS[u.table] || []).some((f) => f in u.values)) fail(400, 'A balance cannot be set inside a payment. Record the amount instead.');
      const was = selectRows(uid, { table: u.table, filters: [['id', 'eq', u.id]], limit: 1 })[0];
      updateRows(uid, u.table, [['id', 'eq', u.id]], u.values);
      if (!was || !u.values || typeof u.values !== 'object') continue;
      const keys = Object.keys(u.values).filter((k) => COL.test(k) && k !== 'id' && k !== 'user_id' && !(MONEY_FIELDS[u.table] || []).includes(k));
      if (keys.length) undo.push({ table: u.table, id: was.id, before: Object.fromEntries(keys.map((k) => [k, was[k] ?? null])), set: Object.fromEntries(keys.map((k) => [k, u.values[k] ?? null])) });
    }
    const line0 = rows.find((r) => r && r.type && r._legs) || rows.find((r) => r && r.type);
    if (undo.length && line0) {
      line0._undo = undo;
      db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(line0), 'transactions', String(line0.id), uid);
    }
    const result = { legs, rows, replaced: replaced.map(r => r.transaction.id) };
    if (key) db.prepare('INSERT INTO money_keys (user_id, k, result) VALUES (?,?,?)').run(uid, key, JSON.stringify(result));
    return result;
  });
}
// Undo a transaction: every balance it moved moves back by the same amount, on the same account, never clamped.
function reverseInner(uid, id, b = {}) {
    const t = selectRows(uid, { table: 'transactions', filters: [['id', 'eq', id]], limit: 1 })[0];
    if (!t) fail(404, 'Transaction not found');
    if (t.status === 'undone' || t.status === 'deleted') return { transaction: t, legs: [], repeated: true };
    // Undoing a line dated before the account's snapshot leaves today's balance as seen (the snapshot is the truth).
    // An account removed since has no balance to put back: its part is left out, the rest still goes back.
    const there = (l) => l && MONEY_FIELDS[l.table] && selectRows(uid, { table: l.table, filters: [['id', 'eq', l.id]], limit: 1 })[0];
    const legs = applyLegs(uid, (t._legs || []).filter(there).map(l => ({ ...l, delta: -l.delta })), t);
    // Fields the step changed go back to what they were, unless something changed them again since.
    for (const u of t._undo || []) {
      if (!TABLES.has(u.table) || SERVER_ONLY.has(u.table)) continue;
      const row = selectRows(uid, { table: u.table, filters: [['id', 'eq', u.id]], limit: 1 })[0];
      if (!row) continue;
      let changed = false;
      for (const [k, v] of Object.entries(u.set || {})) {
        if ((MONEY_FIELDS[u.table] || []).includes(k) || JSON.stringify(row[k] ?? null) !== JSON.stringify(v)) continue;
        const was = (u.before || {})[k];
        if (was == null) delete row[k]; else row[k] = was;
        changed = true;
      }
      if (changed) db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify({ ...row, updated_at: now() }), u.table, String(row.id), uid);
    }
    const n = { ...t, status: b.remove ? 'deleted' : 'undone', undone_at: now(), updated_at: now() };
    db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(n), 'transactions', String(id), uid);
    return { transaction: n, legs };
}
const reverse = (uid, id, b) => tx(() => reverseInner(uid, id, b));

// Two categories with one name and one kind are one category (names are unique; see checkCategory). The older one is kept:
// every line, split part and merchant rule of the other is moved to it, then the other is removed. -> how many were merged
// The ledger numbers its rows again when older history is added to it. Each line brought in keeps standing for the same
// rows under their new numbers: its own id, the rows it stands for and the labels kept per row all follow the map.
// Nothing else about a line changes. Every line is written under its new id only after all the old ids are gone,
// so a number that used to mean another row cannot collide.
function rekeyHistory(uid, map) {
  return tx(() => {
    const to = (x) => (Object.prototype.hasOwnProperty.call(map, String(x)) ? String(map[String(x)]) : null);
    const mine = selectRows(uid, { table: 'transactions' }).filter((t) => t.source === 'import' && t.external_id != null);
    const next = [];
    for (const t of mine) {
      const ids = (Array.isArray(t.external_ids) && t.external_ids.length ? t.external_ids : [t.external_id]).map(String);
      if (ids.some((x) => to(x) == null)) throw new Error(`No new number for row ${ids.find((x) => to(x) == null)}`);
      const tail = String(t.id).replace(/^h_.*_([^_]+)$/, '$1');
      const n = { ...t, id: `h_${to(t.external_id)}_${tail}`, external_id: to(t.external_id) };
      if (Array.isArray(t.external_ids) && t.external_ids.length) n.external_ids = ids.map(to);
      if (t.side_labels) n.side_labels = Object.fromEntries(Object.entries(t.side_labels).map(([k, v]) => [to(k) || k, v]));
      next.push([t.id, n]);
    }
    if (new Set(next.map(([, n]) => n.id)).size !== next.length) throw new Error('Two lines would get the same id');
    const moved = next.filter(([old, n]) => String(old) !== n.id || JSON.stringify(n) !== JSON.stringify(mine.find((t) => t.id === old)));
    for (const [old] of moved) db.prepare('DELETE FROM rows WHERE tbl = ? AND id = ? AND user_id = ?').run('transactions', String(old), uid);
    for (const [, n] of moved) db.prepare('INSERT INTO rows (tbl, id, user_id, data) VALUES (?,?,?,?)').run('transactions', n.id, uid, JSON.stringify(n));
    return { lines: mine.length, renumbered: moved.length };
  });
}

// What was learned is worked out again from the lines themselves, one rule per merchant. A merchant's newest line says its
// category. Names that are the same merchant under one category become one rule: "Uniqlo Canada Toronto" and "Uniqlo Canada
// Vancouver" are "Uniqlo Canada". Rules the person set themselves are left as they are.
const WIDE = new Set(['canada', 'canadian', 'the', 'city', 'store', 'shop', 'cafe', 'restaurant', 'pizza', 'great', 'big', 'la', 'le', 'st', 'saint', 'new',
  'toronto', 'ontario', 'royal', 'international', 'global', 'first', 'national', 'super', 'best', 'home', 'air', 'bank', 'payment', 'online', 'www']);
function relearn(uid) {
  const { brandWords, brandName } = require('./reader');
  const off = selectRows(uid, { table: 'settings', filters: [['key', 'eq', 'learn_categories']], limit: 1 })[0];
  if (off && (off.value === false || off.value === 'false')) return 0;
  const by = new Map();
  const lines = selectRows(uid, { table: 'transactions' }).filter((t) => ['expense', 'income', 'refund'].includes(t.type) && t.description && t.status === 'active')
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  for (let t of lines) {
    if (Array.isArray(t.splits) && t.splits.length) { const big = [...t.splits].sort((a, b) => Number(b.amount) - Number(a.amount))[0]; t = { ...t, category_id: big.category_id, category_name: big.category_name }; }
    if (!t.category_id) continue;
    const words = brandWords(t.description), k = words.join('');
    if (k.length < 3) continue;
    const was = by.get(k);
    by.set(k, { words, category_id: String(t.category_id), category_name: t.category_name || null, last_date: t.date,
      uses: was && was.category_id === String(t.category_id) ? was.uses + 1 : 1 });
  }
  // A word that ends the names of many different merchants is a town or a kind of place ("Toronto", "Etobicoke", "Restaurant"),
  // not part of any one merchant's name: it is left off the end. The lines themselves say which words those are.
  const tails = new Map();
  for (const r of by.values()) if (r.words.length > 1) { const w = r.words[r.words.length - 1]; if (!tails.has(w)) tails.set(w, new Set()); tails.get(w).add(r.words[0]); }
  const place = new Set([...tails].filter(([, firsts]) => firsts.size >= 4).map(([w]) => w));
  const all = [];
  for (const r of by.values()) { const words = [...r.words]; while (words.length > 1 && place.has(words[words.length - 1])) words.pop(); all.push({ ...r, words }); }
  const rules = new Map();
  const keep = (r) => {
    const key = r.words.join('').slice(0, 24), was = rules.get(key);
    if (key.length < 3) return;
    const same = was && was.category_id === r.category_id;
    if (!was || same || was.last_date < r.last_date) rules.set(key, { ...r, key, words: was && same && was.words.length < r.words.length ? was.words : r.words,
      uses: r.uses + (same ? was.uses : 0), last_date: was && was.last_date > r.last_date ? was.last_date : r.last_date });
  };
  // Names under one category that start the same are one merchant, named by what they have in common. Where that is only a
  // word many merchants start with ("Pizza", "The"), the next word decides: "Pizza Hut Dundas" joins "Pizza Hut", not "Pizza Nova".
  const fold = (list, depth) => {
    const groups = new Map();
    for (const r of list) { const g = r.words[depth] === undefined ? '' : r.words[depth]; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(r); }
    for (const [g, group] of groups) {
      if (g === '' || group.length < 2) { for (const r of group) keep(r); continue; }
      let common = group[0].words;
      for (const r of group) { let i = 0; while (i < common.length && i < r.words.length && common[i] === r.words[i]) i++; common = common.slice(0, i); }
      if (common.join('').length >= 4 && !(common.length === 1 && WIDE.has(common[0]))) {
        const newest = group.reduce((x, y) => (x.last_date >= y.last_date ? x : y));
        keep({ ...newest, words: common, uses: group.reduce((n, r) => n + r.uses, 0) });
      } else fold(group, depth + 1);
    }
  };
  const cats = new Map();
  for (const r of all) { if (!cats.has(r.category_id)) cats.set(r.category_id, []); cats.get(r.category_id).push(r); }
  for (const list of cats.values()) fold(list, 0);
  // The same name written with and without its spaces, or with more run on behind it ("Strava", "Stravacom"; "Shoppers Drug",
  // "Shoppersdrugmart"): the shorter one is the merchant.
  const keys = [...rules.keys()].sort((x, y) => x.length - y.length);
  for (const k of keys) {
    const r = rules.get(k);
    if (!r) continue;
    const into = keys.find((s) => s.length >= 5 && s.length < k.length && k.startsWith(s) && rules.has(s) && rules.get(s).category_id === r.category_id && !(rules.get(s).words.length === 1 && WIDE.has(s)));
    if (!into) continue;
    const p = rules.get(into);
    rules.set(into, { ...p, uses: p.uses + r.uses, last_date: p.last_date > r.last_date ? p.last_date : r.last_date });
    rules.delete(k);
  }
  const mine = selectRows(uid, { table: 'category_rules' });
  const fixed = new Set(mine.filter((r) => r.source === 'set').map((r) => r.key));
  db.prepare("DELETE FROM rows WHERE tbl = 'category_rules' AND user_id = ? AND coalesce(json_extract(data, '$.source'), '') != 'set'").run(uid);
  const put = db.prepare('INSERT OR REPLACE INTO rows (tbl, id, user_id, data) VALUES (?,?,?,?)');
  let n = 0;
  for (const r of rules.values()) {
    if (fixed.has(r.key)) continue;
    const id = `rule:${uid}:${r.key}`;
    put.run('category_rules', id, uid, JSON.stringify({ id, user_id: uid, key: r.key, merchant: brandName(r.words), category_id: r.category_id, category_name: r.category_name,
      source: 'learned', uses: r.uses, last_date: r.last_date, created_at: now(), updated_at: now() }));
    n++;
  }
  return n;
}

// A category that came with the ledger and now has nothing under it (the ledger renamed or emptied it) is taken away.
// Ones the app starts with and ones the person made are left.
function dropEmptyImported(uid) {
  let n = 0;
  for (const c of selectRows(uid, { table: 'categories' })) {
    if (!/^h_/.test(String(c.id))) continue;
    const used = db.prepare("SELECT count(*) n FROM rows WHERE user_id = ? AND tbl != 'categories' AND instr(data, ?) > 0").get(uid, `"${c.id}"`).n;
    if (used) continue;
    db.prepare("DELETE FROM rows WHERE tbl = 'categories' AND id = ? AND user_id = ?").run(String(c.id), uid);
    n++;
  }
  return n;
}

function mergeTwinCategories(uid) {
  const cats = selectRows(uid, { table: 'categories' }).sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  const keep = new Map(), into = new Map();
  for (const c of cats) {
    const k = `${c.is_income ? 1 : 0}|${String(c.name || '').trim().toLowerCase()}`;
    if (keep.has(k)) into.set(String(c.id), keep.get(k)); else keep.set(k, c);
  }
  if (!into.size) return 0;
  const save = db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?');
  for (const tbl of ['transactions', 'category_rules', 'bills']) for (const r of selectRows(uid, { table: tbl })) {
    let changed = false;
    const to = into.get(String(r.category_id));
    if (to) { r.category_id = to.id; r.category_name = to.name; changed = true; }
    for (const p of Array.isArray(r.splits) ? r.splits : []) { const t = into.get(String(p.category_id)); if (t) { p.category_id = t.id; p.category_name = t.name; changed = true; } }
    if (changed) save.run(JSON.stringify(r), tbl, String(r.id), uid);
  }
  for (const id of into.keys()) db.prepare('DELETE FROM rows WHERE tbl = ? AND id = ? AND user_id = ?').run('categories', id, uid);
  return into.size;
}

// ---------- history from a ledger ----------
// Accounts with the balance each has on a stated day, and every line up to that day (see history.js for the rules).
// Nothing here moves a balance: each account is saved with its stated balance, and its lines are kept as history.
// Running it again with the same file adds nothing: every account, category and line has an id made from the file's own.
// replace: a line already there is written again from the file (a category corrected in the ledger); its id and the day it was
// first saved stay, and nothing else is touched.
function importHistory(uid, file, opts = {}) {
  // What each of the ledger's categories is here already: income when most of its lines are.
  const seenKind = new Map();
  for (const t of selectRows(uid, { table: 'transactions' })) {
    if (t.source !== 'import' || !t.ledger_category || !['income', 'expense', 'refund'].includes(t.type) || (Array.isArray(t.external_ids) && t.external_ids.length > 1)) continue;
    const k = seenKind.get(t.ledger_category) || { inc: 0, not: 0 };
    if (t.type === 'income') k.inc++; else k.not++;
    seenKind.set(t.ledger_category, k);
  }
  // Merchants the person already tracks: a bill from the file never takes one of their keys (it is tied to a merchant later).
  const { mkey: mk } = require('./reader');
  const taken = new Set(selectRows(uid, { table: 'bills', filters: [['status', 'eq', 'active']] }).map((x) => mk(String(x.key || '').replace(/^scan:/, ''))).filter(Boolean));
  const p = require('./history').plan(file, uid, new Map([...seenKind].map(([name, k]) => [name, k.inc > k.not])), taken);
  return tx(() => {
    // A line typed here (or read from a picture) that the ledger matched to its own row for the same purchase (the file's line carries
    // app_line, spec docs/specs/2026-12-03-typed-entry-reconciles-with-bank.md): the two become one line, the ledger's. The typed line is
    // undone, so the money it moved goes back, and is marked merged_into; its note goes onto the ledger's line. Nothing else changes.
    let reconciled = 0;
    // the typed note is kept in typed_note and stays in front of whatever note the ledger sends (ledger-sync.js compares the same way)
    const withTyped = (typed, notes) => (typed ? [typed, notes].filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(' · ') : notes || null);
    for (const l of file.lines || []) {
      if (!l || l.app_line == null) continue;
      const t = selectRows(uid, { table: 'transactions', filters: [['id', 'eq', String(l.app_line)]], limit: 1 })[0];
      if (!t || t.source === 'import' || t.status === 'undone' || t.status === 'deleted') continue;
      const r = p.rows.find((x) => (Array.isArray(x.external_ids) && x.external_ids.length ? x.external_ids : [x.external_id]).map(String).includes(String(l.id)));
      if (!r) continue;
      // the ledger's line must end up here and active: one deleted or undone here stays so, and then the typed line stays too
      const was = selectRows(uid, { table: 'transactions', filters: [['id', 'eq', String(r.id)]], limit: 1 })[0];
      if (was && was.status !== 'active') continue;
      reverseInner(uid, t.id, { remove: true });
      const done = selectRows(uid, { table: 'transactions', filters: [['id', 'eq', String(t.id)]], limit: 1 })[0];
      db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify({ ...done, merged_into: r.id }), 'transactions', String(t.id), uid);
      if (t.notes) { r.typed_note = t.notes; r.notes = withTyped(t.notes, r.notes); }
      if (was && t.notes) db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify({ ...was, typed_note: t.notes, notes: withTyped(t.notes, was.notes) }), 'transactions', String(r.id), uid);
      reconciled++;
    }
    // Lines the ledger took back go in the same step as everything else, so a refused push changes nothing.
    // Only lines brought in from the ledger and not changed here, standing for nothing but withdrawn rows.
    if (opts.gone && opts.gone.size) {
      for (const t of selectRows(uid, { table: 'transactions' })) {
        if (t.source !== 'import' || t.updated_at || t.status !== 'active') continue;
        const ids = (Array.isArray(t.external_ids) && t.external_ids.length ? t.external_ids : [t.external_id]).map(String);
        if (ids.length && ids.every((x) => opts.gone.has(x))) { db.prepare('DELETE FROM rows WHERE tbl = ? AND id = ? AND user_id = ?').run('transactions', String(t.id), uid); opts.withdrawn = (opts.withdrawn || 0) + 1; }
      }
    }
    const has = (tbl, id) => !!db.prepare('SELECT 1 FROM rows WHERE tbl = ? AND id = ?').get(tbl, String(id));
    const put = db.prepare('INSERT INTO rows (tbl, id, user_id, data) VALUES (?,?,?,?)');
    const out = { accounts: 0, filled: 0, assets: 0, bills: 0, bills_changed: 0, pay: 0, replaced: 0, regrouped: 0, kept_shape: 0, skipped: 0, kept_yours: 0, categories: 0, lines: 0, already: 0, rules: 0, kinds: p.counts, problems: p.problems };
    // A category the person already has (the same name and kind) is the one used.
    const mineNow = new Map(selectRows(uid, { table: 'categories' }).map((c) => [`${c.is_income ? 1 : 0}|${String(c.name || '').trim().toLowerCase()}`, c]));
    const use = new Map();
    for (const c of p.categories) {
      const twin = mineNow.get(`${c.is_income ? 1 : 0}|${c.name.trim().toLowerCase()}`);
      if (twin) { if (String(twin.id) !== c.id) use.set(c.id, twin); continue; }
      if (!has('categories', c.id)) { put.run('categories', c.id, uid, JSON.stringify({ ...c, user_id: uid, created_at: now() })); out.categories++; }
    }
    for (const r of p.rows) { const to = use.get(r.category_id); if (to) { r.category_id = to.id; r.category_name = to.name; } }
    for (const a of p.accounts) {
      if (!has(a.table, a.id)) { insertRow(uid, a.table, { ...a.values, created_at: now() }); out.accounts++; continue; }
      // An account already here: what the file knows and the account does not is filled in. Nothing the account has is changed.
      const was = selectRows(uid, { table: a.table, filters: [['id', 'eq', a.id]], limit: 1 })[0];
      const add = {};
      for (const k of ['credit_limit', 'limit_at_least']) if (Number(a.values[k]) > 0 && !(Number(was[k]) > 0)) add[k] = a.values[k];
      // A limit that came from the file follows the file when the file reads a better one; a limit set here by hand stays.
      const fromFile = was.source === 'import' && (was.file_limit == null || Number(was.file_limit) === Number(was.credit_limit));
      if (Number(a.values.credit_limit) > 0 && Number(was.credit_limit) > 0 && Number(a.values.credit_limit) !== Number(was.credit_limit) && fromFile) add.credit_limit = a.values.credit_limit;
      if (Number(a.values.credit_limit) > 0 && fromFile && Number(was.file_limit) !== Number(a.values.credit_limit)) add.file_limit = a.values.credit_limit;
      // Once the file has the real limit, the 'at least' figure it stood in for is dropped.
      if (Number(a.values.credit_limit) > 0 && !(Number(a.values.limit_at_least) > 0) && Number(was.limit_at_least) > 0 && fromFile) add.limit_at_least = null;
      if (a.table === 'credit_cards' && a.values.due_date && (!was.due_date || a.values.due_date > was.due_date)) add.due_date = a.values.due_date;
      if (a.values.loan_type === 'line_of_credit' && was.loan_type === 'loan') add.loan_type = 'line_of_credit';
      // What the file says about put-off interest and about plans paid as bills follows the file, for accounts that came from it.
      if (was.source === 'import' && a.table === 'loans') {
        if ((a.values.deferred_until || null) !== (was.deferred_until || null)) add.deferred_until = a.values.deferred_until || null;
        if (!!a.values.paid_by_bills !== !!was.paid_by_bills) add.paid_by_bills = !!a.values.paid_by_bills;
      }
      // The ledger's rate (any account) fills an empty rate and follows the ledger when it changes, unless the rate was typed here.
      if (Number(a.values.interest_rate) > 0) {
        const mine = was.file_rate != null ? Number(was.interest_rate) !== Number(was.file_rate) : Number(was.interest_rate) > 0 && Number(was.interest_rate) !== Number(a.values.interest_rate) && was.source !== 'import';
        if (!mine && Number(was.interest_rate) !== Number(a.values.interest_rate)) add.interest_rate = a.values.interest_rate;
        if (Number(was.file_rate) !== Number(a.values.interest_rate)) add.file_rate = a.values.interest_rate;
      }
      // Plain facts the ledger reads (read-only here) follow the ledger.
      for (const k of ['limit_source', 'original_balance', 'original_currency', 'rate_date', 'balance_read_date', 'confirmed_date', 'original_principal', 'matures', 'opened']) if (a.values[k] !== undefined && a.values[k] !== was[k]) add[k] = a.values[k];
      // An account whose balance the file keeps without lines (a plan's open instalments, a lender's schedule, a plan statement)
      // follows each newer reading of the file, with its source. A balance set here by hand since the file's last one stays.
      if (was.source === 'import' && a.values.balance_source && !was.archived && !(a.values.archived && !a.values.on_card_id)) {
        // A plan inside a card is billed down here on its due dates; that is not a change by hand, and the ledger's reading after
        // the next statement is the one that counts.
        const onCard = a.values.on_card_id && was.on_card_id;
        const byHand = onCard ? false : was.file_balance != null ? Math.round(Number(was.balance) * 100) !== Math.round(Number(was.file_balance) * 100) || was.balance_as_of !== was.file_balance_as_of
          : !!(was.balance_as_of && was.snapshot_date && was.balance_as_of !== was.snapshot_date);
        const newer = onCard ? a.values.balance_as_of > (was.file_balance_as_of || was.snapshot_date || '') : a.values.balance_as_of > (was.balance_as_of || '');
        if (!byHand && newer) {
          Object.assign(add, { balance: a.values.balance, balance_as_of: a.values.balance_as_of, snapshot_date: a.values.snapshot_date, file_balance: a.values.balance, file_balance_as_of: a.values.balance_as_of });
          if (onCard) Object.assign(add, { next_payment_date: a.values.next_payment_date, ...(Number(a.values.payment_amount) > 0 ? { payment_amount: a.values.payment_amount } : {}) });
        }
        if (a.values.balance_source !== was.balance_source && !byHand && newer) add.balance_source = a.values.balance_source;
      }
      // An account the file keeps with lines follows the file's balance on a newer day: the daily bank files bring its new lines,
      // which the file's balance already holds. It stays as it is here when it was changed here since its last balance from the file
      // (a balance set by hand, or a line entered here after that day), so nothing entered here is lost.
      // On the same day, a reading the bank stated later (its time, balance_read_at) replaces the earlier one; one with no time never does.
      const laterDay = a.values.balance_as_of > (was.balance_as_of || '') && a.values.balance_as_of > (was.snapshot_date || '');
      const laterSameDay = a.values.balance_as_of === was.balance_as_of && !!a.values.balance_read_at && a.values.balance_read_at > (was.file_balance_read_at || '');
      if (was.source === 'import' && !a.values.balance_source && !was.archived && !a.values.archived && !was.on_card_id && a.values.balance != null
        && isDay(a.values.balance_as_of) && (laterDay || laterSameDay)) {
        const setHere = was.file_balance != null ? Math.round(Number(was.balance) * 100) !== Math.round(Number(was.file_balance) * 100) || was.balance_as_of !== was.file_balance_as_of
          : !!(was.balance_as_of && was.snapshot_date && was.balance_as_of !== was.snapshot_date);
        const since = was.snapshot_date || was.balance_as_of || '';
        const ownLine = !setHere && selectRows(uid, { table: 'transactions' }).some((t) => t.source !== 'import' && t.status !== 'undone' && (laterDay ? String(t.date || '').slice(0, 10) > since : String(t.date || '').slice(0, 10) >= since)
          && [t.payment_method_id, t.card_id, t.from_account_id, t.to_account_id, t.account_id, t.loan_id].map(String).includes(String(was.id)));
        if (!setHere && !ownLine) Object.assign(add, { balance: a.values.balance, balance_as_of: a.values.balance_as_of, snapshot_date: a.values.balance_as_of,
          file_balance: a.values.balance, file_balance_as_of: a.values.balance_as_of, balance_read_at: a.values.balance_read_at || null, file_balance_read_at: a.values.balance_read_at || null });
      }
      // An account from the file that the file now says is closed (its money moved elsewhere) is put away here too, at its last
      // balance and date, so it stops counting and stops being asked about. Opening it again stays yours.
      if (was.source === 'import' && a.values.archived && !was.archived && !was.closed_by_file) {
        Object.assign(add, { archived: true, info_off: true, closed_by_file: true, balance: a.values.balance, balance_as_of: a.values.balance_as_of, snapshot_date: a.values.snapshot_date });
        if (a.values.notes) add.notes = a.values.notes;
      }
      // What the file notes about one of its accounts (for a closed one: when it closed and where the money went) follows the file,
      // unless the note was changed here. A closed account takes the file's last day as its closing day.
      if (was.source === 'import' && a.values.notes && a.values.notes !== was.notes && (was.file_notes == null || was.notes === was.file_notes)) {
        add.notes = a.values.notes; add.file_notes = a.values.notes;
      } else if (was.source === 'import' && a.values.notes && was.file_notes == null && was.notes === a.values.notes) add.file_notes = a.values.notes;
      if (was.source === 'import' && was.archived && a.values.archived && a.values.balance_as_of && was.balance_as_of !== a.values.balance_as_of) add.balance_as_of = a.values.balance_as_of;
      // A statement the file has read (its amount, due day and minimum) replaces an older or unread one on the card.
      // The ledger corrects a statement it set itself, back as well as forward; a newer due date read from the person's picture
      // (due_date moved past the ledger's statement_due) is only replaced by a statement at least as new.
      const ledgerOwn = was.statement_due && (!was.due_date || String(was.due_date).slice(0, 10) === String(was.statement_due).slice(0, 10));
      if (a.table === 'credit_cards' && a.values.statement_due && a.values.statement_balance != null && (!was.statement_due || a.values.statement_due > was.statement_due || was.statement_balance == null || (ledgerOwn && a.values.statement_due !== was.statement_due))) {
        for (const k of ['due_date', 'statement_due', 'statement_balance', 'minimum_payment', 'autopay']) if (a.values[k] != null && a.values[k] !== was[k]) add[k] = a.values[k];
      }
      // Whether that statement is paid follows the ledger, for the statement the card is on now (or a newer one). A newer statement
      // the ledger says nothing about clears what was known of the old one, so an old "paid" never silences a new due date.
      const PAID_KEYS = ['statement_status', 'statement_paid', 'statement_left', 'statement_paid_on', 'statement_paid_from'];
      if (a.table === 'credit_cards' && a.values.statement_status && String(a.values.statement_due || '') === String(add.statement_due || was.statement_due || '')) {
        for (const k of PAID_KEYS) if (a.values[k] !== undefined && a.values[k] !== was[k]) add[k] = a.values[k];
      } else if (a.table === 'credit_cards' && add.statement_due && was.statement_status != null) for (const k of PAID_KEYS) add[k] = null;
      if (a.table === 'credit_cards' && 'next_estimate' in a.values && JSON.stringify(a.values.next_estimate) !== JSON.stringify(was.next_estimate ?? null)) add.next_estimate = a.values.next_estimate;
      // The India marker and the estimate flag follow the file (they are not edited by hand).
      for (const k of ['region', 'home_currency', 'balance_estimated', 'balance_note', 'estimated_balance', 'pending_from_email']) if (a.values[k] !== undefined && a.values[k] !== was[k]) add[k] = a.values[k];
      // An estimated balance (converted at a day's rate) is the file's own figure, never typed here: a corrected figure for the
      // same day (the rate settled to the close) replaces the earlier one.
      if (was.source === 'import' && a.values.balance_estimated === true && a.values.balance != null && a.values.balance_as_of && a.values.balance_as_of === was.balance_as_of
        && Math.round(Number(a.values.balance) * 100) !== Math.round(Number(was.balance) * 100)) Object.assign(add, { balance: a.values.balance, ...(was.file_balance != null ? { file_balance: a.values.balance } : {}) });
      // The file no longer reckoning an estimate clears it here.
      for (const k of ['estimated_balance', 'pending_from_email']) if (a.values[k] === undefined && was.source === 'import' && was[k] != null) add[k] = null;
      if (a.table === 'loans' && a.values.ledger_dues && JSON.stringify(a.values.ledger_dues) !== JSON.stringify(was.ledger_dues || null)) add.ledger_dues = a.values.ledger_dues;
      if (Object.keys(add).length) { updateRows(uid, a.table, [['id', 'eq', a.id]], add); out.filled++; }
    }
    // Tax room the ledger keeps (TFSA, RRSP, FHSA): its newest figure for each plan fills the room cards. A figure entered here
    // by hand or from a picture stays while it is as new or newer than the ledger's.
    if (Array.isArray(file.room)) {
      const newest = {};
      for (const e of file.room.slice(0, 60)) {
        const kind = String((e && e.plan) || '').toUpperCase();
        if (!['TFSA', 'RRSP', 'FHSA'].includes(kind) || !isDay(e.as_of) || e.as_of > today() || !Number.isFinite(Number(e.room))) continue;
        if (!newest[kind] || e.as_of > newest[kind].as_of) newest[kind] = e;
      }
      const row = selectRows(uid, { table: 'settings', filters: [['key', 'eq', 'tax_room']], limit: 1 })[0];
      const value = { ...((row && row.value) || {}) };
      let changed = false;
      for (const [kind, e] of Object.entries(newest)) {
        const had = value[kind];
        const mine = had && had.source !== 'ledger' && isDay(had.as_of) && had.as_of >= e.as_of;
        const next = { room: Math.round(Number(e.room) * 100) / 100, as_of: e.as_of, source: 'ledger', from: String(e.source || '').slice(0, 120),
          ...(e.note ? { note: String(e.note).slice(0, 300) } : {}), ...(kind === 'FHSA' && had && had.used != null ? { used: had.used } : {}) };
        if (!mine && JSON.stringify(had) !== JSON.stringify(next)) { value[kind] = next; changed = true; }
      }
      if (changed) { if (row) updateRows(uid, 'settings', [['id', 'eq', row.id]], { value }); else insertRow(uid, 'settings', { key: 'tax_room', value }); }
    }
    // What each investment account holds, from the ledger: it replaces a list only when the owner's own list (typed in or read from a
    // picture) is older than the ledger's day. The account's value follows the list.
    const holdingsDay = String(file.holdings_as_of || '').slice(0, 10);
    if (Array.isArray(file.holdings) && isDay(holdingsDay)) {
      const byKey = new Map();
      for (const h of file.holdings.slice(0, 2000)) {
        if (!h || !h.account || !Number.isFinite(Number(h.units))) continue;
        if (!byKey.has(String(h.account))) byKey.set(String(h.account), []);
        byKey.get(String(h.account)).push(h);
      }
      for (const r of selectRows(uid, { table: 'investments' })) {
        const list = byKey.get(String(r.external_key || ''));
        if (!list) continue;
        const had = Array.isArray(r.holdings) && r.holdings.length;
        const mine = had && r.holdings_source !== 'ledger' && String(r.holdings_as_of || '').slice(0, 10) >= holdingsDay;
        if (mine) continue;
        const money = (v) => Math.round((Number(v) || 0) * 100) / 100;
        const mapped = list.slice(0, 200).map((h) => ({ shown: String(h.symbol || h.name || '').slice(0, 40), symbol: h.symbol ? String(h.symbol).slice(0, 20) : null, name: String(h.name || h.symbol || '').slice(0, 120),
          units: Number(h.units), price: Number.isFinite(Number(h.price)) ? Number(h.price) : null, currency: /^[A-Z]{3}$/.test(h.currency) ? h.currency : null,
          value: money(h.value_cad), cost: h.cost_cad == null ? null : money(h.cost_cad), at: h.price_time || null, live: false, stale: !!h.stale, source: 'ledger' }));
        const balance = money(mapped.reduce((t, h) => t + h.value, 0) + (Number(r.cash) || 0));
        if (JSON.stringify(r.holdings) === JSON.stringify(mapped) && r.holdings_source === 'ledger' && r.holdings_as_of === holdingsDay) continue;
        stamp(uid, 'investments', { ...r, holdings: mapped, holdings_source: 'ledger', holdings_as_of: holdingsDay, balance }, 'balance', holdingsDay);
        out.holdings = (out.holdings || 0) + 1;
      }
    }
    // Tax years from the ledger (2021 on): a field the owner entered stays; a field the ledger filled follows the ledger.
    // ledger_fields names what the ledger set on a row.
    if (Array.isArray(file.tax_years)) {
      const MAP = { total_income: 'total_income', employment: 'employment_income', taxable: 'taxable_income', refund: 'refund', rrsp_ded: 'rrsp_deducted',
        status: 'filing_status', employer: 'employer', tax_payable: 'tax_payable', tax_deducted: 'tax_deducted', fhsa_ded: 'fhsa_deducted', rpp: 'rpp', rent_paid: 'rent_paid', notes: 'notes',
        rrsp_deduction_claimed: 'rrsp_deducted', balance_owing: 'balance_owing', next_year_rrsp_limit: 'rrsp_limit_next', unused_rrsp_contributions: 'unused_rrsp', net_income: 'net_income', pension_adjustment: 'pension_adjustment',
        tuition_carried_forward: 'tuition_carry', rpp_deduction: 'rpp_deduction' };
      for (const e of file.tax_years.slice(0, 30)) {
        const year = Number(e && e.year);
        if (!Number.isInteger(year) || year < 2000 || year > 2100) continue;
        const vals = {};
        for (const [from, to] of Object.entries(MAP)) {
          const v = e[from];
          if (v == null || v === '') continue;
          vals[to] = typeof v === 'number' ? (Number.isFinite(v) ? Math.round(v * 100) / 100 : undefined) : String(v).slice(0, 600);
          if (vals[to] === undefined) delete vals[to];
        }
        if (e.investments && typeof e.investments === 'object') {
          const inv = {};
          for (const k of ['gains', 'losses', 'denied', 'dividends', 'withheld', 'net', 'taxable', 'loss_left']) if (Number.isFinite(Number(e.investments[k])) && e.investments[k] != null) inv[k] = Math.round(Number(e.investments[k]) * 100) / 100;
          vals.investments = inv;
        }
        const row = selectRows(uid, { table: 'tax_years', filters: [['year', 'eq', year]], limit: 1 })[0] || selectRows(uid, { table: 'tax_years' }).find((x) => Number(x.year) === year);
        if (!row) { insertRow(uid, 'tax_years', { year, ...vals, source: 'ledger', ledger_fields: Object.keys(vals), created_at: now() }); out.tax_years = (out.tax_years || 0) + 1; continue; }
        const mineFields = new Set(Array.isArray(row.ledger_fields) ? row.ledger_fields : (row.source === 'ledger' ? Object.keys(vals) : []));
        const add = {};
        for (const [k, v] of Object.entries(vals)) {
          const empty = row[k] == null || row[k] === '';
          if ((empty || mineFields.has(k)) && JSON.stringify(row[k]) !== JSON.stringify(v)) add[k] = v;
        }
        const lf = [...new Set([...(Array.isArray(row.ledger_fields) ? row.ledger_fields : []), ...Object.keys(add)])];
        if (Object.keys(add).length) { updateRows(uid, 'tax_years', [['id', 'eq', row.id]], { ...add, ledger_fields: lf }); out.tax_years = (out.tax_years || 0) + 1; }
      }
    }
    // Facts the ledger knows about an account (rates, limits, reward balances) and the credit score. The newest date wins; a value
    // the owner typed since (it differs from the last ledger value, and its own date is not older than the fact) stays.
    // What the app has no field for is kept on the row under ledger_facts.
    if (Array.isArray(file.facts)) {
      const FACT_MAP = {
        credit_cards: { purchase_rate: 'interest_rate', cash_advance_rate: 'cash_rate', balance_transfer_rate: 'balance_transfer_rate', points_balance: 'points_balance', cash_back_balance: 'cash_back_balance', credit_limit: 'credit_limit' },
        bank_accounts: { overdraft_limit: 'overdraft_limit', overdraft_rate: 'overdraft_rate', overdraft_use_fee: 'overdraft_use_fee' },
        loans: { credit_limit: 'credit_limit', rate: 'interest_rate' },
      };
      const tables = ['credit_cards', 'bank_accounts', 'loans', 'investments'];
      const rowsBy = {};
      for (const t of tables) rowsBy[t] = selectRows(uid, { table: t });
      const same = (a, b) => a === b || (Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && a !== '' && b !== '' && a != null && b != null && Number(a) === Number(b));
      const touched = new Map();
      const sorted = file.facts.slice(0, 500).filter((e) => e && e.account && e.field && e.value != null && e.value !== '' && isDay(String(e.date || '').slice(0, 10))).sort((a, b) => String(a.date).localeCompare(String(b.date)));
      for (const e of sorted) {
        const date = String(e.date).slice(0, 10), field = String(e.field).slice(0, 60);
        if (e.account === 'credit') {
          if (field !== 'credit_score' || !Number.isFinite(Number(e.value)) || Number(e.value) < 200 || Number(e.value) > 950) continue;
          const text = `${e.bureau || ''} ${e.note || ''}`;
          const bureau = ['Equifax', 'TransUnion', 'Experian'].find((b) => text.toLowerCase().includes(b.toLowerCase())) || 'Ledger';
          const dup = selectRows(uid, { table: 'credit_scores' }).some((x) => x.bureau === bureau && x.date === date);
          if (!dup) { insertRow(uid, 'credit_scores', { bureau, score: Math.round(Number(e.value)), date, note: e.note ? String(e.note).slice(0, 120) : null, source: 'ledger', created_at: now() }); out.facts = (out.facts || 0) + 1; }
          continue;
        }
        let tbl = null, row = null;
        for (const t of tables) { const r = rowsBy[t].find((x) => String(x.external_key || '') === String(e.account)); if (r) { tbl = t; row = touched.get(`${t}:${r.id}`) || r; break; } }
        if (!row) continue;
        const app = (FACT_MAP[tbl] || {})[field];
        const v = { value: e.value, unit: e.unit == null ? null : String(e.unit).slice(0, 12), source: String(e.source || '').slice(0, 160), date, ...(e.note ? { note: String(e.note).slice(0, 300) } : {}) };
        const next = { ...row };
        if (!app) {
          const had = (row.ledger_facts || {})[field];
          if (had && String(had.date) > date) continue;
          next.ledger_facts = { ...(row.ledger_facts || {}), [field]: v };
        } else {
          const num = Number(e.value);
          if (!Number.isFinite(num)) continue;
          const dates = row.fact_dates || {}, vals = row.fact_values || {};
          if (dates[app] && dates[app] > date) continue;
          const cur = row[app];
          const last = vals[app] !== undefined ? vals[app] : (app === 'interest_rate' && row.file_rate != null ? row.file_rate : undefined);
          const typedAt = (row.field_updated || {})[app];
          const owner = cur != null && cur !== '' && Number(cur) !== 0 && !same(cur, num) && !(last !== undefined && same(cur, last)) && (!typedAt || String(typedAt).slice(0, 10) >= date);
          next.fact_dates = { ...dates, [app]: date }; next.fact_values = { ...vals, [app]: num };
          if (!owner) next[app] = num;
        }
        // A bank account the ledger says has an overdraft (its sentence or a stated limit) allows one, unless the owner turned it off here.
        if (tbl === 'bank_accounts' && (field === 'overdraft' || field === 'overdraft_limit') && !next.allows_overdraft && !(next.field_updated || {}).allows_overdraft) next.allows_overdraft = true;
        if (JSON.stringify(next) === JSON.stringify(row)) continue;
        touched.set(`${tbl}:${row.id}`, next);
      }
      for (const [k, n] of touched) {
        const [t] = k.split(':');
        db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(n), t, String(n.id), uid);
        out.facts = (out.facts || 0) + 1;
      }
    }
    for (const a of p.assets) if (!has('assets', a.id)) { insertRow(uid, 'assets', { ...a, created_at: now() }); out.assets++; }
    // What the ledger asks: each question follows the file's wording and keeps the answer given here; one the file no longer
    // asks has been taken in (or is settled) and goes.
    if (Array.isArray(file.questions)) {
      const asked = new Set();
      for (const q of file.questions.slice(0, 200)) {
        if (!q || !q.id || !q.title) continue;
        const id = String(q.id).slice(0, 80); asked.add(id);
        const v = { id, kind: String(q.kind || ''), title: String(q.title).slice(0, 200), text: String(q.text || '').slice(0, 600), money: Number(q.money) || 0,
          options: (Array.isArray(q.options) ? q.options : []).map((o) => String(o).slice(0, 60)).slice(0, 8), free: q.free ? String(q.free).slice(0, 80) : null };
        const was = selectRows(uid, { table: 'ledger_questions', filters: [['id', 'eq', id]], limit: 1 })[0];
        if (!was) { insertRow(uid, 'ledger_questions', { ...v, answer: null, created_at: now() }); out.questions = (out.questions || 0) + 1; continue; }
        const next = { ...was, ...v };
        if (JSON.stringify(next) !== JSON.stringify(was)) db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(next), 'ledger_questions', id, uid);
      }
      for (const q of selectRows(uid, { table: 'ledger_questions' })) if (!asked.has(String(q.id))) db.prepare('DELETE FROM rows WHERE tbl = ? AND id = ? AND user_id = ?').run('ledger_questions', String(q.id), uid);
    }
    // A bill brought in earlier and not changed by the person since follows the file: its amount, day and note, or its end.
    const asBrought = (id) => { const b = selectRows(uid, { table: 'bills', filters: [['id', 'eq', id]], limit: 1 })[0]; return b && b.source === 'import' && (!b.updated_at || b.updated_at === b.created_at) ? b : null; };
    const keepBill = (b) => db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(b), 'bills', String(b.id), uid);
    for (const b of p.bills) {
      if (!has('bills', b.id)) { insertRow(uid, 'bills', { ...b, created_at: now() }); out.bills++; continue; }
      // What the ledger saw of its due dates is a fact, not a setting: it follows the ledger even when the person changed the bill.
      const cur = selectRows(uid, { table: 'bills', filters: [['id', 'eq', b.id]], limit: 1 })[0];
      if (cur && b.ledger_dues && JSON.stringify(cur.ledger_dues || null) !== JSON.stringify(b.ledger_dues)) { keepBill({ ...cur, ledger_dues: b.ledger_dues }); out.bills_changed++; }
      // Whether nothing is required (a planned amount) is also the ledger's fact.
      if (cur && !!cur.planned !== !!b.planned) { keepBill({ ...selectRows(uid, { table: 'bills', filters: [['id', 'eq', b.id]], limit: 1 })[0], planned: !!b.planned }); out.bills_changed++; }
      const was = opts.replace && asBrought(b.id);
      if (!was || was.status !== 'active') continue;
      const next = { ...was, name: b.name, amount: b.amount, frequency: b.frequency, next_date: b.next_date, remind: b.remind, notes: b.notes, ...(b.ledger_dues ? { ledger_dues: b.ledger_dues } : {}),
        ...(b.end_date || was.end_date ? { end_date: b.end_date || null } : {}), ...(b.loan_id ? { loan_id: b.loan_id } : {}),
        ...(b.payment_method ? { payment_method: b.payment_method, payment_method_id: b.payment_method_id, payment_method_name: b.payment_method_name } : {}) };
      if (JSON.stringify(next) !== JSON.stringify(was)) { keepBill(next); out.bills_changed++; }
    }
    for (const id of p.ended) { const was = asBrought(id); if (was && was.status === 'active') { keepBill({ ...was, status: 'ignored', remind: false }); out.bills_changed++; } }
    // A bill brought in without a merchant is tied to one when its purchases are here: the merchant whose name holds the bill's,
    // or, failing that, the only merchant charged the bill's amount three times or more in the last 200 days.
    {
      const { mkey } = require('./reader');
      const all = selectRows(uid, { table: 'transactions' }).filter((t) => t.type === 'expense' && t.status === 'active');
      const newest = all.reduce((d, t) => (t.date > d ? t.date : d), '');
      const since = newest ? new Date(Date.parse(newest) - 200 * 864e5).toISOString().slice(0, 10) : '';
      const recent = all.filter((t) => t.date >= since);
      for (const b of selectRows(uid, { table: 'bills' })) {
        if (b.status !== 'active' || b.source !== 'import') continue;
        // Purchases count for a bill only on the account the bill is paid from. A bill tied to a merchant that was never
        // charged there (another merchant with the same amount) is untied and looked at again.
        const mine = b.payment_method_id ? recent.filter((t) => String(t.payment_method_id) === String(b.payment_method_id)) : recent;
        if (!String(b.key || '').startsWith('import:')) {
          if (!b.payment_method_id || mine.some((t) => mkey(t.description) === b.key)) continue;
          b.key = `import:${String(b.id).replace(/^h_/, '').replace(/_[^_]+$/, '')}`;
          db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(b), 'bills', String(b.id), uid);
          out.bills_untied = (out.bills_untied || 0) + 1;
        }
        const want = mkey(String(b.name).split('(')[0]).slice(0, 12), byName = new Map(), byAmount = new Map();
        for (const t of mine) {
          const k = mkey(t.description);
          if (k.length < 4) continue;
          if (want.length >= 6 && k.includes(want)) byName.set(k, (byName.get(k) || 0) + 1);
          if (Math.abs(cents(t.amount) - cents(b.amount)) <= Math.max(1, cents(b.amount) * 0.01)) byAmount.set(k, (byAmount.get(k) || 0) + 1);
        }
        const steady = [...byAmount].filter(([, n]) => n >= 3);
        const pick = [...byName].sort((x, y) => y[1] - x[1])[0] || (steady.length === 1 ? steady[0] : null);
        if (!pick || selectRows(uid, { table: 'bills', filters: [['key', 'eq', pick[0]], ['status', 'eq', 'active']] }).length) continue;
        db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify({ ...b, key: pick[0] }), 'bills', String(b.id), uid);
        out.bills_tied = (out.bills_tied || 0) + 1;
      }
    }
    for (const s of p.pay) if (!has('income_schedules', s.id)) { insertRow(uid, 'income_schedules', { ...s, created_at: now(), updated_at: now() }); out.pay++; }
    // Which line each of the ledger's rows ended up in, for lines made from more than one row.
    let sideMap = null;
    const sides = () => { if (!sideMap) { sideMap = new Map(); for (const t of selectRows(uid, { table: 'transactions' })) for (const x of Array.isArray(t.external_ids) ? t.external_ids : []) sideMap.set(String(x), t.id); } return sideMap; };
    // What the ledger now says about one of a line's rows: its category label there and its own words. Amounts, accounts and kind stay.
    const relabel = (was, r) => {
      const n = { ...was, side_labels: { ...(was.side_labels || {}), [String(r.external_id)]: r.ledger_category || null } };
      if (String(was.external_id) === String(r.external_id)) n.ledger_category = r.ledger_category || null;
      const said = [r.description, r.notes].filter((s) => s && !['An account not in the app'].includes(s));
      n.texts = [...new Set([...(Array.isArray(was.texts) ? was.texts : [was.notes || was.description]), ...said].filter(Boolean))].slice(0, 8);
      db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(n), 'transactions', String(was.id), uid);
    };
    // A correction can change which rows belong together: two lines become one payment, or a pair is split and paired anew.
    // When every row of the lines involved is in the file and none of those lines was changed here, they are taken out and
    // the rows are kept again the way the file now pairs them. Otherwise the lines keep their shape.
    const fresh = new Set();
    if (opts.replace) {
      const idsOf = (t) => (Array.isArray(t.external_ids) && t.external_ids.length ? t.external_ids : [t.external_id]).map(String);
      const same = (a, b) => [...a].sort().join() === [...b].sort().join();
      const lineOf = new Map(), planned = new Map(), done = new Set();
      for (const t of selectRows(uid, { table: 'transactions' })) if (t.source === 'import') for (const x of idsOf(t)) lineOf.set(x, t);
      for (const r of p.rows) for (const x of idsOf(r)) planned.set(x, r);
      for (const r of p.rows) {
        if (done.has(r.id)) continue;
        const now_ = new Set([r]), old = new Set(), seen = new Set(), queue = [...idsOf(r)];
        let whole = true;
        while (queue.length) {
          const x = queue.pop();
          if (seen.has(x)) continue;
          seen.add(x);
          const t = lineOf.get(x), n = planned.get(x);
          if (t && !old.has(t)) { old.add(t); queue.push(...idsOf(t)); }
          // a row the ledger withdrew (a guessed side it corrected) is accounted for: the line is rebuilt the way the file pairs it now
          if (!n) whole = whole && !!(opts.gone && opts.gone.has(x)); else if (!now_.has(n)) { now_.add(n); queue.push(...idsOf(n)); }
        }
        for (const n of now_) done.add(n.id);
        if (old.size === now_.size && [...now_].every((n) => { const t = lineOf.get(idsOf(n)[0]); return t && t.id === n.id && same(idsOf(t), idsOf(n)); })) continue;
        if (!whole || !old.size || [...old].some((t) => t.updated_at || t.status !== 'active')) { out.kept_shape += now_.size; continue; }
        for (const t of old) db.prepare('DELETE FROM rows WHERE tbl = ? AND id = ? AND user_id = ?').run('transactions', String(t.id), uid);
        for (const n of now_) fresh.add(n.id);
      }
    }
    let heldRows = null;
    const held = () => { if (!heldRows) { heldRows = new Set(); for (const t of selectRows(uid, { table: 'transactions' })) if (t.source === 'import') for (const x of Array.isArray(t.external_ids) && t.external_ids.length ? t.external_ids : [t.external_id]) heldRows.add(String(x)); } return heldRows; };
    for (const r of p.rows) {
      if (fresh.has(r.id)) {
        put.run('transactions', r.id, uid, JSON.stringify({ ...r, user_id: uid }));
        out.regrouped++;
      } else if (has('transactions', r.id)) {
        if (!opts.replace) { out.already++; continue; }
        const was = selectRows(uid, { table: 'transactions', filters: [['id', 'eq', r.id]], limit: 1 })[0];
        // Only a line as it was brought in is rewritten: one the person has changed or undone since is left as they made it.
        if (!was || was.source !== 'import' || was.updated_at || was.status !== 'active') { out.kept_yours++; continue; }
        // A line made from two or more of the ledger's rows keeps its shape: the correction only changes what is kept about that row.
        if (Array.isArray(was.external_ids) && was.external_ids.length > 1 && !(Array.isArray(r.external_ids) && r.external_ids.length > 1)) { relabel(was, r); out.replaced++; continue; }
        // a typed note this line took over stays (r carries it already when it was taken over in this same push)
        const keep = !r.typed_note && was.typed_note ? { typed_note: was.typed_note, notes: withTyped(was.typed_note, r.notes) } : {};
        db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify({ ...r, ...keep, user_id: uid, created_at: was.created_at }), 'transactions', r.id, uid);
        out.replaced++;
      } else if (opts.replace) {
        // A correction is for a line that is here: it never adds one. The other side of a movement between two accounts is
        // found on the line it belongs to.
        const home = sides().get(String(r.external_id));
        const was = home && selectRows(uid, { table: 'transactions', filters: [['id', 'eq', home]], limit: 1 })[0];
        if (was && was.source === 'import' && !was.updated_at && was.status === 'active') { relabel(was, r); out.replaced++; } else if (was) out.kept_yours++;
        // A row the ledger sends that is on no line here at all, not even one changed or undone, is new: the push from the
        // ledger brings it in. A correction from a file never does.
        else if (opts.addNew && !(Array.isArray(r.external_ids) ? r.external_ids : [r.external_id]).some((x) => held().has(String(x)) || sides().has(String(x)))) { put.run('transactions', r.id, uid, JSON.stringify({ ...r, user_id: uid })); out.lines++; }
        else out.skipped++;
        continue;
      } else {
        // A row that is already here as part of another line (paired since) is not brought in a second time.
        if ((Array.isArray(r.external_ids) ? r.external_ids : [r.external_id]).some((x) => held().has(String(x)))) { out.already++; continue; }
        put.run('transactions', r.id, uid, JSON.stringify({ ...r, user_id: uid }));
        out.lines++;
      }
    }
    out.reconciled = reconciled;
    out.merged = mergeTwinCategories(uid);
    // What each merchant's category is follows the lines as they now are.
    const before = selectRows(uid, { table: 'category_rules' }).length;
    out.rules = Math.abs(relearn(uid) - before);
    out.emptied = dropEmptyImported(uid);
    return out;
  });
}

// ---------- what another program of yours may read ----------
// Accounts and lines, read only, for a ledger you keep elsewhere. It answers only to the key kept in the file
// export.key beside the database (never in the code or the log), and only for the person named in export.user.
// Each line says which accounts it moved and by how much, signed as that account's own statement would show it
// (above zero is money into the account; a purchase on a card is below zero).
const exportFile = (name) => path.join(path.dirname(process.env.DB_PATH || path.join(__dirname, 'finance.db')), name);
// Who the key in the request stands for. Anything else is refused.
function exportUser(req) {
  let key = '', who = '';
  try { key = fs.readFileSync(exportFile('export.key'), 'utf8').trim(); who = fs.readFileSync(exportFile('export.user'), 'utf8').trim(); } catch { fail(404, 'Not found'); }
  const given = String(req.headers['x-export-key'] || '');
  const a = crypto.createHash('sha256').update(given).digest(), b = crypto.createHash('sha256').update(key).digest();
  if (key.length < 32 || !crypto.timingSafeEqual(a, b)) fail(401, 'Not allowed');
  const u = db.prepare('SELECT id FROM users WHERE lower(email) = lower(?)').get(who);
  if (!u) fail(404, 'Not found');
  return u.id;
}
const exportFor = (req, since) => exportData(exportUser(req), since);
function exportData(uid, since) {
  const accounts = [], byId = new Map();
  for (const table of Object.keys(MONEY_FIELDS)) for (const r of selectRows(uid, { table })) {
    const owes = table === 'credit_cards' || table === 'loans';
    const acct = { id: r.id, key: r.external_key || null, table, name: r.name, institution: r.institution || null, last4: r.last4 || null, balance: Number(r.balance) || 0, owed: owes, credit_limit: Number(r.credit_limit) > 0 ? Number(r.credit_limit) : null, limit_at_least: Number(r.limit_at_least) > 0 ? Number(r.limit_at_least) : null,
      balance_as_of: r.balance_as_of || null, ...(r.file_balance_read_at ? { file_balance_read_at: r.file_balance_read_at } : {}), archived: !!r.archived, updated_at: r.updated_at || r.created_at || null };
    accounts.push(acct); byId.set(`${table}:${r.id}`, acct);
  }
  const from = since && !Number.isNaN(Date.parse(since)) ? new Date(since).toISOString() : '';
  const lines = [];
  for (const t of selectRows(uid, { table: 'transactions' })) {
    const changed = t.updated_at || t.created_at || '';
    const fresh = t.source !== 'import' || t.updated_at;
    if (from && !(fresh && changed >= from)) continue;
    const moves = [...(t._legs || []).map((l) => ({ ...l, amount: l.delta })), ...(t.history_only || [])].map((l) => {
      const acct = byId.get(`${l.table}:${l.id}`);
      return acct ? { account_id: acct.id, account_key: acct.key, account: acct.name, amount: fromCents((acct.owed ? -1 : 1) * cents(l.amount)) } : null;
    }).filter((m) => m && m.amount);
    lines.push({ id: t.id, external_id: t.external_id || null, external_ids: Array.isArray(t.external_ids) ? t.external_ids : t.external_id ? [t.external_id] : [], side_labels: t.side_labels || null, notes: t.notes || null, typed_note: t.typed_note || null, type: t.type, date: String(t.date || '').slice(0, 10), amount: Number(t.amount) || 0, currency: t.currency || 'CAD', description: t.description || '',
      category: t.category_name || null, ledger_category: t.ledger_category || null, moves, pending: t.pending === true, undone: t.status === 'undone' || t.status === 'deleted',
      source: t.source === 'import' ? 'import' : t.from_screenshot ? 'picture' : 'typed', created_at: t.created_at || null, updated_at: t.updated_at || null,
      user_set: t.user_set || null, edited_from: t.edited_from || null, counts_on: t.counts_on || null, refund_of: t.refund_of ?? null });
  }
  // the person's answers to the ledger's questions
  const answers = selectRows(uid, { table: 'ledger_questions' }).filter((q) => q.answer != null && String(q.answer).trim())
    .map((q) => ({ id: q.id, kind: q.kind, title: q.title, answer: String(q.answer).trim().slice(0, 300), answered_at: q.answered_at || null }));
  return { as_of: now(), since: from || null, accounts, lines, answers };
}

// ---------- the ledger sends its file ----------
// POST /api/ledger-changes with the same key: the body is the ledger's whole file. The app finds what it holds
// differently, keeps a copy of the database, corrects those lines by the rules a correction always follows (a line
// changed here stays as the person made it), then checks itself against the file and says how it came out.
// When very many rows differ the ledger has given its rows new numbers: nothing is changed.
const PUSH_MOST = 1500;
const PUSH_RENUMBER = 25;
function keepCopy() {
  const dir = exportFile('ledger-push-copies');
  fs.mkdirSync(dir, { recursive: true });
  const name = path.join(dir, `finance.db.${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}`);
  if (!fs.existsSync(name)) db.exec(`VACUUM INTO '${name.replace(/'/g, "''")}'`);
  // Kept by age, so frequent syncs never push out the older restore points: the last 10, the last of each of the last 14 days,
  // and the last of each of the last 13 weeks (about 3 months).
  const all = fs.readdirSync(dir).filter((f) => f.startsWith('finance.db.')).sort();
  for (const f of all.filter((f) => !keepCopies(all).has(f))) fs.rmSync(path.join(dir, f), { force: true });
}
function keepCopies(names, nowMs = Date.now()) {
  const keep = new Set(names.slice(-10));
  const stamp = (f) => { const d = f.slice('finance.db.'.length); return Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +d.slice(8, 10), +d.slice(10, 12)); };
  const lastOf = new Map();
  for (const f of names) {
    const t = stamp(f); if (!Number.isFinite(t)) continue;
    const age = (nowMs - t) / 864e5;
    if (age <= 14) lastOf.set(`d${Math.floor(t / 864e5)}`, f);
    if (age <= 91) lastOf.set(`w${Math.floor(t / (7 * 864e5))}`, f);
  }
  for (const f of lastOf.values()) keep.add(f);
  return keep;
}
function ledgerPush(req, b) {
  const uid = exportUser(req);
  if (!Array.isArray(b.accounts) || !Array.isArray(b.lines) || !b.lines.length || !b.accounts.length) fail(400, 'That is not a ledger file.');
  const batch = String(req.headers['x-batch'] || b.batch || '').replace(/[^\w-]/g, '').slice(0, 64) || null;
  const here = exportData(uid);
  const file = require('./ledger-sync').differing(b, here);
  const differed = file.lines.length;
  if (differed > PUSH_MOST) fail(409, `row ids shifted: ${differed} rows differ, nothing was changed`);
  // Rows renumbered: many lines here stand for rows the file no longer has (and are not withdrawn) while the file brings rows
  // this app has never seen. That is the ledger giving its rows new numbers (2026-12-03: 165 rows doubled), not new activity:
  // nothing is changed, and the ledger is told.
  {
    const fileIds = new Set(b.lines.map((l) => String(l.id)));
    const out_ = new Set((Array.isArray(b.withdrawn) ? b.withdrawn : []).map(String));
    const heldIds = new Set();
    let lost = 0;
    for (const l of here.lines || []) {
      if (l.source !== 'import') continue;
      const ids = (Array.isArray(l.external_ids) && l.external_ids.length ? l.external_ids : [l.external_id]).filter((x) => x != null).map(String);
      ids.forEach((x) => heldIds.add(x));
      if (ids.length && ids.every((x) => !fileIds.has(x) && !out_.has(x))) lost++;
    }
    const fresh = b.lines.filter((l) => !heldIds.has(String(l.id))).length;
    if (lost >= PUSH_RENUMBER && fresh >= PUSH_RENUMBER) fail(409, `rows renumbered: ${lost} lines here stand for rows the file no longer has, and the file brings ${fresh} rows not seen here; nothing was changed`);
  }
  // What would be left out is found before anything is written.
  const refused = require('./history').plan(file, uid).problems.map((p) => ({ external_id: (String(p).match(/^Line (\S+) left out/) || [])[1] || null, reason: String(p).slice(0, 200) }));
  keepCopy();
  // Purchases first read from email that the ledger has taken back (the statement never showed them) leave the app too: only lines
  // brought in from the ledger and not changed here, standing for nothing but such rows, and never a row the file still has.
  const keep = new Set(b.lines.map((l) => String(l.id)));
  const gone = new Set((Array.isArray(b.withdrawn) ? b.withdrawn : []).slice(0, 500).map(String).filter((x) => !keep.has(x)));
  // The withdrawn lines are taken out inside the same step as the new rows: a refused push leaves everything as it was.
  const opts = { replace: true, addNew: true, gone };
  const out = importHistory(uid, file, opts);
  const withdrawn = opts.withdrawn || 0;
  tx(() => { mergeTwinCategories(uid); relearn(uid); dropEmptyImported(uid); });
  const check = require('./ledger-check').check(b, exportData(uid));
  if (process.env.NODE_ENV !== 'test') console.log(`ledger push batch=${batch || '-'} differed=${differed} ok=${check.ok}`);
  return { batch, differed, withdrawn, applied: (out.replaced || 0) + (out.regrouped || 0) + (out.lines || 0), reconciled: out.reconciled || 0, regrouped: out.regrouped || 0, kept_yours: (out.kept_yours || 0) + (out.kept_shape || 0), refused,
    check: { ok: check.ok, differences: check.differences, ...(check.behind ? { behind: check.behind } : {}), ledger_rows: check.ledger_rows, lines: check.lines, added_since: check.added_since, changed_since: check.changed_since } };
}

// ---------- lines on the wrong account ----------
// body: { moves: [{ id, from: 'bank_account:ID' }], to: 'bank_account:ID' }, all or nothing.
// Each line's part on one account goes to another of the same kind (bank to bank, card to card). What the line did to
// the first balance is taken back and done to the second, each by the rule that already decides whether a line counts:
// a line an account's snapshot covers is history there and moves nothing. The line stays one line, with its date and
// amount, and keeps a record of where it was. Moving it back is the same step the other way.
const REF_TABLE = { bank_account: 'bank_accounts', credit_card: 'credit_cards' };
const SIDE_FIELDS = ['payment_method_id', 'card_id', 'to_account_id', 'from_account_id'];
function moveLines(uid, b) {
  const part = (v) => { const [type, ...rest] = String(v || '').split(':'); return [type, rest.join(':')]; };
  const [tt, tid] = part(b.to);
  const table = REF_TABLE[tt];
  const moves = Array.isArray(b.moves) ? b.moves.slice(0, 500) : [];
  if (!table || !tid) fail(400, 'Choose the account these belong to');
  if (!moves.length) fail(400, 'Choose at least one line');
  return tx(() => {
    const to = selectRows(uid, { table, filters: [['id', 'eq', tid]], limit: 1 })[0];
    if (!to) fail(404, 'That account no longer exists');
    const out = [];
    for (const m of moves) {
      const t = selectRows(uid, { table: 'transactions', filters: [['id', 'eq', String((m && m.id) || '')]], limit: 1 })[0];
      if (!t) fail(404, 'One of these lines no longer exists');
      const what = `${String(t.description || 'This line').slice(0, 40)}`;
      const [ft, fid] = part(m.from);
      if (ft !== tt) fail(400, `${what}: choose an account of the same kind as the one it is on`);
      if (fid === tid) fail(400, `${what} is already on ${to.name}`);
      if (t.status === 'undone' || t.status === 'deleted') fail(409, `${what} was undone, so there is nothing to move`);
      if (t.type === 'adjustment') fail(409, 'A balance correction belongs to its account. Undo it from Activity instead.');
      const on = (l, id) => l && l.table === table && String(l.id) === id;
      const real = (t._legs || []).filter((l) => on(l, fid)), hist = (t.history_only || []).filter((l) => on(l, fid));
      const named = SIDE_FIELDS.filter((k) => t[k] != null && String(t[k]) === fid);
      if (!real.length && !hist.length && !named.length) fail(409, `${what} is not on that account`);
      if ([...(t._legs || []), ...(t.history_only || [])].some((l) => on(l, tid)) || SIDE_FIELDS.some((k) => t[k] != null && String(t[k]) === tid)) fail(409, `${what} already has ${to.name} on its other side`);
      applyLegs(uid, real.map((l) => ({ ...l, delta: -l.delta })), t);
      const done = applyLegs(uid, [...real.map((l) => ({ table, id: tid, field: l.field, delta: l.delta })), ...hist.map((h) => ({ table, id: tid, delta: h.amount }))], t);
      const n = { ...t, updated_at: now() };
      n._legs = [...(t._legs || []).filter((l) => !on(l, fid)), ...done.filter((d) => d.history_only == null).map(({ table: tb, id, field, delta }) => ({ table: tb, id, field, delta }))];
      const history = [...(t.history_only || []).filter((l) => !on(l, fid)), ...done.filter((d) => d.history_only != null).map((d) => ({ table: d.table, id: d.id, amount: d.history_only }))];
      if (history.length) n.history_only = history; else delete n.history_only;
      for (const k of named) n[k] = tid;
      if (named.includes('payment_method_id')) n.payment_method_name = to.name;
      n.moved = [...(Array.isArray(t.moved) ? t.moved : []).slice(-9), { from: fid, to: tid, at: now() }];
      db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(n), 'transactions', String(t.id), uid);
      out.push({ id: t.id, from: `${ft}:${fid}` });
    }
    const after = selectRows(uid, { table, filters: [['id', 'eq', tid]], limit: 1 })[0];
    return { moved: out, to: { ref: `${tt}:${tid}`, name: to.name, balance: after ? after.balance : null } };
  });
}

// ---------- snapshots: the balance you saw, on a day ----------
// body: { table, id | key, value, date?, source?, apply? }
//  - records what the account showed and how far the app was from it (gap)
//  - apply: the gap is recorded as an adjustment (undoable) so the balance equals what you saw, and the day becomes the
//    account's snapshot date: older lines added later are history only and cannot move today's balance again
//  - without apply, or for a day older than the account's snapshot, nothing changes; the gap stays open to be explained
// The balance an account had at the end of a day, worked back from today: today's balance minus everything dated after
// that day, including lines kept as history (a later snapshot already counted them).
function balanceAt(uid, table, id, day) {
  const r = legTarget(uid, { table, id }).r;
  const field = MONEY_FIELDS[table][0];
  let c = cents(r[field]);
  const acctId = String(id);
  for (const t of selectRows(uid, { table: 'transactions', filters: [['date', 'gt', day]] })) {
    if (t.status === 'undone' || t.status === 'deleted') continue;
    for (const l of t._legs || []) if (l.table === table && String(l.id) === String(acctId)) c -= cents(l.delta);
    for (const h of t.history_only || []) if (h.table === table && String(h.id) === String(acctId)) c -= cents(h.amount);
  }
  return c;
}
function snapshot(uid, b) {
  return tx(() => {
    const day = dayOrToday(b.date);
    if (day > futureLimit()) fail(400, 'A balance cannot be dated in the future.');
    if (b.value == null || String(b.value).trim() === '' || !Number.isFinite(Number(b.value))) fail(400, 'Enter a number');
    let value = cents(b.value);
    const seen = value;
    const { r, field } = legTarget(uid, { table: b.table, id: b.id });
    const current = cents(r[field]);
    const newer = isDay(r.snapshot_date) && r.snapshot_date > day;
    // An older balance (a past statement) is compared with the app's history for that day, never applied to today.
    let atDay = balanceAt(uid, b.table, r.id, day);
    let gap = value - atDay, pendingOut = 0, counted = 0;
    // Before a difference is called a gap, the two things that explain one without anything being wrong are tried:
    //  - A bank or a card leaves lines that are still pending out of the balance it shows.
    //  - A line dated on the day of the balance the app already had was kept as history, as if that balance included
    //    it. A newer balance that differs by exactly that line says it came after: it is counted now.
    // When some of those lines add up to the difference to the cent, nothing is corrected. The checkpoint is kept as
    // A line brought in with a reconciled ledger is known to be inside the balance that came with it: it is never one of these.
    // what the account shows once the pending lines post, so the lines between two checkpoints still add up.
    if (!newer && gap && (b.table === 'bank_accounts' || b.table === 'credit_cards')) {
      const dayOf = (t) => String(t.date || '').slice(0, 10);
      const mine = (xs) => (xs || []).filter((l) => l.table === b.table && String(l.id) === String(r.id));
      const rows = selectRows(uid, { table: 'transactions' }).filter((t) => t.status !== 'undone' && t.status !== 'deleted' && t.type !== 'adjustment' && isDay(dayOf(t)) && dayOf(t) <= day);
      const held = isDay(r.snapshot_date) ? rows.filter((t) => t.pending !== true && t.source !== 'import' && dayOf(t) === r.snapshot_date)
        .map((t) => ({ t, v: mine(t.history_only).reduce((s, h) => s + cents(h.amount), 0), held: true })).filter((x) => x.v) : [];
      const pend = rows.filter((t) => t.pending === true).map((t) => ({ t, v: -mine(t._legs).reduce((s, l) => s + cents(l.delta), 0) })).filter((x) => x.v);
      const items = [...held, ...pend], n = items.length;
      let pick = null;
      if (n && n <= 16) {
        const sum = (m) => items.reduce((s, x, i) => s + ((m >> i) & 1 ? x.v : 0), 0);
        const full = (1 << n) - 1, allHeld = (1 << held.length) - 1;
        for (const m of [full, allHeld, full ^ allHeld]) if (pick == null && m && sum(m) === gap) pick = m;
        for (let m = 1; pick == null && m <= full; m++) if (sum(m) === gap) pick = m;
      }
      if (pick != null) {
        items.forEach((x, i) => {
          if (!((pick >> i) & 1)) return;
          if (!x.held) { pendingOut += Math.abs(x.v); return; }
          const legs = applyLegs(uid, mine(x.t.history_only).map((h) => ({ table: b.table, id: r.id, delta: h.amount })), { ...x.t, in_snapshot: false });
          const left = (x.t.history_only || []).filter((h) => !(h.table === b.table && String(h.id) === String(r.id)));
          const n2 = { ...x.t, in_snapshot: false, _legs: [...(x.t._legs || []), ...legs.map(({ table, id, key, field, delta }) => ({ table, id, key, field, delta }))], history_only: left, updated_at: now() };
          if (!left.length) delete n2.history_only;
          db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(n2), 'transactions', String(x.t.id), uid);
          counted += 1;
        });
        atDay = balanceAt(uid, b.table, r.id, day); value = atDay; gap = 0;
      }
    }
    let adjustment = null, status = gap ? 'open' : 'ok';
    if (!newer && b.apply && gap) {
      const legs = applyLegs(uid, [{ table: b.table, id: r.id, delta: fromCents(gap), as_of: day }]);
      const t = insertRow(uid, 'transactions', { type: 'adjustment', amount: Math.abs(fromCents(gap)), direction: gap > 0 ? 'up' : 'down', date: day,
        description: `Balance from ${b.source === 'screenshot' ? 'a picture' : b.source || 'a snapshot'}`, status: 'active', payment_method: ({ bank_accounts: 'bank_account', credit_cards: 'credit_card', loans: 'loan', investments: 'investment', assets: 'asset' }[b.table]),
        payment_method_id: r.id, payment_method_name: r.name || '' });
      t._legs = legs.map(({ table, id, field, delta }) => ({ table, id, field, delta }));
      db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ?').run(JSON.stringify(t), 'transactions', String(t.id));
      adjustment = t; status = 'corrected';
    }
    if (!newer && (status === 'ok' || status === 'corrected')) {
      const fresh = legTarget(uid, { table: b.table, id: b.id, key: b.key }).r;
      const n = { ...fresh, snapshot_date: day, snapshot_value: fromCents(value) };
      db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(n), b.table, String(r.id), uid);
      stamp(uid, b.table, n, field, day);
    }
    const snap = insertRow(uid, 'snapshots', { account_table: b.table, account_id: r.id, name: r.name || '', date: day,
      value: fromCents(value), app_value: fromCents(atDay), gap: fromCents(gap), status: newer ? (gap ? 'open_history' : 'ok_history') : status, source: String(b.source || '').slice(0, 60),
      // The kept picture the figure was read from, so a later question about it can show that picture.
      picture: b.picture ? String(b.picture).slice(0, 40) : null,
      ...(pendingOut ? { seen: fromCents(seen), pending_out: fromCents(pendingOut) } : {}), ...(counted ? { counted } : {}),
      adjustment_id: adjustment ? adjustment.id : null, created_at: now() });
    return { snapshot: snap, adjustment };
  });
}

// ---------- what may be looked up online: each kind can be turned off by the person (settings row 'lookups') ----------
// Looked up: market prices (the ticker is sent), published details of a product (its name is sent), and a new year's
// tax limit (nothing about the person is sent). What comes back is kept and not fetched again unless asked for.
const lookupPrefs = (uid) => { const v = (selectRows(uid, { table: 'settings', filters: [['key', 'eq', 'lookups']], limit: 1 })[0] || {}).value || {}; return { prices: v.prices !== false, details: v.details !== false, tax_limits: v.tax_limits !== false }; };

// ---------- holdings: an investment account that lists what it holds is valued at market prices ----------
const prices = require('./prices');
const { bankName } = require('./banks');
// Sets what an account holds (from a screen or typed in), finds each ticker, and values the account.
async function setHoldings(uid, b) {
  const one = () => selectRows(uid, { table: 'investments', filters: [['id', 'eq', String(b.id)]], limit: 1 })[0];
  const row = one();
  if (!row) fail(404, 'That account is not in the app.');
  const got = await prices.settle(db, b.holdings, Array.isArray(row.holdings) ? row.holdings : [], row.kind === 'Crypto');
  const cash = Number(b.cash);
  const next = { ...row, holdings: got.holdings, cash: b.cash === undefined ? (Number(row.cash) || 0) : Number.isFinite(cash) && cash >= 0 && cash < 1e12 ? Math.round(cash * 100) / 100 : 0 };
  const w = await prices.worth(db, next);
  const saved = tx(() => {
    const fresh = one();
    if (!fresh) fail(404, 'That account is not in the app.');
    const n = { ...fresh, holdings: w.holdings, cash: next.cash, priced_at: now(), updated_at: now(), holdings_source: 'owner', holdings_as_of: today() };
    // With nothing left in it the account keeps the value it had; otherwise its value is what it holds.
    if (w.holdings.length || next.cash) n.balance = w.balance;
    return stamp(uid, 'investments', n, 'balance', today());
  });
  return { investment: saved, unsure: got.unsure };
}
// Brings every account with holdings to the current prices. A price that did not come keeps the last value.
async function reprice(uid) {
  let changed = 0;
  if (!lookupPrefs(uid).prices) return 0;
  for (const r of selectRows(uid, { table: 'investments', filters: [] }).filter((x) => Array.isArray(x.holdings) && x.holdings.some((h) => h && h.symbol && h.units > 0))) {
    const w = await prices.worth(db, r);
    if (!w.live) continue;
    tx(() => {
      const fresh = selectRows(uid, { table: 'investments', filters: [['id', 'eq', String(r.id)]], limit: 1 })[0];
      // Changed while the prices were fetched: the next pass values the new list.
      if (!fresh || JSON.stringify(fresh.holdings) !== JSON.stringify(r.holdings) || (Number(fresh.cash) || 0) !== (Number(r.cash) || 0)) return;
      const moved = Math.round(Number(fresh.balance || 0) * 100) !== Math.round(w.balance * 100);
      stamp(uid, 'investments', { ...fresh, holdings: w.holdings, balance: w.balance, priced_at: now() }, 'balance', today());
      if (moved) changed += 1;
    });
  }
  return changed;
}

// ---------- published details of each account, card and loan, filled in once it is added ----------
// Only the product's name is sent. A figure you entered is never replaced: only empty ones are filled.
const INFO_KIND = { credit_cards: 'credit_card', bank_accounts: 'bank_account', loans: 'loan', investments: 'investment' };
const INFO_FOR = { credit_card: ['purchase_rate', 'cash_rate', 'annual_fee'], bank_account: ['account_monthly_fee', 'overdraft_rate', 'overdraft_monthly_fee', 'overdraft_use_fee'], loan: ['rate_low', 'rate_high', 'setup_fee'], investment: ['account_yearly_fee', 'trade_fee', 'management_fee'] };
const INFO_FIELDS = ['purchase_rate', 'cash_rate', 'annual_fee', 'overdraft_rate', 'overdraft_monthly_fee', 'overdraft_use_fee', 'account_monthly_fee', 'rate_low', 'rate_high', 'setup_fee', 'account_yearly_fee', 'trade_fee', 'management_fee'];
const productName = (tbl, r) => String(r.lookup_name ? r.lookup_name : tbl === 'bank_accounts' ? [r.institution, r.name].filter(Boolean).join(' ') : tbl === 'loans' ? (r.provider || '') : (r.name || '')).trim();
const wantsInfo = (tbl, r) => {
  if (tbl === 'credit_cards' && r.is_gift_card) return false;
  if (tbl === 'bank_accounts' && r.account_type === 'cash') return false;
  const name = productName(tbl, r);
  // Turned off for this one, or its figures were set by the person: it is left as it is.
  if (r.info_off || (r.info && r.info.edited)) return false;
  if (name.length < 3) return false;
  if (r.info && r.info.for === name) return false;
  return !(r.info_for === name && ((Number(r.info_tries) || 0) >= 3 || r.info_tried === today()));
};
// When the lookup service does not answer (busy, over its limit), nothing is counted as tried: lookups rest for an
// hour and then carry on where they stopped.
let lookupsRestUntil = 0;
// Set while Google refuses search-backed questions for the key (its plan gives none, or they are used up). Reading
// pictures is a different allowance and keeps working, so the person is told which of the two it is.
let searchRefused = false;
async function fillProducts(uid, max = 4, only = null) {
  if (!process.env.LOOKUP_STUB && !require('./keystore').get()) { if (only) fail(503, 'Looking up details is not set up yet.'); return 0; }
  if (Date.now() < lookupsRestUntil) { if (only) fail(503, searchRefused ? 'Google is refusing web search for the key the app uses, so details cannot be looked up. Type the figures in, or turn on billing for the key.' : 'The lookup service is not answering right now. It is tried again within the hour.'); return 0; }
  if (!only && !lookupPrefs(uid).details) return 0;
  // Asked for one account again: what was kept for it is cleared first, so it is looked up fresh.
  if (only) {
    if (!INFO_KIND[only.table]) fail(400, 'Unknown table');
    tx(() => { const r = selectRows(uid, { table: only.table, filters: [['id', 'eq', String(only.id)]], limit: 1 })[0]; if (!r) fail(404, 'That account is not in the app.');
      const { info: _i, info_tries: _t, info_tried: _d, info_for: _f, info_off: _o, ...rest } = r; db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(rest), only.table, String(r.id), uid); });
  }
  let done = 0;
  for (const [tbl, kind] of Object.entries(INFO_KIND)) {
    if (only && only.table !== tbl) continue;
    for (const r of selectRows(uid, { table: tbl, filters: only ? [['id', 'eq', String(only.id)]] : [] })) {
      if (done >= max) return done;
      if (!wantsInfo(tbl, r)) continue;
      const name = productName(tbl, r);
      let res = null;
      try { res = await require('./rates').lookup(kind, name); }
      catch (e) {
        searchRefused = e.status === 429;
        lookupsRestUntil = Date.now() + (searchRefused ? 6 : 1) * 3600e3;
        console.error(`details: resting for ${searchRefused ? 'six hours, web search is refused for the key' : 'an hour'} (${String(e.message).replace(/\s+/g, ' ').slice(0, 80)})`);
        return done;
      }
      searchRefused = false;
      done += 1;
      tx(() => {
        const fresh = selectRows(uid, { table: tbl, filters: [['id', 'eq', String(r.id)]], limit: 1 })[0];
        if (!fresh || productName(tbl, fresh) !== name) return;
        const tries = fresh.info_for === name ? (Number(fresh.info_tries) || 0) + 1 : 1;
        const n = { ...fresh, info_for: name, info_tries: tries, info_tried: today() };
        if (res && res.found) {
          const info = { for: name, found: true, product: res.product, issuer: res.issuer, source_url: res.source_url, checked: res.checked, notes: res.notes, offers_plans: res.offers_plans, filled: [] };
          for (const f of INFO_FIELDS) if (res[f] != null && INFO_FOR[kind].includes(f)) info[f] = res[f];
          const fill = (field, v) => { if (v != null && v > 0 && !(Number(n[field]) > 0)) { n[field] = v; info.filled.push(field); } };
          if (tbl === 'credit_cards') { fill('interest_rate', res.purchase_rate); fill('cash_rate', res.cash_rate); fill('annual_fee', res.annual_fee); }
          if (tbl === 'bank_accounts' && n.allows_overdraft) { fill('overdraft_rate', res.overdraft_rate); fill('overdraft_monthly_fee', res.overdraft_monthly_fee); fill('overdraft_use_fee', res.overdraft_use_fee); }
          if ((tbl === 'bank_accounts' || tbl === 'investments') && !n.institution && res.issuer) { n.institution = res.issuer; info.filled.push('institution'); }
          n.info = info;
        } else if (tries >= 3 || only) n.info = { for: name, found: false, checked: today() };
        db.prepare('UPDATE rows SET data = ? WHERE tbl = ? AND id = ? AND user_id = ?').run(JSON.stringify(n), tbl, String(n.id), uid);
      });
    }
  }
  return done;
}
const filling = new Set();
function fillSoon(uid) {
  if (require.main !== module || filling.has(uid)) return;
  filling.add(uid);
  setTimeout(() => fillProducts(uid).catch((e) => console.error('details:', e.message)).finally(() => filling.delete(uid)), 1500).unref();
}

// ---------- routes ----------
const routes = [];
const route = (method, pattern, fn) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:\w+/g, '([\\w-]+)') + '$'), fn });
route('GET', '/api/me', (req) => ({ user: authUser(req) }));
route('POST', '/api/logout', (req) => { const t = (req.headers.authorization || '').replace('Bearer ', ''); db.prepare('DELETE FROM sessions WHERE token = ?').run(t); return { ok: true }; });
route('POST', '/api/db', (req, b) => { const uid = authUser(req).id; const out = runQuery(uid, b); if (INFO_KIND[b.table] && b.action !== 'select' && b.action !== 'delete') fillSoon(uid); return out; });
route('POST', '/api/holdings', (req, b) => setHoldings(authUser(req).id, b));
route('POST', '/api/prices', async (req) => ({ changed: await reprice(authUser(req).id) }));
route('POST', '/api/quote', async (req, b) => { authUser(req); const f = await prices.find(db, { symbol: b.symbol, currency: b.currency, crypto: b.crypto === true }); const pick = (q) => ({ symbol: q.symbol, name: q.name, price: q.price, currency: q.currency }); return { quote: f.quote ? pick(f.quote) : null, choices: (f.choices || []).map(pick) }; });
// Whether details can be looked up right now, so the page can say why they are empty.
route('GET', '/api/lookup-state', (req) => { authUser(req); return { search_refused: searchRefused }; });
route('GET', '/api/tax-facts', (req) => { authUser(req); return require('./taxfacts').facts(db); });
route('POST', '/api/details', async (req, b) => ({ done: await fillProducts(authUser(req).id, 4, b && b.table && b.id != null ? { table: String(b.table), id: b.id } : null) }));
route('POST', '/api/money', (req, b) => money(authUser(req).id, b));
route('POST', '/api/lookup-rates', async (req, b) => { authUser(req); try { return await require('./rates').lookup(String(b.kind || ''), b.name); } catch (e) { if (e.status) fail(e.status, e.message); throw e; } });
// Exchange rate for a day (purchases in another currency are recorded in the home currency, keeping the original).
route('GET', '/api/fx', async (req, b, m, url) => { authUser(req); try { return await require('./fx').rate(db, url.searchParams.get('from'), url.searchParams.get('to') || undefined, url.searchParams.get('date')); } catch (e) { if (e.status) fail(e.status, e.message); throw e; } });
// Reminders: the public key browsers need, and each browser's subscription (kept per user, replaced by endpoint).
// Only the browser makers' push services. The id includes the person, so two people on one browser never replace each other's subscription.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/, /(^|\.)push\.apple\.com$/];
const pushHostOk = (host) => PUSH_HOSTS.some((re) => re.test(host)) || (!!process.env.PUSH_STUB && /(^|\.)example\.test$/.test(host));
const pushId = (uid, endpoint) => 'push:' + crypto.createHash('sha256').update(String(uid) + '\0' + String(endpoint || '')).digest('hex').slice(0, 32);
route('GET', '/api/push/key', (req) => { authUser(req); return { key: require('./push').publicKey(db) }; });
route('POST', '/api/push/subscribe', (req, b) => {
  const uid = authUser(req).id;
  const s = b.subscription || {};
  if (!/^https:\/\//.test(String(s.endpoint || '')) || !s.keys || !s.keys.p256dh || !s.keys.auth) fail(400, 'That browser did not give a usable subscription.');
  // Reminders are sent to the browser maker's push service on the internet, never to an address on a private network.
  let host = ''; try { host = new URL(String(s.endpoint)).hostname.toLowerCase(); } catch { /* refused below */ }
  if (!host || !host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[') || /(^|\.)(localhost|local|internal|lan|home|corp)$/.test(host) || !pushHostOk(host))
    fail(400, 'That browser did not give a usable subscription.');
  const id = pushId(uid, s.endpoint);
  if (db.prepare("SELECT COUNT(*) n FROM rows WHERE tbl = 'push_subscriptions' AND user_id = ? AND id != ?").get(uid, id).n >= 10) fail(400, 'Reminders are on for 10 devices already. Turn them off on one first.');
  const row = { id, endpoint: String(s.endpoint).slice(0, 1000), keys: { p256dh: String(s.keys.p256dh).slice(0, 200), auth: String(s.keys.auth).slice(0, 100) },
    device: String(b.device || '').slice(0, 80), created_at: now() };
  tx(() => { db.prepare("DELETE FROM rows WHERE tbl = 'push_subscriptions' AND id = ?").run(id);
    // A row stored before ids included the person (same endpoint, older id) is this device too: replace it.
    db.prepare("DELETE FROM rows WHERE tbl = 'push_subscriptions' AND user_id = ? AND json_extract(data, '$.endpoint') = ?").run(uid, row.endpoint); db.prepare("INSERT INTO rows (tbl, id, user_id, data) VALUES ('push_subscriptions', ?, ?, ?)").run(id, uid, JSON.stringify({ ...row, user_id: uid })); });
  return { ok: true, id };
});
route('POST', '/api/push/unsubscribe', (req, b) => {
  const uid = authUser(req).id;
  const id = pushId(uid, b.endpoint);
  db.prepare("DELETE FROM rows WHERE tbl = 'push_subscriptions' AND id = ? AND user_id = ?").run(id, uid);
  db.prepare("DELETE FROM rows WHERE tbl = 'push_subscriptions' AND user_id = ? AND json_extract(data, '$.endpoint') = ?").run(uid, String(b.endpoint || '').slice(0, 1000));
  return { ok: true };
});
route('POST', '/api/push/test', async (req) => {
  const uid = authUser(req).id;
  const subs = selectRows(uid, { table: 'push_subscriptions', filters: [] });
  if (!subs.length) fail(400, 'This account has no device set up for reminders yet.');
  const push = require('./push');
  const res = [];
  for (const s of subs) {
    const r = await push.send(db, s, { title: 'Reminders are on', body: 'Payments you make yourself will show here two days before they are due.', url: '/' }, PUBLIC_URL);
    if (r === 'gone') db.prepare("DELETE FROM rows WHERE tbl = 'push_subscriptions' AND id = ? AND user_id = ?").run(String(s.id), uid);
    res.push(r);
  }
  if (!res.includes('sent')) fail(502, 'The reminder could not be delivered. Turn reminders off and on again on this device.');
  return { sent: res.filter((x) => x === 'sent').length };
});
route('POST', '/api/snapshot', (req, b) => snapshot(authUser(req).id, b));
// Open checks with the difference as it stands now (adding the missing lines closes them).
route('GET', '/api/checks', (req) => {
  const uid = authUser(req).id;
  return selectRows(uid, { table: 'snapshots', filters: [] }).filter(s => s.status === 'open' || s.status === 'open_history').map(s => {
    let now = null;
    try { now = fromCents(balanceAt(uid, s.account_table, s.account_id, s.date)); } catch { /* account removed */ }
    return { ...s, app_now: now, left: now == null ? null : Math.round((Number(s.value) - now) * 100) / 100 };
  });
});
// Leave an open gap as it is, or correct it now (the balance moves by today's difference).
route('POST', '/api/snapshots/:id/resolve', (req, b, [id]) => {
  const uid = authUser(req).id;
  const s = selectRows(uid, { table: 'snapshots', filters: [['id', 'eq', id]], limit: 1 })[0];
  if (!s) fail(404, 'Not found');
  if (s.status === 'open_history') {
    db.prepare("UPDATE rows SET data = json_set(data, '$.status', ?) WHERE tbl = 'snapshots' AND id = ? AND user_id = ?").run(b.action === 'correct' ? 'ok_history' : 'dismissed', String(id), uid);
    return { ok: true };
  }
  if (s.status !== 'open') return { snapshot: s };
  if (b.action === 'correct') {
    const out = snapshot(uid, { table: s.account_table, id: s.account_id, value: s.value, date: s.date, source: s.source || 'a snapshot', apply: true });
    db.prepare("UPDATE rows SET data = json_set(data, '$.status', 'replaced') WHERE tbl = 'snapshots' AND id = ? AND user_id = ?").run(String(id), uid);
    return out;
  }
  db.prepare("UPDATE rows SET data = json_set(data, '$.status', 'dismissed') WHERE tbl = 'snapshots' AND id = ? AND user_id = ?").run(String(id), uid);
  return { ok: true };
});
// Delete everything this person has recorded, in one step (the sign-in stays). The browser must send the exact phrase.
route('POST', '/api/reset', (req, b) => {
  const uid = authUser(req).id;
  if (b.confirm !== 'DELETE ALL MY DATA') fail(400, 'Type the phrase to confirm.');
  return tx(() => ({ rows: Number(db.prepare('DELETE FROM rows WHERE user_id = ?').run(uid).changes), keys: Number(db.prepare('DELETE FROM money_keys WHERE user_id = ?').run(uid).changes) }));
});
// Restore rows from a backup file, as they were: ids, dates and each transaction's record of what it moved (_legs),
// so undo still works afterwards. Balances come from the restored account rows; nothing is applied again.
// A row id that belongs to someone else is refused. Only legs on this person's own balance tables are kept.
function restoreRows(uid, table, list) {
  let n = 0;
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(400, 'The backup has a row that cannot be read');
    const legs = raw._legs, undo = raw._undo;
    const v = clean(raw);
    if (v.id == null) v.id = crypto.randomUUID();
    if (table === 'transactions') {
      checkSplits(v);
      if (Array.isArray(legs)) v._legs = legs.filter((l) => l && MONEY_FIELDS[l.table] && Number.isFinite(Number(l.delta)))
        .map((l) => ({ table: l.table, id: l.id, field: MONEY_FIELDS[l.table].includes(l.field) ? l.field : MONEY_FIELDS[l.table][0], delta: Number(l.delta) }));
    }
    // The lines kept as history (a snapshot already counted them) are kept, re-checked the same way as the legs.
    if (table === 'transactions' && Array.isArray(raw.history_only)) {
      const hist = raw.history_only.filter((h) => h && MONEY_FIELDS[h.table] && Number.isFinite(Number(h.amount))).map((h) => ({ table: h.table, id: h.id, amount: Number(h.amount) }));
      if (hist.length) v.history_only = hist;
    }
    // The plain fields a payment changed (see _undo in the money step), so undo still puts them back after a restore.
    if (table === 'transactions' && Array.isArray(undo)) {
      const keep = undo.filter((u) => u && TABLES.has(u.table) && !SERVER_ONLY.has(u.table) && u.id != null && u.set && typeof u.set === 'object')
        .map((u) => ({ table: u.table, id: u.id, before: u.before && typeof u.before === 'object' ? u.before : {}, set: u.set }));
      if (keep.length) v._undo = keep;
    }
    const ex = db.prepare('SELECT user_id FROM rows WHERE tbl = ? AND id = ?').get(table, String(v.id));
    if (ex && ex.user_id !== uid) fail(409, 'A row in the backup belongs to another account');
    v.user_id = uid;
    db.prepare('INSERT INTO rows (tbl, id, user_id, data) VALUES (?,?,?,?) ON CONFLICT(tbl, id) DO UPDATE SET data = excluded.data').run(table, String(v.id), uid, JSON.stringify(v));
    n++;
  }
  return n;
}
route('POST', '/api/restore', (req, b) => {
  const uid = authUser(req).id;
  try { mayWrite(b.table); } catch { fail(400, 'That table cannot be restored'); }
  if (!Array.isArray(b.rows) || b.rows.length > 1000) fail(400, 'Send up to 1000 rows at a time');
  return tx(() => ({ restored: restoreRows(uid, b.table, b.rows) }));
});
// Replace everything with a backup file, in one step: either the whole backup is in, or nothing has changed.
// The balance history and the balances you checked come back with it. The devices that get reminders are kept as they are.
const KEPT_ON_RESTORE = 'push_subscriptions';
route('POST', '/api/restore-all', (req, b) => {
  const uid = authUser(req).id;
  if (b.confirm !== 'REPLACE ALL MY DATA') fail(400, 'Confirm the replacement.');
  const data = b.data && typeof b.data === 'object' && !Array.isArray(b.data) ? b.data : null;
  if (!data) fail(400, 'That file is not a backup from this app.');
  const tables = Object.keys(data).filter((t) => TABLES.has(t) && t !== KEPT_ON_RESTORE);
  for (const t of tables) if (!Array.isArray(data[t])) fail(400, 'That file is not a backup from this app.');
  if (!tables.some((t) => data[t].length)) fail(400, 'The backup has nothing in it. Nothing was changed.');
  return tx(() => {
    db.prepare('DELETE FROM rows WHERE user_id = ? AND tbl <> ?').run(uid, KEPT_ON_RESTORE);
    db.prepare('DELETE FROM money_keys WHERE user_id = ?').run(uid);
    const restored = {};
    for (const t of tables) restored[t] = restoreRows(uid, t, data[t]);
    return { restored, total: Object.values(restored).reduce((x, y) => x + y, 0) };
  });
});
route('POST', '/api/transactions/:id/reverse', (req, b, [id]) => reverse(authUser(req).id, id, b));
route('POST', '/api/lines/move', (req, b) => moveLines(authUser(req).id, b));
// Which build of the screens the server is handing out (the name of its main script), so an open app can tell it is behind.
let buildName = null;
const build = () => {
  if (buildName === null) { try { buildName = (fs.readFileSync(path.join(__dirname, '..', 'build', 'index.html'), 'utf8').match(/static\/js\/(main\.[\w.]+\.js)/) || [])[1] || ''; } catch { buildName = ''; } }
  return buildName;
};
route('GET', '/api/export', (req, b, m, url) => exportFor(req, url.searchParams.get('since')));
route('POST', '/api/ledger-changes', (req, b) => ledgerPush(req, b));
route('GET', '/api/config', () => ({ google: !!(G_ID && G_SECRET), dev: !!DEV_USER, ai: require('./models').ready(), build: build() }));
// The Gemini key: whether it is set and whether this user may set it. Never the key itself.
route('GET', '/api/gemini-key', (req) => { const u = authUser(req); const ks = require('./keystore'); return { set: ks.isSet(), canSet: !ks.isSet() && ks.mayManage(db, u) }; });
route('POST', '/api/gemini-key', async (req, b) => { const u = authUser(req); await require('./keystore').set(db, u, b.key, fail); return { set: true }; });
// The text assistant: a question is answered from the person's own figures; a typed note becomes lines to check and save.
route('POST', '/api/ask', async (req, b) => {
  const uid = authUser(req).id;
  const all = (t) => selectRows(uid, { table: t, filters: [] });
  const since = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
  const ctx = { bankAccounts: all('bank_accounts'), creditCards: all('credit_cards'), loans: all('loans'), investments: all('investments'), bills: all('bills'),
    schedules: all('income_schedules'), goals: all('goals'), scores: all('credit_scores'),
    transactions: selectRows(uid, { table: 'transactions', filters: [['date', 'gte', since]] }), today: isDay(b.today) ? b.today : today(), db };
  try { return await require('./assistant').ask(uid, b, ctx); } catch (e) { if (e.status) fail(e.status, e.message); throw e; }
});
// A fault on someone's screen (a crash, or a promise nobody caught) is written to the log so it can be fixed.
const one = (s, n) => String(s || '').replace(/\s+/g, ' ').slice(0, n);
route('POST', '/api/client-error', (req, b) => {
  authUser(req);
  console.error(`screen ${one(b.path, 60)} | ${one(b.message, 300)} | ${one(b.stack, 500)}`);
  return { ok: true };
});
// A screenshot of a credit score (a bureau's app or a bank's): the bureau, the score and the day. Nothing is saved.
route('POST', '/api/read-score', async (req, b) => {
  authUser(req);
  try { return await require('./reader').readScore(b, { today: isDay(b.today) ? b.today : today() }); }
  catch (e) { if (e.status) fail(e.status, e.message); throw e; }
});
// A pay slip or a payroll screen (Workday and the like): what the pay is and which accounts it lands in. Nothing is saved.
route('POST', '/api/read-pay', async (req, b) => {
  const uid = authUser(req).id;
  try { return await require('./reader').readPay(b, { bankAccounts: selectRows(uid, { table: 'bank_accounts', filters: [] }), today: b.today }); }
  catch (e) { if (e.status) fail(e.status, e.message); throw e; }
});
// How many pictures are kept. The pictures themselves are never sent back in a list.
route('POST', '/api/scans', (req) => ({ count: db.prepare("SELECT COUNT(*) AS n FROM rows WHERE tbl = 'scans' AND user_id = ?").get(authUser(req).id).n }));
// One kept picture, for showing next to a question about it. Only the person it belongs to gets it.
route('POST', '/api/scan-picture', (req, b) => {
  const row = selectRows(authUser(req).id, { table: 'scans', filters: [['source_id', 'eq', String(b.id || '').slice(0, 40)]], limit: 1 })[0];
  if (!row || !row.picture || !/^image\//.test(String(row.mime))) fail(404, 'That picture is not kept.');
  return { mime: row.mime, picture: row.picture };
});
route('POST', '/api/read-screenshot', async (req, b) => {
  const uid = authUser(req).id;
  const all = (t) => selectRows(uid, { table: t, filters: [] });
  const since = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
  const ctx = { bankAccounts: all('bank_accounts'), creditCards: all('credit_cards'), loans: all('loans'), investments: all('investments'), assets: all('assets'), bills: all('bills'), scores: all('credit_scores'), taxYears: all('tax_years'), held: all('held_lines'), transactions: selectRows(uid, { table: 'transactions', filters: [['date', 'gte', since]] }), loadTxns: (from) => selectRows(uid, { table: 'transactions', filters: [['date', 'gte', from]] }), today: b.today, db,
    // Every picture read is kept with what was read from it, so nothing has to be chosen or read twice.
    keep: (row) => { const old = selectRows(uid, { table: 'scans', filters: [['source_id', 'eq', row.source_id]], limit: 1 })[0]; return old ? updateRows(uid, 'scans', [['id', 'eq', old.id]], row) : insertRow(uid, 'scans', { id: crypto.randomUUID(), ...row }); } };
  try { return await require('./reader').read(uid, b, ctx); } catch (e) { if (e.status) fail(e.status, e.message); throw e; }
});
route('POST', '/api/read-set', async (req, b) => {
  const uid = authUser(req).id;
  const all = (t) => selectRows(uid, { table: t, filters: [] });
  const since = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
  const ctx = { bankAccounts: all('bank_accounts'), creditCards: all('credit_cards'), loans: all('loans'), investments: all('investments'), assets: all('assets'), bills: all('bills'), scores: all('credit_scores'), taxYears: all('tax_years'), held: all('held_lines'), transactions: selectRows(uid, { table: 'transactions', filters: [['date', 'gte', since]] }), loadTxns: (from) => selectRows(uid, { table: 'transactions', filters: [['date', 'gte', from]] }), today: b.today, db,
    kept: (id) => selectRows(uid, { table: 'scans', filters: [['source_id', 'eq', String(id)]], limit: 1 })[0] || null };
  try { return await require('./reader').readSet(uid, b, ctx); } catch (e) { if (e.status) fail(e.status, e.message); throw e; }
});
// Local testing only: DEV_USER signs in without Google. Refused unless NODE_ENV is development.
const DEV_USER = process.env.NODE_ENV === 'development' ? (process.env.DEV_USER || '') : '';
route('POST', '/api/dev-login', (req, b) => { if (!DEV_USER) fail(404, 'Not found'); return { token: newSession(userFor(b.email ? String(b.email) : DEV_USER, 'Test user')) }; });

// ---------- Google sign-in ----------
const G_ID = process.env.GOOGLE_CLIENT_ID || '', G_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://finance.nobodystack.com';
const G_REDIRECT = PUBLIC_URL + '/auth/google/callback';
const cookie = (req, n) => (String(req.headers.cookie || '').split(';').map(c => c.trim().split('=')).find(([k]) => k === n) || [])[1];
async function googleAuth(req, res, url) {
  const page = (script) => { res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'ft_g=; Path=/auth/google; Max-Age=0', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><script>${script};location.replace('/')</script>`); };
  const back = (msg) => page(`sessionStorage.setItem('finance_err', ${JSON.stringify(msg)})`);
  if (!G_ID || !G_SECRET) { res.writeHead(404); return res.end(); }
  if (url.pathname === '/auth/google') {
    const state = crypto.randomBytes(16).toString('hex');
    res.writeHead(302, { 'Set-Cookie': `ft_g=${state}; Path=/auth/google; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
      Location: 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: G_ID, redirect_uri: G_REDIRECT, response_type: 'code', scope: 'openid email profile', state, prompt: 'select_account' }) });
    return res.end();
  }
  const state = url.searchParams.get('state'), want = cookie(req, 'ft_g');
  if (!state || !want || state !== want) return back('Google sign-in expired. Try again.');
  try {
    const t = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: url.searchParams.get('code') || '', client_id: G_ID, client_secret: G_SECRET, redirect_uri: G_REDIRECT, grant_type: 'authorization_code' }) });
    const tj = await t.json();
    // The ID token came straight from Google over TLS in exchange for our secret, so its claims can be read directly.
    const c = JSON.parse(Buffer.from(String(tj.id_token || '').split('.')[1] || '', 'base64url').toString() || '{}');
    if (!t.ok || c.aud !== G_ID || !c.email || !c.email_verified) return back('Google sign-in did not work. Try again.');
    if (ALLOWED.length && !ALLOWED.includes(String(c.email).toLowerCase())) return back('This Google account is not allowed to use this app.');
    page(`localStorage.setItem('finance_token', ${JSON.stringify(newSession(userFor(c.email, c.name)))})`);
  } catch { back('Could not reach Google. Try again.'); }
}

// ---------- server ----------
const STATIC = process.env.STATIC_DIR || path.join(__dirname, '..', 'build');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.map': 'application/json', '.txt': 'text/plain' };
// Small in-memory counters: tooMany(key, max, windowMs, peek) is false once the key has had max hits in the window.
// With peek true it only checks; otherwise it counts one hit.
const hits = new Map();
function tooMany(key, max, windowMs, peek) {
  const t = Date.now(); const list = (hits.get(key) || []).filter((x) => t - x < windowMs);
  if (!peek) list.push(t);
  hits.set(key, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || t - v[v.length - 1] > 120e3) hits.delete(k);
  return peek ? list.length < max : list.length <= max;
}
const OPEN_ROUTES = new Set(['/api/config', '/api/dev-login', '/api/export', '/api/ledger-changes', '/api/logout']);
const LIMIT = 12_000_000; // screenshots arrive as base64 in JSON

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  if (url.pathname === '/auth/google' || url.pathname === '/auth/google/callback') return googleAuth(req, res, url);
  if (!url.pathname.startsWith('/api/')) {
    const file = path.join(STATIC, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
    const index = path.join(STATIC, 'index.html');
    if (!file.startsWith(STATIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      if (!fs.existsSync(index)) { res.writeHead(404); return res.end('Build the app first: npm run build'); }
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-cache' }); return fs.createReadStream(index).pipe(res);
    }
    const hashed = /\/static\//.test(url.pathname);
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache' });
    return fs.createReadStream(file).pipe(res);
  }
  const send = (s, o) => {
    const text = JSON.stringify(o), head = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
    if (text.length < 4000 || !/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) { res.writeHead(s, head); return res.end(text); }
    require('zlib').gzip(text, { level: 4 }, (err, packed) => { if (err) { res.writeHead(s, head); return res.end(text); } res.writeHead(s, { ...head, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' }); res.end(packed); });
  };
  // One line in the log for each request that was refused, and for each reading: what it was and how it came out.
  // No names, descriptions or balances are written.
  const began = Date.now();
  let what = '';
  try {
    // The ledger's file is large and comes packed: it is taken only from the holder of the key, asked before any of it is read.
    const ledger = req.method === 'POST' && url.pathname === '/api/ledger-changes';
    if (ledger) exportUser(req);
    // Everyone else is signed in before any of the body is read, and failed sign-ins and readings are counted.
    if (!OPEN_ROUTES.has(url.pathname)) {
      const ip = String(req.socket.remoteAddress || '');
      if (!tooMany(`fail:${ip}`, 30, 60e3, true)) fail(429, 'Too many tries. Wait a minute.');
      let who; try { who = authUser(req); } catch (e) { tooMany(`fail:${ip}`, 30, 60e3, false); throw e; }
      if (/^\/api\/(read-|ask$)/.test(url.pathname) && !tooMany(`read:${who.id}`, 60, 60e3, false)) fail(429, 'Too many requests. Wait a minute.');
    }
    let raw = '', size = 0;
    const parts = [];
    for await (const c of req) { size += c.length; if (size > LIMIT) { res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' }); res.end('{"error":"That request is too large."}'); req.destroy(); return; } if (ledger) parts.push(c); else raw += c; }
    if (ledger) {
      let buf = Buffer.concat(parts);
      if (/\bgzip\b/.test(String(req.headers['content-encoding'] || ''))) { try { buf = require('zlib').gunzipSync(buf, { maxOutputLength: 80_000_000 }); } catch { fail(400, 'That request could not be unpacked.'); } }
      raw = buf.toString('utf8');
    }
    let body = {}; try { body = raw ? JSON.parse(raw) : {}; } catch { fail(400, 'That request is not valid JSON.'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'That request is not valid JSON.');
    if (typeof body.table === 'string') what = ` ${body.table.slice(0, 30)}.${String(body.action || '').slice(0, 12)}`;
    for (const r of routes) {
      const m = r.method === req.method && url.pathname.match(r.re);
      if (m) {
        const out = await r.fn(req, body, m.slice(1), url);
        if (/^\/api\/(read-|ask$)/.test(url.pathname) && out && process.env.NODE_ENV !== 'test') {
          const c = out.statement && out.statement.check;
          console.log(`done ${url.pathname} ${Date.now() - began}ms kind=${out.kind || '-'}${Array.isArray(out.lines) ? ` lines=${out.lines.length}` : ''}${Array.isArray(out.parts) ? ` parts=${out.parts.length}` : ''}${c ? ` adds_up=${c.adds_up} off=${c.off}` : ''}${out.score ? ' score=found' : ''}${(out.tax_room || []).length ? ` room=${out.tax_room.length}` : ''}${out.tax_year ? ` tax_year=${out.tax_year.year}` : ''}${(out.holdings_updates || []).length ? ` holdings=${out.holdings_updates.length}` : ''}${Array.isArray(out.new_accounts) ? ` new_accounts=${out.new_accounts.length} new_loans=${(out.new_loans || []).length} new_bills=${(out.new_bills || []).length} changes=${(out.updates || []).length} balances=${(out.balances || []).length}` : ''}`);
        }
        return send(200, out);
      }
    }
    send(404, { error: 'Not found' });
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    if (process.env.NODE_ENV !== 'test') console.error(`refused ${req.method} ${url.pathname}${what} ${e.status || 500} ${Date.now() - began}ms ${String(e instanceof HttpError ? e.message : 'Server error').replace(/\s+/g, ' ').slice(0, 200)}`);
    send(e.status || 500, { error: e instanceof HttpError ? e.message : 'Server error' });
  }
});
// Cash used to be a setting (cashInHand). Any amount still held there becomes a Cash account, once.
function moveCashSettingToAccount() {
  const rows = db.prepare("SELECT user_id, id, data FROM rows WHERE tbl = 'settings' AND json_extract(data, '$.key') = 'cashInHand' AND json_extract(data, '$.moved_to_account') IS NULL").all();
  for (const row of rows) {
    const v = JSON.parse(row.data);
    const amount = Number(v.value) || 0;
    tx(() => {
      const has = selectRows(row.user_id, { table: 'bank_accounts', filters: [['account_type', 'eq', 'cash']], limit: 1 })[0];
      if (!has && amount) insertRow(row.user_id, 'bank_accounts', { name: 'Cash', account_type: 'cash', balance: amount, institution: '', balance_as_of: v.balance_as_of || today(), created_at: now() });
      db.prepare("UPDATE rows SET data = json_set(data, '$.value', 0, '$.moved_to_account', 1) WHERE tbl = 'settings' AND id = ? AND user_id = ?").run(String(row.id), row.user_id);
    });
  }
}
moveCashSettingToAccount();

// Preferences (theme, alerts, budgets...) live in one settings row with key 'prefs'. Older versions kept them in a row
// without a key, and some saves spread them onto the key/value rows too. Once per person, every such field is gathered
// (newest save wins) into the 'prefs' row. Nothing is deleted.
function gatherPrefs() {
  const SKIP = new Set(['id', 'user_id', 'key', 'value', 'created_at', 'updated_at', 'moved_to_account']);
  const users = db.prepare("SELECT DISTINCT user_id FROM rows WHERE tbl = 'settings'").all().map((r) => r.user_id);
  for (const uid of users) {
    const list = selectRows(uid, { table: 'settings', filters: [] });
    if (list.some((r) => r.key === 'prefs')) continue;
    const prefs = {};
    for (const r of list.sort((a, b) => String(a.updated_at || a.created_at || '').localeCompare(String(b.updated_at || b.created_at || '')))) {
      for (const [k, v] of Object.entries(r)) if (!SKIP.has(k) && v !== undefined && v !== null) prefs[k] = v;
    }
    tx(() => insertRow(uid, 'settings', { ...prefs, key: 'prefs' }));
  }
}
gatherPrefs();

// Learned categories start from the history you already have, once per person (flag: settings rules_seeded).
function seedCategoryRules() {
  const users = db.prepare("SELECT DISTINCT user_id FROM rows WHERE tbl = 'transactions'").all().map((r) => r.user_id);
  for (const uid of users) {
    if (selectRows(uid, { table: 'settings', filters: [['key', 'eq', 'rules_seeded']], limit: 1 })[0]) continue;
    tx(() => {
      // Someone whose purchases were all saved by this version already has their rules: counting them again would double the counts.
      const has = selectRows(uid, { table: 'category_rules', filters: [], limit: 1 })[0];
      const list = has ? [] : selectRows(uid, { table: 'transactions', filters: [] }).sort((a, b) => String(a.date).localeCompare(String(b.date)));
      for (const t of list) learnCategory(uid, t);
      insertRow(uid, 'settings', { key: 'rules_seeded', value: true });
    });
  }
}
seedCategoryRules();

// Categories the app gained later (Housing, Insurance, Loan payments) are added once to a list that already exists
// (flag: settings cats_added). One you remove afterwards stays removed.
function seedNewCategories() {
  const NEW = [{ id: 'housing', name: 'Housing', color: '#0ea5e9', icon: 'Home' }, { id: 'insurance', name: 'Insurance', color: '#14b8a6', icon: 'Shield' }, { id: 'loan_payments', name: 'Loan payments', color: '#a855f7', icon: 'Landmark' }];
  const users = db.prepare("SELECT DISTINCT user_id FROM rows WHERE tbl = 'categories'").all().map((r) => r.user_id);
  for (const uid of users) try {
    const flag = selectRows(uid, { table: 'settings', filters: [['key', 'eq', 'cats_added']], limit: 1 })[0];
    const done = new Set((flag && Array.isArray(flag.value) ? flag.value : []));
    const todo = NEW.filter((c) => !done.has(c.id));
    if (!todo.length) continue;
    tx(() => {
      const have = selectRows(uid, { table: 'categories', filters: [] });
      for (const c of todo) {
        const taken = have.some((x) => String(x.id) === c.id || String(x.id).startsWith(c.id + '_') || (!x.is_income && String(x.name || '').trim().toLowerCase() === c.name.toLowerCase()));
        if (!taken) insertRow(uid, 'categories', { ...c, id: `${c.id}_${String(uid).slice(0, 8)}`, is_income: false, is_system: false, created_at: new Date().toISOString() });
      }
      const value = [...done, ...todo.map((c) => c.id)];
      if (flag) updateRows(uid, 'settings', [['key', 'eq', 'cats_added']], { value }); else insertRow(uid, 'settings', { key: 'cats_added', value });
    });
  } catch (e) { console.error('categories seed failed for one person:', e.message); }
}
seedNewCategories();

// Reminders go out from a check every 15 minutes (each one once; see server/push.js).
const runReminders = (at) => require('./push').remind(db, { selectRows, tz: APP_TZ, subject: PUBLIC_URL, now: at }).catch((e) => { console.error('reminders:', e.message); return 0; });
// Every 15 minutes: holdings follow the market, new accounts get their published details, and a tax limit for a new
// year is picked up once it is announced. Each person's pass is separate, so one fault does not stop the rest.
async function runUpkeep() {
  const users = db.prepare("SELECT DISTINCT user_id FROM rows WHERE tbl IN ('investments', 'credit_cards', 'bank_accounts', 'loans')").all().map((r) => r.user_id);
  for (const uid of users) {
    try { await reprice(uid); } catch (e) { console.error('prices:', e.message); }
    try { await fillProducts(uid, 2); } catch (e) { console.error('details:', e.message); }
  }
  try { if (users.some((uid) => lookupPrefs(uid).tax_limits)) await require('./taxfacts').keepUp(db, today()); } catch (e) { console.error('tax figures:', e.message); }
}
if (require.main === module) {
  setTimeout(runUpkeep, 90e3);
  setInterval(runUpkeep, 15 * 60e3).unref();
  server.listen(PORT, () => console.log(`Finance tracker running on http://localhost:${PORT}`));
  setTimeout(runReminders, 60e3);
  setInterval(runReminders, 15 * 60e3).unref();
}
module.exports = { server, db, seedNewCategories, insertRow, keepCopies, importHistory, exportData, rekeyHistory, relearn, dropEmptyImported, mergeTwinCategories, userFor, tx, money, reverse, runQuery, runReminders, setHoldings, reprice, fillProducts, runUpkeep, _wakeLookups: () => { lookupsRestUntil = 0; searchRefused = false; } };
