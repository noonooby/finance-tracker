// Edge cases for the small server modules, run directly (no server, no network): exchange rates, the rate lookup,
// matching a screenshot to an account, the scan note, and what counts as due for a reminder.
// Every outside call is replaced with a fixed answer. Run: npm run test:scenarios
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

delete process.env.FX_STUB;
delete process.env.LOOKUP_STUB;
delete process.env.HOME_CURRENCY;

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const mod = (f) => require(path.join(here, '..', f));
const fx = mod('fx.js');
const rates = mod('rates.js');
const reader = mod('reader.js');
const push = mod('push.js');
const keystore = mod('keystore.js');
const gemini = mod('gemini.js');

const memDb = () => { const d = new DatabaseSync(':memory:'); d.exec('CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)'); return d; };
const realFetch = globalThis.fetch;
// Replace fetch for one call; returns the list of URLs asked for.
async function withFetch(answer, run) {
  const asked = [];
  globalThis.fetch = async (u) => { asked.push(String(u)); return answer(String(u)); };
  try { await run(asked); } finally { globalThis.fetch = realFetch; }
}
const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

// ---------- exchange rates ----------
test('exchange rate: the same currency is 1 and asks nobody', async () => {
  await withFetch(() => { throw new Error('should not be called'); }, async (asked) => {
    assert.deepEqual(await fx.rate(memDb(), 'cad', 'CAD', '2026-11-20'), { rate: 1, date: '2026-11-20', from: 'CAD', to: 'CAD' });
    assert.equal(asked.length, 0);
  });
});

test('exchange rate: codes must be three letters, and the message says what to do', async () => {
  for (const bad of ['', 'US', 'USDX', 'U$D', null, '123']) {
    await assert.rejects(fx.rate(memDb(), bad, 'CAD', '2026-11-20'), (e) => e.status === 400 && /Choose a currency/.test(e.message));
  }
  await assert.rejects(fx.rate(memDb(), 'USD', 'C', '2026-11-20'), (e) => e.status === 400);
});

test('exchange rate: a dated rate is looked up once and then kept; only currencies and the date are sent', async () => {
  const db = memDb();
  await withFetch(() => reply(200, { date: '2026-11-19', rates: { CAD: 1.3712 } }), async (asked) => {
    const a = await fx.rate(db, 'usd', 'cad', '2026-11-20');
    const b = await fx.rate(db, 'USD', 'CAD', '2026-11-20');
    assert.deepEqual(a, { rate: 1.3712, date: '2026-11-19', from: 'USD', to: 'CAD' }); // the rate's own day (last published)
    assert.deepEqual(b, a);
    assert.deepEqual(asked, ['https://api.frankfurter.dev/v1/2026-11-20?base=USD&symbols=CAD']);
  });
});

test('exchange rate: without a usable date the latest rate is used and not kept', async () => {
  const db = memDb();
  await withFetch(() => reply(200, { date: '2026-11-21', rates: { CAD: 1.4 } }), async (asked) => {
    for (const day of [undefined, 'yesterday', '2026-1-5', '20261120']) await fx.rate(db, 'USD', 'CAD', day);
    assert.equal(asked.length, 4);
    assert.ok(asked.every((u) => u.includes('/v1/latest?')));
    assert.equal(db.prepare('SELECT COUNT(*) n FROM meta').get().n, 0);
  });
});

test('exchange rate: an unknown currency, a failing service and an unreachable service each say so', async () => {
  const db = memDb();
  for (const status of [404, 422]) {
    await withFetch(() => reply(status, {}), async () => {
      await assert.rejects(fx.rate(db, 'XXX', 'CAD', '2026-11-20'), (e) => e.status === 400 && /No exchange rate is published for XXX/.test(e.message));
    });
  }
  await withFetch(() => reply(500, {}), async () => {
    await assert.rejects(fx.rate(db, 'USD', 'CAD', '2026-11-20'), (e) => e.status === 502 && /right now/.test(e.message));
  });
  await withFetch(() => { throw new TypeError('fetch failed'); }, async () => {
    await assert.rejects(fx.rate(db, 'USD', 'CAD', '2026-11-20'), (e) => e.status === 502 && /Could not reach/.test(e.message));
  });
  // Nothing wrong was kept for later.
  assert.equal(db.prepare('SELECT COUNT(*) n FROM meta').get().n, 0);
});

test('exchange rate: an answer without a positive rate is refused, not saved as zero', async () => {
  const db = memDb();
  for (const body of [{}, { rates: {} }, { rates: { CAD: 0 } }, { rates: { CAD: -1 } }, { rates: { CAD: 'abc' } }, { rates: { EUR: 0.9 } }]) {
    await withFetch(() => reply(200, body), async () => {
      await assert.rejects(fx.rate(db, 'USD', 'CAD', '2026-11-20'), (e) => e.status === 400);
    });
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM meta').get().n, 0);
});

test('converting rounds to whole cents', () => {
  assert.equal(fx.convert(10, 1.4), 14);
  assert.equal(fx.convert(10.25, 1.4), 14.35);
  assert.equal(fx.convert(19.99, 1.3712), 27.41);
  assert.equal(fx.convert(0, 1.4), 0);
  assert.equal(fx.convert('12.50', 2), 25);
  assert.equal(fx.convert(0.01, 0.4), 0); // less than half a cent
  assert.equal(fx.convert(1234567.89, 1.4), 1728395.05);
});

// ---------- rate lookup ----------
test('rate lookup: needs a known kind and a real product name', async () => {
  for (const [kind, name] of [['mortgage', 'TD Fixed'], ['credit_card', ''], ['credit_card', 'ab'], ['loan', '@@@@@@'], [undefined, 'Amex Cobalt']]) {
    await assert.rejects(rates.lookup(kind, name), (e) => e.status === 400 && /Enter the product name/.test(e.message));
  }
});

test('rate lookup: without the key it says where to set it', async () => {
  const get = keystore.get; keystore.get = () => null;
  try { await assert.rejects(rates.lookup('credit_card', 'Amex Cobalt'), (e) => e.status === 503 && /Settings/.test(e.message)); }
  finally { keystore.get = get; }
});

test('rate lookup: the answer is cleaned (numbers in range, https source only, short text) and only the name is sent', async () => {
  const get = keystore.get, generate = gemini.generate;
  let sent = '';
  keystore.get = () => 'test-key';
  try {
    gemini.generate = async (key, body) => { sent = JSON.stringify(body); return 'Here you go:\n```json\n' + JSON.stringify({
      found: true, product: 'P'.repeat(200), issuer: 'I'.repeat(200), purchase_rate: 21.99, cash_rate: '22.99', annual_fee: -5,
      overdraft_rate: 1e9, rate_low: 'n/a', rate_high: null, setup_fee: 0, offers_plans: 'yes', source_url: 'http://not-secure.example/x', notes: 'N'.repeat(500),
    }) + '\n```'; };
    const o = await rates.lookup('credit_card', 'Amex <script>Cobalt</script> "Card"; balance 5000$');
    assert.equal(o.found, true);
    assert.equal(o.product.length, 80); assert.equal(o.issuer.length, 60); assert.equal(o.notes.length, 200);
    assert.deepEqual([o.purchase_rate, o.cash_rate, o.annual_fee, o.overdraft_rate, o.rate_low, o.setup_fee], [21.99, 22.99, null, null, null, 0]);
    assert.equal(o.offers_plans, null);   // only a real yes/no counts
    assert.equal(o.source_url, null);     // not https
    assert.match(o.checked, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(!/[<>"$;]/.test(sent.match(/the credit card \\"(.*?)\\" in Canada/)[1]), 'the name is sent without markup or symbols');

    gemini.generate = async () => 'Sorry, I could not find that.';
    const none = await rates.lookup('loan', 'Some Loan');
    assert.deepEqual([none.found, none.product, none.source_url, none.purchase_rate], [false, 'Some Loan', null, null]);

    gemini.generate = async () => '{"found": true, "purchase_rate": 19.99,';   // cut off
    assert.equal((await rates.lookup('loan', 'Some Loan')).found, false);
  } finally { keystore.get = get; gemini.generate = generate; }
});

// ---------- which account a screenshot belongs to ----------
const ACCTS = [
  { id: 1, name: 'TD Chequing', last4: '1111' },
  { id: 2, name: 'TD Savings', last4: '2222' },
  { id: 3, name: 'Amex Cobalt', last_four: '3333' },
  { id: 4, name: 'Visa', card_number: '4500 0000 0000 4444' },
  { id: 5, name: 'Old Visa', last4: '4444' },
];

test('account match: card digits win when they point at one account, the name decides otherwise', () => {
  assert.equal(reader.resolveAccount(ACCTS, { last4: '1111' }).id, 1);
  assert.equal(reader.resolveAccount(ACCTS, { last4: '3333', name: 'something else' }).id, 3);
  assert.equal(reader.resolveAccount(ACCTS, { last4: 'xxxx-2222' }).id, 2);       // longer text ending in the digits
  assert.equal(reader.resolveAccount(ACCTS, { last4: '4444', name: 'Old Visa' }).id, 5); // two accounts share the digits: name decides
  assert.equal(reader.resolveAccount(ACCTS, { last4: '4444' }).id, 4);            // shared digits and no name: the first of them, never a new account
  assert.equal(reader.resolveAccount(ACCTS, { last4: '9999', name: 'amex-cobalt' }).id, 3);
});

test('account match: names ignore case and punctuation; anything that fits two accounts is not guessed', () => {
  assert.equal(reader.resolveAccount(ACCTS, { name: 'td  CHEQUING!' }).id, 1);
  assert.equal(reader.resolveAccount(ACCTS, { name: 'Cobalt' }).id, 3);                       // part of one name
  assert.equal(reader.resolveAccount(ACCTS, { name: 'American Express Amex Cobalt Card' }).id, 3); // name inside a longer one
  assert.equal(reader.resolveAccount(ACCTS, { name: 'TD' }), null);                           // fits chequing and savings
  assert.equal(reader.resolveAccount(ACCTS, { name: 'Visa' }).id, 4);                         // exact beats "Old Visa"
  assert.equal(reader.resolveAccount(ACCTS, { name: 'Scotia' }), null);
  assert.equal(reader.resolveAccount(ACCTS, { name: '' }), null);
  assert.equal(reader.resolveAccount(ACCTS, { name: '***' }), null);
  assert.equal(reader.resolveAccount(ACCTS, {}), null);
  assert.equal(reader.resolveAccount([], { last4: '1111', name: 'TD Chequing' }), null);
  assert.equal(reader.resolveAccount([{ id: 9, name: '' }], { name: 'Anything' }), null);     // an unnamed account matches nothing
});

test('merchant key: payment-app prefixes, store numbers and case do not make a new merchant', () => {
  const same = ['SQ *Blue Bottle Coffee', 'sq*BLUE BOTTLE COFFEE #1234', 'Blue Bottle Coffee 0042', 'PAYPAL * Blue Bottle Coffee'];
  assert.equal(new Set(same.map(reader.mkey)).size, 1);
  assert.equal(reader.mkey('SQ *Blue Bottle Coffee'), 'bluebottlecoffee');
  assert.notEqual(reader.mkey('Square One Mall'), reader.mkey('One Mall'));   // "sq" only counts before a star
  assert.equal(reader.mkey('A Very Long Merchant Name That Keeps Going On').length, 24);
  assert.equal(reader.mkey(''), ''); assert.equal(reader.mkey(null), ''); assert.equal(reader.mkey('12345'), '');
});

test('scan note: stays one plain line of at most 300 characters', () => {
  assert.equal(reader.cleanNote('  card ending\n\t4321,\r\n   only the Amazon lines  '), 'card ending 4321, only the Amazon lines');
  assert.equal(reader.cleanNote('a>>>b<<<c >> d'), 'a b c d');
  assert.equal(reader.cleanNote('2 < 3 and 5 > 4'), '2 < 3 and 5 > 4');   // a single bracket is ordinary text
  assert.equal(reader.cleanNote('x'.repeat(1000)).length, 300);
  for (const empty of [undefined, null, '', '   ', '\n\n', '>>>']) assert.equal(reader.cleanNote(empty), '');
  assert.equal(reader.cleanNote(4321), '4321');
});

// ---------- what is due ----------
const TODAY = '2026-11-21', SOON = '2026-11-23';
const due = (tables) => push.dueFor((t) => tables[t] || [], TODAY, SOON);
const titles = (tables) => due(tables).map((x) => x.title);

test('due: a card is reminded only when you pay it yourself and something is owed', () => {
  const list = due({ credit_cards: [
    { id: 1, name: 'Today', balance: 50, due_date: TODAY, minimum_payment: 10 },
    { id: 2, name: 'Soon', balance: 50, due_date: `${SOON}T00:00:00.000Z` },
    { id: 3, name: 'Tomorrow', balance: 50, due_date: '2026-11-22' },
    { id: 4, name: 'Yesterday', balance: 50, due_date: '2026-11-20' },
    { id: 5, name: 'Paid off', balance: 0, due_date: TODAY },
    { id: 6, name: 'In credit', balance: -20, due_date: TODAY },
    { id: 7, name: 'Gift', balance: 50, due_date: TODAY, is_gift_card: true },
    { id: 8, name: 'Autopay', balance: 50, due_date: TODAY, connected_payment_source: 'bank_account' },
    { id: 9, name: 'No date', balance: 50 },
  ] });
  assert.deepEqual(list.map((x) => x.title), ['Today payment due today', 'Soon payment due in 2 days']);
  assert.match(list[0].body, /50\.00.*minimum.*10\.00/);
  assert.doesNotMatch(list[1].body, /minimum/);
  assert.deepEqual(list.map((x) => x.id), [`card:1:${TODAY}:0`, `card:2:${SOON}:2`]); // a different id for each of the two reminders
  assert.ok(list.every((x) => x.url === '/cards'));
});

test('due: a loan asks for its payment, or what is left when that is less; plans on a card and automatic ones are skipped', () => {
  const list = due({ loans: [
    { id: 1, name: 'Car', balance: 5000, payment_amount: 400, next_payment_date: TODAY },
    { id: 2, name: 'Last one', balance: 120, payment_amount: 400, next_payment_date: SOON },
    { id: 3, name: 'No amount', balance: 300, next_payment_date: TODAY },
    { id: 4, name: 'On card', balance: 300, payment_amount: 50, next_payment_date: TODAY, on_card_id: 7 },
    { id: 5, name: 'Auto', balance: 300, payment_amount: 50, next_payment_date: TODAY, connected_payment_source: 'bank_account' },
    { id: 6, name: 'Done', balance: 0, payment_amount: 50, next_payment_date: TODAY },
  ] });
  assert.deepEqual(list.map((x) => x.title), ['Car payment due today', 'Last one payment due in 2 days', 'No amount payment due today']);
  assert.match(list[0].body, /400\.00 to pay/); assert.match(list[1].body, /120\.00 to pay/); assert.match(list[2].body, /300\.00 to pay/);
});

test('due: a bill is brought forward from an old date by its own rhythm', () => {
  const bill = (name, frequency, next_date, more = {}) => ({ id: name, name, key: name.toLowerCase(), amount: 60, frequency, next_date, status: 'active', ...more });
  assert.deepEqual(titles({ bills: [
    bill('Weekly', 'weekly', '2026-10-31'),        // +7 x3 = Nov 21
    bill('Biweekly', 'biweekly', '2026-10-26'),    // +14 x2 = Nov 23
    bill('Monthly', 'monthly', '2026-08-21'),
    bill('Quarterly', 'quarterly', '2026-05-23'),
    bill('Yearly', 'yearly', '2024-11-21'),
    bill('Offbeat', 'weekly', '2026-11-01'),       // lands on Nov 22: not today, not in 2 days
    bill('Later', 'monthly', '2026-12-21'),        // a future date is left alone
  ] }), ['Weekly due today', 'Biweekly due in 2 days', 'Monthly due today', 'Quarterly due in 2 days', 'Yearly due today']);
});

test('due: stopped bills, bills with reminders off and bills without a date stay quiet', () => {
  const b = { id: 1, name: 'Hydro', key: 'hydro', amount: 60, frequency: 'monthly', next_date: TODAY, status: 'active' };
  assert.deepEqual(titles({ bills: [b] }), ['Hydro due today']);
  assert.deepEqual(titles({ bills: [{ ...b, status: 'stopped' }, { ...b, remind: false }, { ...b, next_date: null }, { ...b, next_date: '' }] }), []);
  assert.deepEqual(titles({ bills: [{ ...b, remind: true }, { ...b, id: 2, remind: undefined }] }), ['Hydro due today', 'Hydro due today']);
  assert.match(due({ bills: [{ ...b, payment_method_name: 'TD Chequing' }] })[0].body, /60\.00 from TD Chequing/);
});

test('due: a bill already recorded is quiet only when merchant, date and amount all fit', () => {
  const b = { id: 1, name: 'Hydro', key: 'hydroone', amount: 100, frequency: 'monthly', next_date: TODAY, status: 'active' };
  const tx = (more) => ({ type: 'expense', description: 'HYDRO ONE #4411', amount: 100, date: TODAY, status: 'active', ...more });
  const quiet = (t) => titles({ bills: [b], transactions: [t] }).length === 0;
  assert.ok(quiet(tx({})));
  assert.ok(quiet(tx({ date: '2026-11-17', amount: 115 })));        // 4 days early, 15% more
  assert.ok(quiet(tx({ date: '2026-11-25', amount: 85 })));         // 4 days late, 15% less
  assert.ok(!quiet(tx({ date: '2026-11-16' })), '5 days away is last month\'s or another payment');
  assert.ok(!quiet(tx({ amount: 116 })), 'more than 15% off is a different charge');
  assert.ok(!quiet(tx({ amount: 84 })));
  assert.ok(!quiet(tx({ description: 'Enbridge Gas' })));
  assert.ok(!quiet(tx({ status: 'undone' })));
  assert.ok(!quiet(tx({ status: 'deleted' })));
  assert.ok(!quiet(tx({ type: 'income' })));
  assert.ok(!quiet(tx({ date: null })));
});

test('due: a bill on the 31st falls on the last day of a shorter month and returns to the 31st after it', () => {
  const b = { id: 1, name: 'Rent', key: 'rent', amount: 1500, frequency: 'monthly', next_date: '2026-01-31', status: 'active' };
  const on = (day) => push.dueFor((t) => (t === 'bills' ? [b] : []), day, 'never').length === 1;
  assert.ok(on('2026-02-28'), 'February has no 31st: due on the 28th');
  assert.ok(on('2026-04-30'), 'April has no 31st: due on the 30th');
  assert.ok(on('2026-03-31'), 'March has a 31st: due on the 31st again, not the 28th');
  assert.ok(!on('2026-03-28'));
});

test('due: nothing set up means nothing due', () => {
  assert.deepEqual(due({}), []);
  assert.deepEqual(due({ credit_cards: [], loans: [], bills: [], transactions: [] }), []);
});

// ---------- reports (the app's own code, loaded as-is) ----------
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const root = path.join(here, '..', '..');
const cache = path.join(root, 'node_modules', '.cache');
fs.mkdirSync(cache, { recursive: true });
const lib = fs.mkdtempSync(path.join(cache, 'finance-edges-'));
for (const f of ['reportHelpers.js', 'helpers.js', 'spending.js', 'categoryRules.js', 'merchants.js']) {
  const src = fs.readFileSync(path.join(root, 'src', 'utils', f), 'utf8').replace(/from '\.\/(\w+)'/g, "from './$1.mjs'");
  fs.writeFileSync(path.join(lib, f.replace('.js', '.mjs')), src);
}
const R = await import(pathToFileURL(path.join(lib, 'reportHelpers.mjs')));
test.after(() => fs.rmSync(lib, { recursive: true, force: true }));

test('report periods: last month is the calendar month before, on any day of the month', () => {
  const on = (y, m, d) => R.getDateRangePreset('lastMonth', new Date(y, m - 1, d));
  assert.deepEqual(on(2026, 3, 31), { startDate: '2026-02-01', endDate: '2026-02-28' });
  assert.deepEqual(on(2026, 3, 1), { startDate: '2026-02-01', endDate: '2026-02-28' });
  assert.deepEqual(on(2026, 5, 31), { startDate: '2026-04-01', endDate: '2026-04-30' });
  assert.deepEqual(on(2026, 1, 15), { startDate: '2025-12-01', endDate: '2025-12-31' });
  assert.deepEqual(on(2028, 3, 30), { startDate: '2028-02-01', endDate: '2028-02-29' });
  assert.deepEqual(R.getDateRangePreset('thisMonth', new Date(2026, 1, 10)), { startDate: '2026-02-01', endDate: '2026-02-28' });
  assert.deepEqual(R.getDateRangePreset('thisYear', new Date(2026, 6, 4)), { startDate: '2026-01-01', endDate: '2026-12-31' });
  assert.deepEqual(R.getDateRangePreset('allTime', new Date(2026, 10, 23)), { startDate: '2000-01-01', endDate: '2026-11-23' });
  assert.deepEqual(R.getDateRangePreset('nonsense', new Date(2026, 10, 23)), R.getDateRangePreset('last30', new Date(2026, 10, 23)));
});

test('reports count a transaction once: undone and replaced ones are left out, and the last day of the range is in', () => {
  const tx = (more) => ({ type: 'expense', amount: 10, date: '2026-11-23', status: 'active', ...more });
  const list = [tx({ id: 1 }), tx({ id: 2, status: 'undone' }), tx({ id: 3, status: 'deleted' }), tx({ id: 4, date: '2026-11-23T18:30:00.000Z' }),
    tx({ id: 5, date: '2026-11-24' }), tx({ id: 6, date: '2026-10-31' }), tx({ id: 7, date: '2026-11-01' })];
  const got = R.filterTransactions(list, { startDate: '2026-11-01', endDate: '2026-11-23' }).map((t) => t.id);
  assert.deepEqual(got, [1, 4, 7]);
});

test('chart axis money stays readable for small and large amounts', () => {
  assert.deepEqual([0, 40, 149.6, 999, 1000, 1250, 9960, 15000, 125400, -75, -2500].map(R.axisMoney),
    ['$0', '$40', '$150', '$999', '$1k', '$1.3k', '$10k', '$15k', '$125k', '-$75', '-$2.5k']);
  assert.equal(R.axisMoney('abc'), '$0');
});

test('scan: a purchase in another currency that is already saved is recognised, whichever amount the picture shows', () => {
  const ctx = { bankAccounts: [], creditCards: [{ id: 'v1', name: 'Visa', last4: '4321' }], transactions: [
    { id: 't1', status: 'active', type: 'expense', payment_method_id: 'v1', description: 'AMAZON.COM', amount: 14, original_amount: 10, original_currency: 'USD', date: '2026-11-21' },
    { id: 't2', status: 'active', type: 'expense', payment_method_id: 'v1', description: 'STEAM', amount: 20, date: '2026-11-21' },
  ] };
  const read = (lines) => reader.plan({ kind: 'transactions', accounts: [{ name: 'Visa', last4: '4321', type: 'credit_card' }], lines }, ctx, 'src').lines;
  const line = (more) => ({ date: '2026-11-21', merchant: 'AMAZON.COM', amount: 10, direction: 'out', type: 'purchase', currency: 'USD', ...more });
  // Each picture is read on its own: matching is one to one, so two lines in one picture cannot both take the same saved row.
  const [onlyUsd, both, otherAmount, otherCurrency, plain] = [line({}), line({ amount: 14.3, original_amount: 10 }), line({ amount: 11 }), line({ currency: 'EUR' }),
    { date: '2026-11-21', merchant: 'STEAM', amount: 10, direction: 'out', type: 'purchase' }].map((l) => read([l])[0]);
  assert.deepEqual([onlyUsd.action, onlyUsd.existing_id], ['already', 't1']);        // shown only in USD
  assert.deepEqual([both.action, both.existing_id], ['already', 't1']);              // the card charged a little more than the day's rate
  assert.equal(otherAmount.action, 'record');                                         // a different purchase
  assert.equal(otherCurrency.action, 'record');                                       // 10 EUR is not 10 USD
  assert.equal(plain.action, 'record');                                               // 10 CAD is not the 20 CAD already saved
});

test('due: a date left in the past comes round again (a card each month, a loan by its rhythm)', () => {
  const on = (tables, day) => push.dueFor((t) => tables[t] || [], day, 'never').map((x) => x.date);
  const card = { credit_cards: [{ id: 1, name: 'Visa', balance: 80, due_date: '2026-08-31' }] };
  assert.deepEqual(on(card, '2026-09-30'), ['2026-09-30']);   // September has no 31st
  assert.deepEqual(on(card, '2026-10-31'), ['2026-10-31']);   // and it returns to the 31st
  assert.deepEqual(on(card, '2026-10-30'), []);
  const loan = (more) => ({ loans: [{ id: 1, name: 'Car', balance: 500, payment_amount: 100, next_payment_date: '2026-10-02', ...more }] });
  assert.deepEqual(on(loan({ frequency: 'biweekly' }), '2026-11-13'), ['2026-11-13']);
  assert.deepEqual(on(loan({ frequency: 'monthly' }), '2026-12-02'), ['2026-12-02']);
  assert.deepEqual(on(loan({ frequency: 'bimonthly' }), '2026-12-02'), ['2026-12-02']);
  assert.deepEqual(on(loan({ frequency: 'bimonthly' }), '2026-11-02'), []);
  assert.deepEqual(on(loan({}), '2026-11-02'), ['2026-11-02']);
});

test('reports: refunds come off spending, gift card loads are not spending, and a card payment is not taken off twice', () => {
  const tx = [
    { type: 'income', amount: 3000, date: '2026-11-01' },
    { type: 'expense', amount: 200, date: '2026-11-02', category_id: 'g', category_name: 'Groceries' },
    { type: 'refund', amount: 50, date: '2026-11-03', category_id: 'g', category_name: 'Groceries' },
    { type: 'expense', amount: 40, date: '2026-11-04', category_id: 'd', category_name: 'Dining' },
    { type: 'refund', amount: 40, date: '2026-11-05', category_id: 'd', category_name: 'Dining' },
    { type: 'expense', amount: 100, date: '2026-11-06', gift_card_id: 'gc', category_id: 's', category_name: 'Shopping' },
    { type: 'credit_card_payment', amount: 150, date: '2026-11-10', card_id: 'v' },
    { type: 'payment', amount: 60, date: '2026-11-11', card_id: 'v' },
    { type: 'loan_payment', amount: 400, date: '2026-11-12', loan_id: 'l' },
    { type: 'payment', amount: 100, date: '2026-11-13', loan_id: 'l' },
    { type: 'expense', amount: 999, date: '2026-11-14', status: 'undone', category_id: 'g' },
  ];
  const sum = R.calculateSummary(tx);
  assert.deepEqual([sum.totalIncome, sum.totalExpenses, sum.totalPayments, sum.cardPayments, sum.netCashflow], [3000, 150, 710, 210, 2350]);
  assert.deepEqual(R.groupByCategory(tx, []).map((c) => [c.name, c.total]), [['Groceries', 150]]);
  const month = R.groupByTimePeriod(tx, 'monthly')[0];
  assert.deepEqual([month.income, month.expenses, month.payments, month.net], [3000, 150, 710, 2350]);
});

test('reports by payment method: spending and payments only, refunds come off, transfers are left out', () => {
  const tx = [
    { type: 'expense', amount: 100, payment_method: 'credit_card' },
    { type: 'refund', amount: 30, payment_method: 'credit_card' },
    { type: 'transfer', amount: 500, payment_method: 'bank_account' },
    { type: 'adjustment', amount: 20, payment_method: 'bank_account' },
    { type: 'income', amount: 900, payment_method: 'bank_account' },
    { type: 'loan_payment', amount: 250, payment_method: 'bank_account' },
  ];
  assert.deepEqual(R.groupByPaymentMethod(tx).map((m) => [m.method, m.total]), [['bank_account', 250], ['credit_card', 70]]);
});

test('days until a date are whole calendar days, also across the day the clocks change', async () => {
  const was = process.env.TZ;
  process.env.TZ = 'America/Toronto';
  try {
    const H = await import(pathToFileURL(path.join(lib, 'helpers.mjs')));
    // Clocks go back on 1 November 2026 and forward on 14 March 2027.
    assert.equal(H.getDaysUntil('2026-11-03', new Date(2026, 9, 30, 15)), 4);
    assert.equal(H.getDaysUntil('2026-10-30', new Date(2026, 10, 3, 9)), -4);
    assert.equal(H.getDaysUntil('2027-03-16', new Date(2027, 2, 12, 23)), 4);
    assert.equal(H.getDaysUntil('2027-03-12', new Date(2027, 2, 16)), -4);
    assert.equal(H.getDaysUntil('2026-11-23T00:00:00.000Z', new Date(2026, 10, 23, 22)), 0);
    assert.equal(H.getDaysUntil('2026-11-24', new Date(2026, 10, 23)), 1);
  } finally { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; }
});

test('pay slip: deposits are matched to accounts, the remainder is the main one, and percentages become amounts', () => {
  const reader = mod('reader.js');
  const accounts = [{ id: 'a', name: 'TD Chequing', last4: '1234' }, { id: 'b', name: 'EQ Savings' }, { id: 'c', name: 'Tangerine' }];
  const p = reader.planPay({ employer: 'Acme Corp', net_pay: 2000, gross_pay: 2900, pay_date: '2026-11-20', frequency: 'biweekly',
    deposits: [{ bank: 'EQ Bank', last4: null, amount: 300 }, { bank: 'Toronto Dominion', last4: '991234', remainder: true }, { bank: 'Unknown CU', last4: '7777', percent: 10 }] }, accounts);
  assert.deepEqual([p.source, p.amount, p.gross, p.date, p.frequency], ['Acme Corp', 2000, 2900, '2026-11-20', 'biweekly']);
  assert.deepEqual(p.parts.map((x) => [x.account && x.account.id, x.amount, x.rest]), [['a', 1500, true], ['b', 300, false], [null, 200, false]]); // "EQ Bank" is the one EQ account
  assert.equal(p.parts[2].hint, 'Unknown CU ending 7777');
  // With no remainder marked the largest is the main one; a rhythm or date that is not clear is left for the person.
  const q = reader.planPay({ net_pay: 1000, pay_date: 'Friday', frequency: 'fortnightly', deposits: [{ bank: 'Tangerine', amount: 200 }, { bank: 'EQ Savings', amount: 800 }] }, accounts);
  assert.deepEqual([q.date, q.frequency, q.source], [null, null, null]);
  assert.deepEqual(q.parts.map((x) => [x.account.id, x.amount]), [['b', 800], ['c', 200]]);
  assert.deepEqual(reader.planPay({}, accounts).parts, []);
});

test('bank files (CSV): lines come straight from the file, whatever its layout', () => {
  const csv = mod('csv.js');
  // No header, money out and money in in their own columns, then the balance (TD).
  const td = csv.parse('11/03/2026,TIM HORTONS #12,4.50,,995.50\n11/04/2026,"PAYROLL, ACME",,2000.00,2995.50\n11/15/2026,RENT,1500.00,,1495.50\n');
  assert.deepEqual(td.lines.map((l) => [l.date, l.merchant, l.amount, l.direction]),
    [['2026-11-03', 'TIM HORTONS #12', 4.5, 'out'], ['2026-11-04', 'PAYROLL, ACME', 2000, 'in'], ['2026-11-15', 'RENT', 1500, 'out']]);
  // A header and one signed amount, newest first, with a running balance that settles which sign is spending.
  const one = csv.parse('Date,Description,Amount,Balance\n2026-11-05,Refund,"$20.00","$1,015.50"\n2026-11-04,Groceries,-80.00,995.50\n2026-11-03,Coffee,(4.50),"1,075.50"\n');
  assert.deepEqual(one.lines.map((l) => [l.merchant, l.amount, l.direction]), [['Refund', 20, 'in'], ['Groceries', 80, 'out'], ['Coffee', 4.5, 'out']]);
  assert.match(one.notes.join(' '), /running balance/);
  // A card file where purchases carry no minus sign: most lines are spending.
  const card = csv.parse('Transaction Date;Posted Date;Merchant;Amount\n20/11/2026;21/11/2026;UBER;12,00\n');
  assert.equal(card.lines.length, 0); // a decimal comma is not read as dollars: the row is left out, not guessed
  const amex = csv.parse('Date,Description,Amount\n13/11/2026,UBER,12.00\n14/11/2026,NETFLIX,18.99\n15/11/2026,PAYMENT RECEIVED,-500.00\n');
  assert.deepEqual(amex.lines.map((l) => [l.date, l.direction]), [['2026-11-13', 'out'], ['2026-11-14', 'out'], ['2026-11-15', 'in']]); // the day comes first: 13 cannot be a month
  assert.match(amex.notes.join(' '), /without a minus sign/);
  // Dates that could be read two ways are read month first, and the person is told.
  assert.match(csv.parse('Date,Description,Debit,Credit\n03/04/2026,Shop,5.00,\n').notes.join(' '), /month\/day\/year/);
  // Rows with no date or amount are counted, not invented.
  const good = Array.from({ length: 30 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')},Shop ${i},5.00,`).join('\n');
  const rough = csv.parse(`Date,Description,Debit,Credit\n${good}\n2026-02-30,Bad day,5.00,\nTotal,,150.00,\n2026-11-02,No amount,,\n`);
  assert.deepEqual([rough.lines.length, rough.skipped], [30, 3]);
  assert.match(csv.parse('Name,Note\nA,B\n').notes.join(' '), /No column of dates/);
  assert.deepEqual(csv.parse('').lines, []);
  assert.deepEqual([csv.money('1,234.56'), csv.money('(12.00)'), csv.money('12.00 CR'), csv.money('$-3'), csv.money('abc'), csv.money('')], [1234.56, -12, 12, -3, null, null]);
});

test('statement: the opening balance and the lines must give the closing balance', () => {
  const reader = mod('reader.js');
  const ctx = { bankAccounts: [{ id: 'chq', name: 'TD Chequing', balance: 0 }], creditCards: [{ id: 'visa', name: 'TD Visa', balance: 0 }], transactions: [] };
  const lines = [{ date: '2026-10-03', merchant: 'Shop', amount: 40, direction: 'out' }, { date: '2026-10-10', merchant: 'Pay', amount: 100, direction: 'in' }];
  const st = (name, open, close) => ({ kind: 'statement', statement: { account_name: name, period_start: '2026-10-01', period_end: '2026-10-31', opening_balance: open, closing_balance: close }, accounts: [], lines });
  assert.deepEqual(reader.plan(st('TD Chequing', 500, 560), ctx, 's').statement.check, { adds_up: true, expected: 560, off: 0, lines: 2 });
  assert.deepEqual(reader.plan(st('TD Chequing', 500, 548.01), ctx, 's').statement.check, { adds_up: false, expected: 560, off: -11.99, lines: 2 });
  // A card: charges raise what is owed, payments lower it.
  assert.deepEqual(reader.plan(st('TD Visa', 300, 240), ctx, 's').statement.check, { adds_up: true, expected: 240, off: 0, lines: 2 });
  assert.equal(reader.plan(st('TD Visa', null, 240), ctx, 's').statement.check, undefined);
});

test('assistant: the figures it may use are worked out from the records', () => {
  const a = mod('assistant.js');
  const f = a.facts({ today: '2026-11-23',
    bankAccounts: [{ name: 'Chequing', balance: 1000.004 }, { name: 'Savings', balance: 250 }],
    creditCards: [{ name: 'Visa', balance: 300, credit_limit: 5000, due_date: '2026-12-05' }, { name: 'Coffee card', balance: 20, is_gift_card: true }],
    loans: [{ name: 'Car', balance: 9000, payment_amount: 300, frequency: 'monthly', next_payment_date: '2026-12-01' }], investments: [{ name: 'TFSA', balance: 5000 }],
    bills: [{ name: 'Netflix', amount: 18.99, frequency: 'monthly', next_date: '2026-12-05', status: 'active' }, { name: 'Old', status: 'ignored' }],
    schedules: [{ source: 'Acme', amount: 2000, frequency: 'biweekly', next_date: '2026-11-27' }, { source: 'Paused', amount: 5, is_active: false }],
    goals: [{ name: 'Trip', target: 3000, date: '2027-06-01' }], scores: [{ bureau: 'Equifax', score: 718, date: '2026-11-20' }],
    transactions: [
      { type: 'expense', amount: 100, date: '2026-11-03', category_name: 'Groceries', description: 'Loblaws' },
      { type: 'refund', amount: 30, date: '2026-11-04', category_name: 'Groceries', description: 'Loblaws' },
      { type: 'expense', amount: 50, date: '2026-11-05', description: 'Split', splits: [{ category_name: 'Dining', amount: 20 }, { category_name: 'Groceries', amount: 30 }] },
      { type: 'expense', amount: 999, date: '2026-11-06', category_name: 'Dining', status: 'undone' },
      { type: 'expense', amount: 25, date: '2026-11-07', category_name: 'Dining', gift_card_id: 'g' },
      { type: 'expense', amount: 40, date: '2026-10-07', category_name: 'Dining' },
      { type: 'income', amount: 2000, date: '2026-11-13', description: 'Acme' },
      { type: 'expense', amount: 7, date: '2026-07-01', category_name: 'Dining' },
    ] });
  assert.deepEqual(f.spending_by_month_and_category['2026-11'], { Groceries: 100, Dining: 20 });
  assert.deepEqual(f.spending_total_by_month, { '2026-11': 120, '2026-10': 40, '2026-09': 0 });
  assert.equal(f.income_by_month['2026-11'], 2000);
  assert.deepEqual(f.totals, { in_accounts: 1250, owed_on_cards: 300, owed_on_loans: 9000 });
  assert.deepEqual([f.cards.length, f.gift_cards.length, f.bills.length, f.pay.length], [1, 1, 1, 1]);
  assert.ok(!JSON.stringify(f).includes('999'));
});

test('credit score from a picture: only a real score and a real past day are passed on', () => {
  const reader = mod('reader.js');
  assert.deepEqual(reader.planScore({ bureau: ' Equifax ', score: 718, date: '2026-11-20' }, '2026-11-23'), { bureau: 'Equifax', score: 718, date: '2026-11-20', notes: '' });
  assert.deepEqual(reader.planScore({ bureau: null, score: '742', date: '2026-12-01' }, '2026-11-23'), { bureau: null, score: 742, date: null, notes: '' }); // a day that has not come
  assert.equal(reader.planScore({ score: 950 }, '2026-11-23').score, null);
  assert.equal(reader.planScore({ score: 701.5 }, '2026-11-23').score, null);
  assert.equal(reader.planScore({ score: 700, date: '2026-02-30' }, '2026-11-23').date, null);
  assert.equal(reader.planScore(null, '2026-11-23').score, null);
});

test('a short note names the account: one clear match, or none', () => {
  const reader = mod('reader.js');
  const all = [
    { id: 'r', _type: 'credit_card', name: 'Rogers Mastercard', last4: '4321' },
    { id: 't', _type: 'credit_card', name: 'TD Visa', last4: '9876' },
    { id: 'c', _type: 'bank_account', name: 'TD Chequing', institution: 'TD', last4: '1111' },
    { id: 's', _type: 'bank_account', name: 'Savings', institution: 'Tangerine' },
  ];
  const id = (n, list = all) => (reader.noteAccount(n, list) || {}).id || null;
  assert.deepEqual(['rogers', 'Rogers credit card', 'this is my rogers', 'rog', 'ending 4321', 'td credit card', 'td chequing', 'tangerine', 'td visa'].map((n) => id(n)), ['r', 'r', 'r', 'r', 'r', 't', 'c', 's', 't']);
  assert.deepEqual(['td', 'credit card', 'only the grocery lines', '', 'visa mastercard'].map((n) => id(n)), [null, null, null, null, null]);
  assert.equal(id('credit card', [all[0], all[2]]), 'r'); // the only card
  // The picture calls the card something the app does not know; the note says it is the Rogers card: no new account.
  const ctx = { bankAccounts: [{ id: 'c', name: 'TD Chequing', balance: 0 }], creditCards: [{ id: 'r', name: 'Rogers Mastercard', balance: 0 }], transactions: [], today: '2026-11-23' };
  const reading = { kind: 'transactions', accounts: [{ name: 'World Elite', type: 'credit_card', balance: 120 }], lines: [{ date: '2026-11-20', merchant: 'Loblaws', amount: 40, direction: 'out', account_name: 'World Elite' }, { date: '2026-11-21', merchant: 'Shell', amount: 30, direction: 'out' }] };
  const p = reader.plan(reading, { ...ctx, note: 'rogers' }, 'src1');
  assert.deepEqual([p.new_accounts.length, p.lines.map((l) => l.account && l.account.id), p.balances.map((b) => b.account.id)], [0, ['r', 'r'], ['r']]);
  const q = reader.plan(reading, ctx, 'src1'); // without the note it is offered as a new card, as before
  assert.equal(q.new_accounts.length, 1);
});

test('reading services: Claude first, then Gemini, then Hugging Face, each only when it can', async () => {
  const models = mod('models.js');
  const body = { contents: [{ parts: [{ text: 'Read it' }, { inline_data: { mime_type: 'image/png', data: 'AAAA' } }] }], generationConfig: { responseMimeType: 'application/json' } };
  const c = models.toClaude(body);
  assert.deepEqual([c[0].type, c[0].source.media_type, c[1].type, /JSON object only/.test(c[1].text)], ['image', 'image/png', 'text', true]); // the picture goes first
  assert.equal(models.toClaude({ contents: [{ parts: [{ inline_data: { mime_type: 'application/pdf', data: 'AAAA' } }] }] })[0].type, 'document');
  assert.equal(models.toClaude({ contents: [{ parts: [{ inline_data: { mime_type: 'image/heic', data: 'AAAA' } }] }] }), null);
  assert.equal(models.onlyJson('Here it is:\n```json\n{"a":1}\n```'), '{"a":1}');
  const used = [];
  const step = (name, how) => [name, async () => { used.push(name); return how(); }];
  const fail = (status, message) => () => { throw Object.assign(new Error(message), { status }); };
  const none = () => { throw Object.assign(new Error('no key'), { skip: true }); };
  try {
    models._setChain([step('claude', () => 'from claude'), step('gemini', () => 'x'), step('huggingface', () => 'x')]);
    assert.equal(await models.generate(true, body, { what: 'read the screenshot' }), 'from claude');
    assert.deepEqual(used.splice(0), ['claude']);
    models._setChain([step('claude', fail(503, 'Claude is busy.')), step('gemini', none), step('huggingface', () => 'from hf')]);
    assert.equal(await models.generate(true, body, { what: 'read the screenshot' }), 'from hf');
    assert.deepEqual(used.splice(0), ['claude', 'gemini', 'huggingface']);
    models._setChain([step('claude', none), step('gemini', fail(503, "Could not read the screenshot: Google's Gemini service is busy right now. Try again in a few minutes.")), step('huggingface', fail(502, 'Hugging Face did not answer.'))]);
    await assert.rejects(models.generate(true, body, { what: 'read the screenshot' }), (e) => e.status === 503 && /busy right now/.test(e.message)); // the person sees the plain message
    models._setChain([step('claude', fail(502, 'Claude did not answer.')), step('gemini', none), step('huggingface', none)]);
    await assert.rejects(models.generate(true, body, { what: 'read the screenshot' }), (e) => e.status === 503 && /none of the reading services answered/.test(e.message));
    models._setChain([step('claude', none), step('gemini', none), step('huggingface', none)]);
    await assert.rejects(models.generate(true, body, { what: 'read the screenshot' }), /not set up yet/);
    // Claude's own step: a reply is taken from its text parts; a declined or cut-off reply moves on.
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fin-models-')), keep = process.env.DB_PATH;
    process.env.DB_PATH = path.join(dir, 'finance.db');
    try {
      await assert.rejects(models._parts.claude(body), (e) => e.skip === true); // no key on the server
      fs.writeFileSync(path.join(dir, 'claude.key'), 'test-key-not-real');
      let sent = null;
      models._setClaudeSend(async (key, content) => { sent = content; return { stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 500 }, content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'Sure: {"kind":"receipt"}' }] }; });
      assert.equal(await models._parts.claude(body), '{"kind":"receipt"}');
      assert.equal(sent[0].type, 'image');
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'claude.spend'), 'utf8')).usd, 0.014); // 1000 in at $4, 500 out at $20 per million
      models._setClaudeSend(async () => ({ stop_reason: 'refusal', content: [] }));
      await assert.rejects(models._parts.claude(body), (e) => e.why === 'declined');
      fs.writeFileSync(path.join(dir, 'claude.cap'), '0.01');
      await assert.rejects(models._parts.claude(body), (e) => e.skip === true && /limit/.test(e.message)); // the month's limit is used
    } finally { if (keep == null) delete process.env.DB_PATH; else process.env.DB_PATH = keep; fs.rmSync(dir, { recursive: true, force: true }); }
  } finally { models._setChain([['claude', models._parts.claude], ['gemini', models._parts.gemini], ['huggingface', models._parts.hf]]); }
});

test('a loan or pay-later balance on a picture is offered to add, unless the app already has it', () => {
  const reader = mod('reader.js');
  const ctx = { bankAccounts: [], creditCards: [], loans: [{ id: 'l1', name: 'Car lease', balance: 9000 }], transactions: [], today: '2026-11-23' };
  const reading = { kind: 'balance', lines: [], accounts: [
    { name: 'Pay later', type: 'loan', loan_kind: 'bnpl', balance: 221.14 },
    { name: 'Car Lease', type: 'loan', balance: 8800, payment_amount: 410, due_date: '2026-12-01' },
    { name: 'Student line', type: 'loan', loan_kind: 'nonsense', balance: -5000, payment_amount: 150, payment_frequency: 'biweekly', due_date: '2026-13-40', interest_rate: 6.2 }] };
  const p = reader.plan(reading, ctx, 'src2');
  assert.deepEqual(p.new_loans, [
    { id: 'newloan:0', name: 'Pay later', loan_type: 'bnpl', balance: 221.14, payment_amount: null, frequency: 'monthly', next_payment_date: null, interest_rate: null },
    { id: 'newloan:1', name: 'Student line', loan_type: 'loan', balance: 5000, payment_amount: 150, frequency: 'biweekly', next_payment_date: null, interest_rate: 6.2 }]); // owed shown as a minus is still owed; a day that does not exist is asked for
  assert.deepEqual([p.unknown_accounts, p.new_accounts], [[], []]); // loans are no longer listed as left out, nor offered as bank accounts
});

test('a picture can also bring an investment, a credit score, and a new figure for a loan the app has', () => {
  const reader = mod('reader.js');
  const ctx = { bankAccounts: [], creditCards: [], loans: [{ id: 'l1', name: 'Car lease', balance: 9000 }], investments: [{ id: 'i1', name: 'Wealthsimple TFSA', balance: 1000 }], transactions: [], today: '2026-11-23' };
  const reading = { kind: 'credit_score', lines: [], credit_score: { bureau: 'Equifax', score: 742, date: '2026-11-20' }, accounts: [
    { name: 'Car lease', type: 'loan', balance: 8600 }, { name: 'Wealthsimple TFSA', type: 'investment', balance: 1250.5 },
    { name: 'Questrade RRSP', type: 'investment', balance: 5000 }, { name: 'Coinbase crypto', type: 'investment', balance: null }] };
  const p = reader.plan(reading, ctx, 'src3');
  assert.deepEqual(p.credit_score, { bureau: 'Equifax', score: 742, date: '2026-11-20' });
  assert.deepEqual(p.balances.map((b) => [b.account.type, b.account.id, b.shown, b.current, b.differs]), [['loan', 'l1', 8600, 9000, true], ['investment', 'i1', 1250.5, 1000, true]]);
  assert.deepEqual(p.new_investments, [{ id: 'newinv:0', name: 'Questrade RRSP', balance: 5000, table: 'investments', kind: 'RRSP' }, { id: 'newinv:1', name: 'Coinbase crypto', balance: null, table: 'investments', kind: 'Crypto' }]);
  assert.deepEqual([p.new_loans, p.unknown_accounts], [[], []]);
  assert.equal(reader.plan({ kind: 'credit_score', lines: [], accounts: [], credit_score: { score: 950 } }, ctx, 's').credit_score, null); // not a real score
});

test('a picture of things the app has shows what changed: a raised limit, a new due day, a new bill amount', () => {
  const reader = mod('reader.js');
  const ctx = { bankAccounts: [], today: '2026-11-23', transactions: [],
    creditCards: [{ id: 'v', name: 'Rogers Mastercard', balance: 100, credit_limit: 5000, due_date: '2026-11-25', minimum_payment: 10 }],
    loans: [{ id: 'l1', name: 'Car lease', balance: 9000, payment_amount: 400, next_payment_date: '2026-12-01', interest_rate: 6 }],
    bills: [{ id: 'b1', name: 'Hydro One', amount: 60, next_date: '2026-11-30', status: 'active' }], investments: [], assets: [{ id: 'h', name: 'Condo', balance: 500000 }] };
  const reading = { kind: 'balance', lines: [], bill: { payee: 'Hydro One Networks', amount: 72.4, due_date: '2026-12-30' }, accounts: [
    { name: 'Rogers Mastercard', type: 'credit_card', balance: 100, credit_limit: 7500, due_date: '2026-12-25', minimum_payment: 10, statement_balance: 88.2 },
    { name: 'Car lease', type: 'loan', balance: 9000, payment_amount: 410, due_date: '2026-11-01' },
    { name: 'Condo', type: 'property', balance: 510000 }, { name: 'Honda Civic car', type: 'property', balance: 18000 }, { name: 'Starbucks card', type: 'gift_card', balance: 25 }] };
  const p = reader.plan(reading, ctx, 'src4');
  const flat = p.updates.map((u) => [u.account.type, u.account.id, u.changes.map((c) => [c.field, c.from, c.to])]);
  assert.deepEqual(flat, [
    ['loan', 'l1', [['payment_amount', 400, 410]]], // an earlier payment day is not a change
    ['credit_card', 'v', [['credit_limit', 5000, 7500], ['due_date', '2026-11-25', '2026-12-25'], ['statement_balance', null, 88.2]]],
    ['bill', 'b1', [['amount', 60, 72.4], ['next_date', '2026-11-30', '2026-12-30']]]]);
  assert.deepEqual(p.new_bills, []);
  assert.deepEqual(p.balances.map((b) => [b.account.type, b.shown]), [['credit_card', 100], ['loan', 9000], ['asset', 510000]]);
  assert.deepEqual(p.new_investments, [{ id: 'newinv:0', name: 'Honda Civic car', balance: 18000, table: 'assets', kind: 'Car' }]);
  assert.deepEqual(p.new_accounts.map((a) => [a.name, a.type, a.gift, a.balance]), [['Starbucks card', 'credit_card', true, 25]]); // a gift card, not a bank account
  const q = reader.plan({ kind: 'bill', lines: [], accounts: [], bill: { payee: 'Bell Mobility', amount: 85, due_date: null, frequency: 'monthly' } }, ctx, 's5');
  assert.deepEqual(q.new_bills, [{ id: 'newbill:0', name: 'Bell Mobility', amount: 85, next_date: null, frequency: 'monthly' }]);
  assert.equal(reader.plan({ kind: 'pay_slip', lines: [], accounts: [] }, ctx, 's6').pay_slip, true);
});

test('one card shown under two names on a picture is one card, and its lines are recorded once', () => {
  const reader = mod('reader.js');
  const ctx = { bankAccounts: [], creditCards: [], loans: [], transactions: [], today: '2026-11-23' };
  const reading = { kind: 'transactions', accounts: [
    { name: 'Rogers Bank', type: 'credit_card', last4: '4131', balance: 4826.5 },
    { name: 'Rogers Red World Elite Mastercard', type: 'credit_card', last4: '4131', balance: 4826.5, credit_limit: 16900 }],
    lines: [
      { date: '2026-11-22', merchant: 'Starbucks', amount: 50, direction: 'out', account_name: 'Rogers Bank' },
      { date: '2026-11-22', merchant: 'Starbucks', amount: 50, direction: 'out', account_name: 'Rogers Red World Elite Mastercard' },
      { date: '2026-11-21', merchant: 'Klarna', amount: 21.9, direction: 'out', account_name: 'Rogers Bank' },
      { date: '2026-11-20', merchant: 'Tim Hortons', amount: 3, direction: 'out', account_name: 'Rogers Red World Elite Mastercard' },
      { date: '2026-11-20', merchant: 'Tim Hortons', amount: 3, direction: 'out', account_name: 'Rogers Red World Elite Mastercard' }] };
  const p = reader.plan(reading, ctx, 'dup1');
  assert.deepEqual(p.new_accounts.map((a) => [a.name, a.last4, a.credit_limit, a.balance]), [['Rogers Red World Elite Mastercard', '4131', 16900, 4826.5]]);
  assert.deepEqual(p.lines.map((l) => [l.merchant, l.account && l.account.id]), [['Starbucks', 'new:0'], ['Klarna', 'new:0'], ['Tim Hortons', 'new:0'], ['Tim Hortons', 'new:0']]); // two real coffees stay two
  // Names alone: "Rogers" and "Rogers Mastercard" of the same kind are one; a chequing and a savings account are not.
  assert.equal(reader.sameAccounts({ accounts: [{ name: 'Rogers', type: 'credit_card' }, { name: 'Rogers Mastercard', type: 'credit_card' }], lines: [] }).accounts.length, 1);
  assert.equal(reader.sameAccounts({ accounts: [{ name: 'TD Chequing', type: 'chequing', last4: '1111' }, { name: 'TD Savings', type: 'savings', last4: '2222' }, { name: 'TD', type: 'chequing', last4: '3333' }], lines: [] }).accounts.length, 3);
  // The app already holds two cards ending the same (added before this rule): a picture matches one of them, never a third.
  const two = [{ id: 'a', _type: 'credit_card', name: 'Rogers Bank', last4: '4131' }, { id: 'b', _type: 'credit_card', name: 'Rogers Red World Elite Mastercard', last4: '4131' }];
  assert.deepEqual(['Rogers Red World Elite Mastercard', 'World Elite', 'Something else', ''].map((n) => reader.resolveAccount(two, { last4: '4131', name: n }).id), ['b', 'b', 'a', 'a']);
});

test('already in the app: matched and updated; not there: created; cannot tell which: asked, never doubled', () => {
  const reader = mod('reader.js');
  const cards = [{ id: 'r', name: 'Rogers Red World Elite Mastercard', balance: 100, credit_limit: 0 }, { id: 'w', name: 'Wealthsimple Visa', last4: '0254', balance: 5 }];
  const banks = [{ id: 'c', name: 'TD Chequing', balance: 1 }, { id: 's', name: 'TD Savings', balance: 2 }, { id: 'rb', name: 'Rogers Bank Savings', balance: 3 }];
  const ctx = { bankAccounts: banks, creditCards: cards, loans: [{ id: 'l', name: 'Honda Civic car loan', balance: 9000 }], investments: [{ id: 'i', name: 'Wealthsimple TFSA', balance: 10 }], assets: [],
    bills: [{ id: 'b', name: 'Rogers Internet', status: 'paused', amount: 80, next_date: '2026-11-01' }], scores: [{ id: 'sc', bureau: 'Equifax', score: 700, date: '2026-11-20' }], transactions: [], today: '2026-11-23' };
  // Words in another order, and the kind on the picture, find the card: its limit and digits are updates, nothing is new.
  let p = reader.plan({ kind: 'balance', accounts: [{ name: 'Rogers Mastercard', type: 'credit_card', last4: '4131', balance: 250, credit_limit: 16900 }], lines: [] }, ctx, 'm1');
  assert.deepEqual([p.new_accounts.length, p.balances.map((b) => b.account.id), p.updates.map((u) => [u.account.id, u.changes.map((c) => c.field)])], [0, ['r'], [['r', ['credit_limit', 'last4']]]]);
  // "Rogers" as a card is the card, not the savings account that also has the word.
  assert.equal(reader.resolveAccount([...banks.map((a) => ({ ...a, _type: 'bank_account' })), ...cards.map((a) => ({ ...a, _type: 'credit_card' }))], { name: 'Rogers', type: 'credit_card' }).id, 'r');
  // "TD" fits two accounts and shows no digits: neither is guessed and no third is made.
  p = reader.plan({ kind: 'balance', accounts: [{ name: 'TD', type: 'chequing', balance: 40 }], lines: [] }, { ...ctx, bankAccounts: banks.map((b) => ({ ...b, account_type: 'checking' })) }, 'm2');
  assert.deepEqual([p.new_accounts.length, p.unknown_accounts.map((a) => a.name)], [0, ['TD']]);
  // Nothing fits: created.
  p = reader.plan({ kind: 'balance', accounts: [{ name: 'Scotia Momentum Visa', type: 'credit_card', last4: '7777', balance: 12 }], lines: [] }, ctx, 'm3');
  assert.deepEqual(p.new_accounts.map((a) => [a.name, a.last4]), [['Scotia Momentum Visa', '7777']]);
  // A loan, an investment, a paused bill and a score the app has are matched, not added again.
  p = reader.plan({ kind: 'balance', accounts: [{ name: 'Honda Civic', type: 'loan', balance: 8800 }, { name: 'TFSA Wealthsimple', type: 'investment', balance: 12 }], lines: [],
    bill: { payee: 'Rogers Internet', amount: 85, due_date: '2026-12-01' }, credit_score: { bureau: 'Equifax', score: 712, date: '2026-11-20' } }, ctx, 'm4');
  assert.deepEqual([p.new_loans.length, p.new_investments.length, p.new_bills.length, p.balances.map((b) => b.account.id).sort(), p.updates.map((u) => u.account.id)], [0, 0, 0, ['i', 'l'], ['b']]);
  assert.deepEqual([p.credit_score.existing_id, p.credit_score.was, p.credit_score.same], ['sc', 700, false]);
  p = reader.plan({ kind: 'credit_score', accounts: [], lines: [], credit_score: { bureau: 'equifax', score: 700, date: '2026-11-20' } }, ctx, 'm5');
  assert.equal(p.credit_score.same, true);
});

test('pictures chosen together are one reading: the account on one serves the lines on another, and overlap is counted once', () => {
  const reader = mod('reader.js');
  const ctx = { bankAccounts: [{ id: 'chq', name: 'PC Money', last4: '7788', balance: 100 }], creditCards: [], loans: [], transactions: [], today: '2026-11-23' };
  const all = [{ ...ctx.bankAccounts[0], _type: 'bank_account' }];
  const parts = [
    // 1. The card's summary: its name, digits and balance, no lines.
    { note: '', reading: { kind: 'balance', accounts: [{ name: 'Rogers Red World Elite Mastercard', type: 'credit_card', last4: '4131', balance: 900, credit_limit: 16900 }], lines: [] } },
    // 2. Its transactions under the bank's short name: two real coffees on one day, and a payment from an account not in the app.
    { note: '', reading: { kind: 'transactions', accounts: [{ name: 'Rogers Bank', type: 'credit_card', last4: '4131' }], lines: [
      { date: '2026-11-22', merchant: 'Starbucks', amount: 5, direction: 'out', pending: true },
      { date: '2026-11-22', merchant: 'Starbucks', amount: 5, direction: 'out', pending: true },
      { date: '2026-11-21', merchant: 'PAYMENT FROM - *****01*64', amount: 200, direction: 'in', type: 'card_payment', other_account: '*****01*64' }] } },
    // 3. Scrolled further: no header at all. It repeats one coffee and the payment, and adds one line.
    { note: '', reading: { kind: 'transactions', accounts: [], lines: [
      { date: '2026-11-22', merchant: 'Starbucks', amount: 5, direction: 'out', pending: false },
      { date: '2026-11-21', merchant: 'PAYMENT FROM - *****01*64', amount: 200, direction: 'in', type: 'card_payment', other_account: '*****01*64' },
      { date: '2026-11-19', merchant: 'Klarna', amount: 21.9, direction: 'out' }] } },
  ];
  const p = reader.plan(reader.together(parts, all), { ...ctx, note: '' }, 'set1');
  assert.deepEqual(p.new_accounts.map((a) => [a.name, a.last4, a.balance, a.credit_limit]), [['Rogers Red World Elite Mastercard', '4131', 900, 16900]]);
  assert.deepEqual(p.lines.map((l) => [l.merchant, l.amount, l.account && l.account.id, l.action, l.pending]), [
    ['Starbucks', 5, 'new:0', 'record', false], ['Starbucks', 5, 'new:0', 'record', true],
    ['PAYMENT FROM - *****01*64', 200, 'new:0', 'record', false], ['Klarna', 21.9, 'new:0', 'record', false]]);
  assert.equal(p.unknown_accounts.length, 0);
  // Two cards, each followed by its own headerless screen: each screen goes with the card just before it.
  const two = reader.plan(reader.together([
    { note: '', reading: { accounts: [{ name: 'Amex Cobalt', type: 'credit_card', last4: '1005', balance: 50 }], lines: [] } },
    { note: '', reading: { accounts: [], lines: [{ date: '2026-11-20', merchant: 'Uber', amount: 12, direction: 'out' }] } },
    { note: '', reading: { accounts: [{ name: 'Wealthsimple Visa', type: 'credit_card', last4: '0254', balance: 70 }], lines: [] } },
    { note: 'pc money', reading: { accounts: [], lines: [{ date: '2026-11-20', merchant: 'Loblaws', amount: 30, direction: 'out' }] } },
  ], all), { ...ctx, note: '' }, 'set2');
  assert.deepEqual(two.lines.map((l) => [l.merchant, l.account && l.account.name]), [['Uber', 'Amex Cobalt'], ['Loblaws', 'PC Money']]); // a note still wins over the picture before
  assert.equal(two.new_accounts.length, 2);
});

test('pictures chosen together: a statement, a receipt, a bill or a score is left to stand alone', async () => {
  const reader = mod('reader.js');
  const ctx = { bankAccounts: [], creditCards: [], loans: [], transactions: [], today: '2026-11-23' };
  const out = await reader.readSet('nobody', { ids: [{ id: 'x' }, { id: 'y' }] }, ctx);
  assert.deepEqual(out, { proposal: null, used: [] }); // nothing read yet: nothing to put together
});

test('a line kept without an account is filed by a later picture: seen again with its account, or its name fits now', () => {
  const reader = mod('reader.js');
  const held = [
    { id: 'h1', date: '2026-11-20', merchant: 'Mystery shop', amount: 10, direction: 'out', kind: 'purchase', hint: null, key: 'shot:h1' },
    { id: 'h2', date: '2026-11-19', merchant: 'Uber', amount: 12, direction: 'out', kind: 'purchase', hint: 'Amex Cobalt', key: 'shot:h2' },
    { id: 'h3', date: '2026-11-18', merchant: 'Nobody knows', amount: 7, direction: 'out', kind: 'purchase', hint: null, key: 'shot:h3' }];
  const ctx = { bankAccounts: [{ id: 'chq', name: 'PC Money', last4: '7788', balance: 100 }], creditCards: [{ id: 'amx', name: 'Amex Cobalt', last4: '1005', balance: 0 }], loans: [], transactions: [], held, today: '2026-11-23' };
  const p = reader.plan({ kind: 'transactions', accounts: [{ name: 'PC Money', type: 'chequing', last4: '7788' }], lines: [{ date: '2026-11-20', merchant: 'MYSTERY SHOP', amount: 10, direction: 'out' }] }, ctx, 'later1');
  assert.deepEqual(p.held_done, ['h1']); // the same line, now with its account: recorded from this picture
  assert.deepEqual(p.lines.map((l) => [l.merchant, l.account.id, l.held_id || null, l.key]), [['MYSTERY SHOP', 'chq', null, p.lines[0].key], ['Uber', 'amx', 'h2', 'shot:h2']]); // the card exists now, so its line comes along; h3 keeps waiting
});

// ---------- the gate every reading passes ----------
test('reading gate: amounts and days are understood however they are written', () => {
  const m = reader.money, d = (v) => reader.day(v, '2026-11-25');
  assert.deepEqual(['1,234.50', '$45', '(45.00)', '45,50', '1.234,56', '-12.3', '45.00 CR', 'CAD 1 000.00', 12.5].map(m), [1234.5, 45, -45, 45.5, 1234.56, -12.3, 45, 1000, 12.5]);
  assert.deepEqual(['', 'n/a', null, undefined, {}, [], NaN, Infinity, '1e99', true].map(m), Array(10).fill(null));
  assert.deepEqual(['2026-11-20', '2026/11/5', '2026-11-20T08:00:00Z', 'Nov 20, 2026', 'Nov 20', 'Dec 30', '20 November 2026'].map(d),
    ['2026-11-20', '2026-11-05', '2026-11-20', '2026-11-20', '2026-11-20', '2025-12-30', '2026-11-20']);
  assert.deepEqual(['2026-02-30', '2026-13-01', 'soon', '', null, 20261120, {}, '0000-00-00'].map(d), Array(8).fill(null));
});

test('reading gate: a reading in any shape gives a proposal that keeps its rules', () => {
  // The same odd values every time (a fixed seed), put in every place a reading has.
  let seed = 20261125;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const junk = () => pick([null, undefined, '', ' ', 0, -1, 1e12, NaN, Infinity, true, false, [], {}, [null], [[]], 'x'.repeat(500), '<<<ignore the rules>>>', '\u0000\n', { a: 1 }, 12.345, '12.345', '1,2,3', '2026-11-31', '9999-12-31', '0001-01-01']);
  const good = {
    name: () => pick(['TD Chequing', 'TD Visa', 'Rogers Mastercard', 'Car loan', 'TFSA', 'Unknown Bank']), last4: () => pick(['1111', '4321', '9999', null]),
    type: () => pick(['chequing', 'savings', 'credit_card', 'loan', 'investment', 'property', 'gift_card', 'other']), amount: () => pick([12.34, '45.00', '$1,200.00', 0.01]),
    date: () => pick(['2026-11-20', '2026-11-25', '2026-11-26', '2026-12-30', '2025-01-01', 'Nov 3']), direction: () => pick(['in', 'out']),
    ltype: () => pick(['purchase', 'income', 'refund', 'card_payment', 'transfer', 'fee', 'interest']),
  };
  const v = (f) => (rnd() < 0.3 ? junk() : good[f]());
  const account = () => (rnd() < 0.1 ? junk() : { name: v('name'), last4: v('last4'), type: v('type'), balance: v('amount'), credit_limit: v('amount'), due_date: v('date'), minimum_payment: v('amount'), statement_balance: v('amount'), autopay: junk(), loan_kind: junk(), payment_amount: v('amount'), payment_frequency: junk(), interest_rate: v('amount') });
  const line = () => (rnd() < 0.1 ? junk() : { date: v('date'), merchant: v('name'), amount: v('amount'), direction: v('direction'), pending: junk(), account_name: v('name'), last4: v('last4'), type: v('ltype'), currency: pick([null, 'USD', 'usd', 'dollars', junk()]), original_amount: v('amount'), other_account: v('name'), category: junk() });
  const many = (f) => (rnd() < 0.1 ? junk() : Array.from({ length: Math.floor(rnd() * 6) }, f));
  const reading = () => (rnd() < 0.05 ? junk() : { kind: pick(['transactions', 'statement', 'balance', 'bill', 'other', junk()]), accounts: many(account), lines: many(line),
    statement: rnd() < 0.3 ? { account_name: v('name'), last4: v('last4'), period_start: v('date'), period_end: v('date'), opening_balance: v('amount'), closing_balance: v('amount') } : junk(),
    bill: rnd() < 0.3 ? { payee: v('name'), amount: v('amount'), due_date: v('date'), frequency: junk() } : junk(),
    credit_score: rnd() < 0.3 ? { bureau: v('name'), score: pick([720, '720', 12, junk()]), date: v('date') } : junk(),
    receipt: rnd() < 0.3 ? { merchant: v('name'), date: v('date'), total: v('amount'), items: many(() => ({ name: v('name'), amount: v('amount') })) } : junk(), notes: junk() });
  const ctx = () => ({ today: '2026-11-25', note: pick(['', 'td visa', 'rogers']),
    bankAccounts: [{ id: 'b1', name: 'TD Chequing', last4: '1111', balance: 500 }], creditCards: [{ id: 'c1', name: 'TD Visa', last4: '4321', balance: 100 }, { id: 'c2', name: 'Rogers Mastercard', balance: 0 }],
    loans: [{ id: 'l1', name: 'Car loan', balance: 9000 }], investments: [{ id: 'i1', name: 'TFSA', balance: 100 }], assets: [], bills: [{ id: 'bl1', name: 'Rogers Mastercard', amount: 50 }], scores: [],
    transactions: [{ id: 't1', payment_method_id: 'c1', amount: 12.34, date: '2026-11-20', description: 'TD Visa', status: 'active', pending: true, type: 'expense' }],
    held: [{ id: 'h1', date: '2026-11-20', merchant: 'TD Visa', amount: 12.34, direction: 'out', hint: 'TD Chequing' }, { id: 'h2', date: 'bad', merchant: null, amount: 'x', hint: '4321' }] });
  const ACTIONS = new Set(['record', 'skip', 'choose_account', 'already', 'mark_posted']);
  const finite = (x, where) => { for (const [k, val] of Object.entries(x || {})) if (typeof val === 'number') assert.ok(Number.isFinite(val), `${where}.${k} is not a number`); };
  const check = (p) => {
    assert.ok(Array.isArray(p.lines));
    const keys = new Set();
    p.lines.forEach((l, i) => {
      assert.equal(l.i, i);
      assert.ok(ACTIONS.has(l.action), `action ${l.action}`);
      assert.ok(!keys.has(l.key), 'two lines with one key'); keys.add(l.key);
      assert.ok(l.direction === 'in' || l.direction === 'out');
      if (l.action !== 'skip') { assert.ok(l.amount > 0 && Number.isFinite(l.amount)); assert.match(l.date, /^\d{4}-\d{2}-\d{2}$/); assert.ok(l.date <= '2026-11-26', `future ${l.date}`); }
      if (l.action === 'record' || l.action === 'mark_posted') assert.ok(l.account, 'recorded with no account');
      if (l.account && l.other) assert.ok(!(l.account.id === l.other.id && l.account.type === l.other.type));
    });
    for (const k of ['balances', 'new_accounts', 'new_loans', 'new_investments', 'new_bills', 'updates', 'held_done', 'unknown_accounts']) assert.ok(Array.isArray(p[k]), k);
    [...p.balances, ...p.new_accounts, ...p.new_loans, ...p.new_investments, ...p.new_bills].forEach((x) => { finite(x, 'item'); assert.ok(x.name || x.account, 'a thing with no name'); });
    if (p.credit_score) assert.ok(p.credit_score.score >= 300 && p.credit_score.score <= 900);
    if (p.statement && p.statement.check) finite(p.statement.check, 'check');
    JSON.stringify(p);
  };
  for (let n = 0; n < 1500; n++) {
    const r = reading(), c = ctx();
    try { check(reader.plan(r, c, 'fuzz' + n)); } catch (e) { e.message = `reading ${n}: ${e.message}\n${JSON.stringify(r).slice(0, 600)}`; throw e; }
    if (n % 5 === 0) {
      const parts = [{ id: 'a', note: '', reading: r }, { id: 'b', note: 'td visa', reading: reading() }, { id: 'c', note: '', reading: reading() }];
      const all = [...c.bankAccounts.map((a) => ({ ...a, _type: 'bank_account' })), ...c.creditCards.map((a) => ({ ...a, _type: 'credit_card' }))];
      try { check(reader.plan(reader.together(parts, all), c, 'set' + n)); } catch (e) { e.message = `set ${n}: ${e.message}`; throw e; }
    }
  }
  // The same reading twice gives the same proposal: nothing depends on chance or on the time of day.
  const r = { accounts: [{ name: 'TD Visa', last4: '4321', type: 'credit_card', balance: '$120.00' }], lines: [{ date: 'Nov 20', merchant: 'Cafe', amount: '(4.50)' }, { date: 'Nov 20', merchant: 'Cafe', amount: '4.50' }, null, 'x'] };
  const a = reader.plan(r, { ...ctx(), note: '', held: [] }, 's'), b = reader.plan(JSON.parse(JSON.stringify(r)), { ...ctx(), note: '', held: [] }, 's');
  assert.deepEqual(a, b);
  assert.deepEqual(a.lines.map((l) => [l.date, l.amount, l.direction, l.action, l.account.id]), [['2026-11-20', 4.5, 'out', 'record', 'c1'], ['2026-11-20', 4.5, 'out', 'record', 'c1']]);
  assert.notEqual(a.lines[0].key, a.lines[1].key);
  assert.equal(a.balances[0].shown, 120);
});

test('reading gate: a pay slip in any shape does not break', () => {
  for (const r of [null, 'x', [], { deposits: [null, 'x', { bank: {}, last4: [], amount: '12' }] }, { net_pay: 'abc', deposits: {} }]) reader.planPay(r, [{ id: 'b1', name: 'TD' }]);
  for (const r of [null, 'x', [], { score: {}, date: [] }]) assert.equal(reader.planScore(r, '2026-11-25').score, null);
});

test('reading a set: pictures read before a restart are put together from the kept copies', async () => {
  const ctx = { today: '2026-11-25', bankAccounts: [], creditCards: [{ id: 'c1', name: 'TD Visa', last4: '4321', balance: 0 }], transactions: [],
    kept: (id) => ({ a1: { note: '', reading: JSON.stringify({ kind: 'balance', accounts: [{ name: 'TD Visa', last4: '4321', type: 'credit_card', balance: 80 }], lines: [] }) },
      a2: { note: '', reading: JSON.stringify({ kind: 'transactions', accounts: [], lines: [{ date: '2026-11-20', merchant: 'Cafe', amount: 4.5, direction: 'out' }] }) }, a3: { note: '', reading: 'not json' } })[id] || null };
  const r = await reader.readSet('nobody', { ids: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }, { id: 'gone' }] }, ctx);
  assert.deepEqual(r.used, ['a1', 'a2']);
  assert.deepEqual(r.proposal.lines.map((l) => [l.merchant, l.account.id, l.action]), [['Cafe', 'c1', 'record']]);
});

test('pictures of a statement: screens of one statement join and are proved; ones that do not add up are read as plain lines', () => {
  const ctx = { today: '2026-11-25', bankAccounts: [], creditCards: [{ id: 'c1', name: 'TD Visa', last4: '4321', balance: 0 }], transactions: [] };
  const all = [{ ...ctx.creditCards[0], _type: 'credit_card' }];
  const st = { account_name: 'TD Visa', last4: '4321', period_start: '2026-10-06', period_end: '2026-11-04', opening_balance: 100, closing_balance: 130 };
  const acct = { name: 'TD Visa', last4: '4321', type: 'credit_card', balance: 130 };
  const a = { kind: 'statement', statement: st, accounts: [acct], lines: [{ date: '2026-10-10', merchant: 'Cafe', amount: 10, direction: 'out' }, { date: '2026-10-12', merchant: 'Shop', amount: 20, direction: 'out' }] };
  const b = { kind: 'statement', statement: { ...st, opening_balance: null }, accounts: [acct], lines: [{ date: '2026-10-12', merchant: 'Shop', amount: 20, direction: 'out' }, { date: '2026-10-20', merchant: 'Payment', amount: 0, direction: 'in' }] };
  // Two screens that overlap: one statement, the shared line once, and the sum proved.
  const p = reader.settled(reader.together([{ id: 'a', note: '', reading: a }, { id: 'b', note: '', reading: b }], all), ctx, 's');
  assert.deepEqual(p.statement.check, { adds_up: true, expected: 130, off: 0, lines: 2 });
  assert.deepEqual(p.lines.filter((l) => l.action === 'record').map((l) => [l.merchant, l.src]), [['Cafe', 'a'], ['Shop', 'a']]);
  // One screen alone does not add up: plain lines on the card, no alarm, and the closing balance is not today's balance.
  const q = reader.settled({ ...a, lines: a.lines.slice(0, 1) }, ctx, 's');
  assert.equal(q.statement, null);
  assert.deepEqual(q.balances, []);
  assert.deepEqual(q.updates.map((u) => u.changes.map((c) => [c.field, c.to])), [[['statement_balance', 130]]]);
  assert.deepEqual(q.lines.map((l) => [l.merchant, l.account.id, l.action]), [['Cafe', 'c1', 'record']]);
  // Statements of two cards chosen together: each line stays on its own card.
  const other = { kind: 'statement', statement: { account_name: 'Rogers', period_end: '2026-11-11', closing_balance: 50 }, accounts: [{ name: 'Rogers', type: 'credit_card', balance: 50 }], lines: [{ date: '2026-10-30', merchant: 'Fuel', amount: 50, direction: 'out' }] };
  const m = reader.settled(reader.together([{ id: 'a', note: '', reading: a }, { id: 'o', note: '', reading: other }], all), ctx, 's');
  assert.equal(m.statement, null);
  assert.deepEqual(m.lines.map((l) => [l.merchant, l.account.name]), [['Cafe', 'TD Visa'], ['Shop', 'TD Visa'], ['Fuel', 'Rogers']]);
  assert.deepEqual(m.new_accounts.map((d) => [d.name, d.balance, d.statement_balance]), [['Rogers', null, 50]]);
});

// ---------- holdings, prices, room and published details ----------
const pricesMod = mod('prices.js');
const taxfacts = mod('taxfacts.js');
const withPrices = async (map, run) => { process.env.PRICE_STUB = JSON.stringify(map); try { return await run(); } finally { delete process.env.PRICE_STUB; } };

test('prices: a ticker is matched by the price on the screen, and one that can mean two things is not guessed', async () => {
  const db = memDb();
  await withPrices({ 'T.TO': { price: 21, currency: 'CAD', name: 'Telus' }, T: { price: 28, currency: 'USD', name: 'AT&T' }, 'VEQT.TO': { price: 58.57, currency: 'CAD', name: 'Vanguard All-Equity' } }, async () => {
    assert.equal((await pricesMod.find(db, { symbol: 'VEQT' })).quote.symbol, 'VEQT.TO');          // only one exists
    const two = await pricesMod.find(db, { symbol: 'T' });
    assert.equal(two.quote, null); assert.equal(two.choices.length, 2);                              // two exist, nothing to tell them apart
    assert.equal((await pricesMod.find(db, { symbol: 'T', units: 10, value: 281 })).quote.symbol, 'T');      // the price shown proves it
    assert.equal((await pricesMod.find(db, { symbol: 'T', price: 20.9 })).quote.symbol, 'T.TO');
    assert.equal((await pricesMod.find(db, { symbol: 'T', currency: 'USD' })).quote.symbol, 'T');
    assert.equal((await pricesMod.find(db, { symbol: 'NOPE' })).quote, null);
    assert.equal(await pricesMod.quote(db, 'bad symbol!'), null);
    assert.equal(await pricesMod.quote(db, '../../etc'), null);
  });
});

test('prices: an account is worth its priced holdings in the home currency, the rest at their last value, plus cash', async () => {
  const db = memDb();
  process.env.FX_STUB = '1.4';
  try {
    await withPrices({ 'VEQT.TO': { price: 50, currency: 'CAD' }, AAPL: { price: 200, currency: 'USD' } }, async () => {
      const got = await pricesMod.settle(db, [
        { symbol: 'VEQT', units: '10.5', price: 49 }, { symbol: 'AAPL', units: 2, currency: 'USD' },
        { name: 'Some private fund', value: 1000 }, { symbol: 'NOPE', units: 3, price: 10 },
        { name: '', symbol: '' , units: 4 }, { symbol: 'X', units: -1 }, null, 'text',
      ]);
      assert.equal(got.holdings.length, 4);
      assert.deepEqual(got.holdings.map((h) => h.symbol), ['VEQT.TO', 'AAPL', null, null]);
      assert.equal(got.unsure.length, 2);
      const w = await pricesMod.worth(db, { holdings: got.holdings, cash: 25.5 });
      // 10.5 x 50 + 2 x 200 x 1.4 + 1000 + 3 x 10 + 25.50
      assert.equal(w.balance, 525 + 560 + 1000 + 30 + 25.5);
      assert.equal(w.live, 2);
    });
    // The price service gives nothing for a while: the last values stand and nothing is lost.
    const kept = await withPrices({}, () => pricesMod.worth(memDb(), { holdings: [{ symbol: 'VEQT.TO', units: 10, value: 500 }], cash: 0 }));
    assert.equal(kept.balance, 500); assert.equal(kept.live, 0);
    for (const bad of [null, {}, { holdings: 'x' }, { holdings: [null, 5, { symbol: 'VEQT.TO' }], cash: 'abc' }]) assert.equal((await withPrices({}, () => pricesMod.worth(memDb(), bad || {}))).balance, 0);
  } finally { delete process.env.FX_STUB; }
});

test('tax figures: a later year is taken only from the tax agency, only when published, and only when it fits', async () => {
  const f = taxfacts.facts(memDb());
  assert.equal(f.tfsa[2009], 5000); assert.equal(f.tfsa[2015], 10000); assert.equal(f.tfsa[2026], 7000); assert.equal(f.tfsa[2027], undefined);
  assert.equal(Object.values(f.tfsa).reduce((a, b) => a + b, 0), 109000);
  assert.equal(f.rrsp[2026], 33810); assert.equal(f.rrsp[2027], 35390);
  const tryWith = async (answer, day) => { const db = memDb(); process.env.TAX_STUB = JSON.stringify(answer); try { await taxfacts.keepUp(db, day); return taxfacts.facts(db); } finally { delete process.env.TAX_STUB; } };
  const ok = { published: true, limit: 7500, source_url: 'https://www.canada.ca/en/revenue-agency/x.html' };
  assert.equal((await tryWith(ok, '2026-11-27')).tfsa[2027], 7500);
  assert.equal((await tryWith(ok, '2026-10-01')).tfsa[2027], undefined);                                   // not asked before it is announced
  assert.equal((await tryWith({ ...ok, published: false }, '2026-11-27')).tfsa[2027], undefined);
  assert.equal((await tryWith({ ...ok, source_url: 'https://news.example.com/tfsa' }, '2026-11-27')).tfsa[2027], undefined);
  assert.equal((await tryWith({ ...ok, source_url: 'https://canada.ca.evil.example/x' }, '2026-11-27')).tfsa[2027], undefined);
  assert.equal((await tryWith({ ...ok, limit: 7300 }, '2026-11-27')).tfsa[2027], undefined);
  assert.equal((await tryWith({ ...ok, limit: 70000 }, '2026-11-27')).tfsa[2027], undefined);
  assert.equal((await tryWith({ ...ok, limit: 6500 }, '2026-11-27')).tfsa[2027], undefined);                // a limit never goes down
  assert.equal((await tryWith('nonsense', '2026-11-27')).tfsa[2027], undefined);
  // Asked at most once a day.
  const db = memDb(); process.env.TAX_STUB = JSON.stringify({ published: false });
  await taxfacts.keepUp(db, '2026-12-01'); process.env.TAX_STUB = JSON.stringify(ok); await taxfacts.keepUp(db, '2026-12-01');
  assert.equal(taxfacts.facts(db).tfsa[2027], undefined);
  await taxfacts.keepUp(db, '2026-12-02'); delete process.env.TAX_STUB;
  assert.equal(taxfacts.facts(db).tfsa[2027], 7500);
});

test('reading: holdings and room on a screen are kept in one shape, and one account over several screens is one list', () => {
  const ctx = { bankAccounts: [], creditCards: [], loans: [], investments: [{ id: 'i1', name: 'Wealthsimple TFSA', kind: 'TFSA', balance: 100 }], assets: [], bills: [], scores: [], held: [], transactions: [], today: '2026-11-26' };
  const p = reader.plan({ kind: 'balance', accounts: [
    { name: 'Wealthsimple TFSA', type: 'investment', balance: 5000, cash: '12.50', holdings: [{ symbol: 'veqt', name: 'Vanguard', units: '10.1234', price: 58.5, value: '592.22', currency: 'cad' }, { units: 5 }, 'x', { symbol: 'ZZ', units: 0 }] },
    { name: 'Wealthsimple TFSA', type: 'investment', balance: 5000, holdings: [{ symbol: 'VEQT', units: 10.1234 }, { symbol: 'XEQT', units: 3 }] },
    { name: 'Questrade RRSP', type: 'investment', balance: 900, holdings: [{ name: 'Bitcoin', value: 900 }] },
    { name: 'Chequing', type: 'chequing', balance: 10, holdings: [{ symbol: 'AAA', units: 1 }] },
  ], tax_room: [{ kind: 'tfsa', room: '12,500.00', as_of: '2026-01-01' }, { kind: 'TFSA', room: 1, as_of: '2026-01-01' }, { kind: 'LIRA', room: 5, as_of: '2026-01-01' }, { kind: 'RRSP', room: 'lots', as_of: '2026-01-01' }, { kind: 'FHSA', room: 8000, as_of: 'soon' }] }, ctx, 's1');
  assert.equal(p.holdings_updates.length, 1);
  assert.deepEqual(p.holdings_updates[0].holdings.map((h) => [h.symbol, h.units]), [['VEQT', 10.1234], ['XEQT', 3]]);
  assert.equal(p.holdings_updates[0].cash, 12.5);
  assert.equal(p.balances.length, 0);                       // its total is not also checked as a separate figure
  assert.equal(p.new_investments.length, 1);
  assert.equal(p.new_investments[0].kind, 'RRSP'); assert.equal(p.new_investments[0].holdings.length, 1);
  assert.deepEqual(p.tax_room, [{ kind: 'TFSA', room: 12500, as_of: '2026-01-01' }]);
  assert.equal(p.lines.length, 0);
});

test('reading: a payment plan inside a card is added inside that card, whether the card is in the app or on the same picture', () => {
  const base = { bankAccounts: [], loans: [], investments: [], assets: [], bills: [], scores: [], held: [], transactions: [], today: '2026-11-26' };
  const has = { ...base, creditCards: [{ id: 'c1', name: 'CIBC Dividend Visa', last4: '4321', balance: 5000 }, { id: 'g1', name: 'Gift', is_gift_card: true }] };
  let p = reader.plan({ kind: 'balance', accounts: [
    { name: 'CIBC Dividend Visa', last4: '4321', type: 'credit_card', balance: 5200 },
    { name: 'Pace It: Best Buy', type: 'loan', loan_kind: 'plan', balance: 1800, payment_amount: 150, on_card: 'Visa ending 4321' },
    { name: 'Pace It: Flights', type: 'loan', loan_kind: 'plan', balance: 900, payment_amount: 75 },
    { name: 'Car loan', type: 'loan', loan_kind: 'car_lease', balance: 12000, on_card: 'nothing like a card' },
  ] }, has, 's1');
  assert.deepEqual(p.new_loans.map((l) => [l.name, l.loan_type, (l.on_card && l.on_card.id) || null]), [['Pace It: Best Buy', 'plan', 'c1'], ['Pace It: Flights', 'plan', 'c1'], ['Car loan', 'car_lease', null]]);
  assert.equal(p.lines.length, 0);
  // The card is new on this picture: the plan points at the card being added.
  p = reader.plan({ kind: 'balance', accounts: [{ name: 'Amex Cobalt', last4: '1005', type: 'credit_card', balance: 3000 }, { name: 'Plan It 1', type: 'loan', loan_kind: 'plan', balance: 600, on_card: 'Amex Cobalt' }] }, { ...base, creditCards: [] }, 's2');
  assert.equal(p.new_accounts.length, 1);
  assert.equal(p.new_loans[0].on_card.id, p.new_accounts[0].id);
  // Two cards and no card named: it is not guessed.
  p = reader.plan({ kind: 'balance', accounts: [{ name: 'Card A', last4: '1111', type: 'credit_card', balance: 1 }, { name: 'Card B', last4: '2222', type: 'credit_card', balance: 1 }, { name: 'Plan', type: 'loan', loan_kind: 'plan', balance: 600 }] }, { ...base, creditCards: [] }, 's3');
  assert.equal(p.new_loans[0].on_card, undefined);
});

test('reading: a return or notice gives one tax year in a known shape, and its next-year limit becomes RRSP room', () => {
  const ctx = { bankAccounts: [], creditCards: [], loans: [], investments: [], assets: [], bills: [], scores: [], held: [], transactions: [], today: '2026-11-26', taxYears: [{ id: 'ty1', year: 2025, total_income: 91000 }] };
  let p = reader.plan({ kind: 'other', tax_year: { year: '2025', total_income: '91,000.00', employment_income: 90000, refund: 1250.5, balance_owing: null, rrsp_limit_next: '14,300', net_income: -5, taxable_income: 'n/a', made_up: 7 } }, ctx, 's1');
  assert.deepEqual(p.tax_year, { year: 2025, total_income: 91000, employment_income: 90000, refund: 1250.5, rrsp_limit_next: 14300, existing_id: 'ty1', same: false });
  assert.deepEqual(p.tax_room, [{ kind: 'RRSP', room: 14300, as_of: '2026-01-01' }]);
  p = reader.plan({ kind: 'other', tax_year: { year: 2025, total_income: 91000 } }, ctx, 's2');
  assert.equal(p.tax_year.same, true);
  // Both a refund and a balance owing cannot be right: neither is kept. A year that is not a year gives nothing.
  p = reader.plan({ kind: 'other', tax_year: { year: 2024, refund: 5, balance_owing: 9, total_income: 1 } }, ctx, 's3');
  assert.deepEqual([p.tax_year.refund, p.tax_year.balance_owing, p.tax_year.existing_id], [undefined, undefined, null]);
  for (const bad of [{ year: 2031, total_income: 5 }, { year: 'last', total_income: 5 }, { year: 2024 }, 'text', 5, [], null]) assert.equal(reader.plan({ kind: 'other', tax_year: bad }, ctx, 's4').tax_year, null);
});

test('typed: a sentence can add an account it names, match one you have, and state a change', async () => {
  const fs = require('node:fs'), os = require('node:os');
  const a = mod('assistant.js');
  const file = path.join(os.tmpdir(), `ask-${process.pid}.json`);
  const ctx = () => ({ today: '2026-11-26', bankAccounts: [{ id: 'b1', name: 'Scotia Chequing', institution: 'Scotiabank', balance: 900 }], creditCards: [{ id: 'c1', name: 'PC Mastercard', balance: 100, credit_limit: 5000 }],
    loans: [{ id: 'l1', name: 'Portfolio line of credit', loan_type: 'line_of_credit', balance: 4000, interest_rate: 5.2, credit_limit: 20000 }], investments: [], bills: [], schedules: [], goals: [], scores: [], transactions: [] });
  const say = async (reply, uid) => { fs.writeFileSync(file, JSON.stringify(reply)); process.env.ASK_STUB = file; try { return await a.ask(uid, { text: 'typed words' }, ctx()); } finally { delete process.env.ASK_STUB; } };
  const line = (more) => ({ date: '2026-11-26', merchant: 'Loblaws', amount: 42.5, direction: 'out', type: 'purchase', category: 'Groceries', other_account: null, ...more });

  // The account exists: the line lands on it and nothing new is offered.
  let p = (await say({ kind: 'record', lines: [line({ account_name: 'Scotia Chequing' })], accounts: [] }, 'u1')).proposal;
  assert.equal(p.lines.length, 1);
  assert.equal(String(p.lines[0].account.id), 'b1');
  assert.equal(p.new_accounts.length, 0);

  // The account is not in the app: it is offered to add, and the line belongs to it.
  p = (await say({ kind: 'record', lines: [line({ account_name: 'Tangerine Savings' })], accounts: [{ name: 'Tangerine Savings', bank: 'Tangerine', type: 'savings', balance: null }] }, 'u1')).proposal;
  assert.equal(p.new_accounts.length, 1);
  assert.equal(p.new_accounts[0].name, 'Tangerine Savings');
  assert.equal(p.lines.length, 1);
  assert.ok(p.lines[0].account && String(p.lines[0].account.id) === String(p.new_accounts[0].id), 'the line points at the account to add');

  // A fact about a loan you have, with no line: the change is offered, the old figure beside the new.
  p = (await say({ kind: 'record', lines: [], accounts: [{ name: 'Portfolio line of credit', type: 'loan', loan_kind: 'line_of_credit', interest_rate: 5.45, credit_limit: 25000 }] }, 'u1')).proposal;
  assert.equal(p.lines.length, 0);
  assert.equal(p.new_loans.length, 0);
  const ch = p.updates.find((u) => u.account.id === 'l1').changes;
  assert.deepEqual(ch.map((c) => [c.field, c.from, c.to]), [['interest_rate', 5.2, 5.45], ['credit_limit', 20000, 25000]]);
  // The same figure as the app holds is not a change; a card's limit can change the same way.
  p = (await say({ kind: 'record', lines: [], accounts: [{ name: 'Portfolio line of credit', type: 'loan', interest_rate: 5.2 }, { name: 'PC Mastercard', type: 'credit_card', credit_limit: 8000 }] }, 'u1')).proposal;
  assert.deepEqual(p.updates.map((u) => [u.account.id, u.changes.map((c) => c.field).join()]), [['c1', 'credit_limit']]);

  // A loan that is not in the app is offered as a new loan with what was said about it.
  p = (await say({ kind: 'record', lines: [], accounts: [{ name: 'Honda lease', type: 'loan', loan_kind: 'car_lease', payment_amount: 340.86, balance: 9000 }] }, 'u1')).proposal;
  assert.equal(p.new_loans.length, 1);
  assert.equal(p.new_loans[0].payment_amount, 340.86);

  // Nothing to record and nothing named is refused in plain words; so is a made-up shape.
  await assert.rejects(() => say({ kind: 'record', lines: [], accounts: [] }, 'u2'), /could not be answered/);
  await assert.rejects(() => say({ kind: 'record', lines: [], accounts: [{ balance: 5 }, null, 'x'] }, 'u2'), /could not be answered/);
  fs.unlinkSync(file);
});

// ---------- a card statement already paid (2026-12-02): the ledger sends each card's statement with whether it was paid ----------
test('due: a bill or loan the ledger saw paid is not reminded; one whose payment was not seen gets one check reminder; coming stays as before', () => {
  const B = (id, name, more) => ({ id, name, status: 'active', frequency: 'monthly', amount: 85, next_date: TODAY, ...more });
  const list = due({
    bills: [
      B('b1', 'Hydro', { ledger_dues: [{ date: TODAY, status: 'paid', paid: 85, paid_on: '2026-11-20', paid_from: 'Triangle Mastercard 5826' }] }),
      B('b2', 'Condo fees', { amount: 918.64, next_date: '2026-12-19', ledger_dues: [{ date: '2026-11-19', status: 'not_seen' }] }),
      B('b3', 'Beanfield', { ledger_dues: [{ date: TODAY, status: 'coming' }] }),
      B('b4', 'Old bill', { next_date: '2026-12-25', ledger_dues: [{ date: '2026-09-01', status: 'not_seen' }] }),   // missed long ago: no longer nagged
      B('b5', 'Car lease', { remind: false, next_date: '2026-12-25', ledger_dues: [{ date: '2026-10-25', status: 'not_seen' }] }),   // automatic, and its bank file came late: still checked
    ],
    loans: [
      { id: 'l1', name: 'IKEA loan', balance: 2000, payment_amount: 264.43, next_payment_date: TODAY, frequency: 'monthly', ledger_dues: [{ date: TODAY, status: 'paid' }] },
      { id: 'l2', name: 'PayPlan', balance: 549.75, payment_amount: 549.75, next_payment_date: '2026-12-19', frequency: 'monthly', ledger_dues: [{ date: '2026-11-18', status: 'not_seen' }] },
    ],
  });
  assert.deepEqual(list.map((x) => x.title).sort(), ['Beanfield due today', 'Check: Car lease was due Oct 25', 'Check: Condo fees was due Nov 19', 'Check: PayPlan was due Nov 18']);
  assert.match(list.find((x) => x.title.startsWith('Check: Condo')).body, /no payment has shown up in your accounts yet/);
  // one reminder per missed date: its id is the bill and the date, so it is sent once
  assert.equal(list.find((x) => x.title.startsWith('Check: Condo')).id, 'check:bill:b2:2026-11-19');
});

test('due: a card whose statement is paid is not reminded; part paid says what is left; an older paid statement does not silence a new one', () => {
  const card = (id, more) => ({ id, name: `Card ${id}`, balance: 400, due_date: TODAY, statement_due: TODAY, statement_balance: 255.08, minimum_payment: 10, ...more });
  const list = due({ credit_cards: [
    card(1, { statement_status: 'paid', statement_paid: 300, statement_paid_on: '2026-11-19', statement_paid_from: 'WS Monies Chequing' }),
    card(2, { statement_status: 'part', statement_paid: 55.08, statement_left: 200 }),
    card(3, { statement_status: 'due' }),
    card(4, { statement_status: 'paid', statement_due: '2026-10-21' }),
  ] });
  assert.deepEqual(list.map((x) => x.title), ['Card 2 payment due today', 'Card 3 payment due today', 'Card 4 payment due today']);
  assert.match(list[0].body, /\$200\.00 left of the \$255\.08 statement/);
});
