// Works out which of the ledger's rows the app holds differently from the ledger file (category, day, words, notes,
// kind or pairing) and makes the file of corrections for them. The whole ledger file comes in; only what differs goes on.
const fs = require('fs');
const path = require('path');

const S = String;
const rulesNow = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'ledger-rules.json'), 'utf8'));

function differing(d, live, R = rulesNow()) {
  require('./history').refundDays(d);
  const by = new Map(d.lines.map((l) => [S(l.id), l]));
  const grp = new Map();
  for (const l of d.lines) if (l.transfer_id) { if (!grp.has(l.transfer_id)) grp.set(l.transfer_id, []); grp.get(l.transfer_id).push(S(l.id)); }
  const idsOf = (l) => (Array.isArray(l.external_ids) && l.external_ids.length ? l.external_ids : [l.external_id]).map(S);
  // Only a line as it was brought in is compared: one changed or undone in the app is left as the person made it.
  const asIs = (l) => l.source === 'import' && !l.updated_at && !l.undone;
  const counted = ['expense', 'income', 'refund'];
  const lineIds = new Map();
  const want = new Set();
  for (const l of live.lines) {
    if (!asIs(l)) continue;
    const ids = idsOf(l);
    for (const x of ids) lineIds.set(x, ids);
    const known = ids.filter((x) => by.has(x));
    const all = () => known.forEach((x) => want.add(x));
    const first = by.get(ids[0]);
    const groups = new Set(known.map((x) => by.get(x).transfer_id || `alone ${x}`));
    const labels = l.side_labels || {};
    if (known.some((x) => by.get(x).note && !S(l.notes || '').includes(by.get(x).note))) all();
    const said0 = first ? [first.counterparty, first.note].filter(Boolean).join(' · ') || null : null;
    // a note typed here on a line the ledger's row took over stays in front of the ledger's own (server.js importHistory, typed_note)
    const said = l.typed_note ? [l.typed_note, said0].filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(' · ') : said0;
    // A row whose amount changed (a tip or a conversion the statement shows) brings its line along too.
    const moved = first && ids.length === 1 && Math.abs(Math.round(Number(first.amount) * 100)) !== Math.abs(Math.round(Number(l.amount) * 100));
    if (!first || moved || (first.category || null) !== (l.ledger_category || null) || first.date !== l.date || (ids.length > 1 && groups.size > 1)
      || Object.keys(labels).some((x) => by.has(x) && (labels[x] || null) !== (by.get(x).category || null))
      || (said !== (l.notes || null) && counted.includes(l.type))) all();
  }
  // A category the rules name as income or spending is held that way, and one they no longer name is not.
  const earns = new Set((R.income || []).map((s) => s.toLowerCase()));
  const costs = new Set((R.spending || []).map((s) => s.toLowerCase()));
  for (const l of live.lines) {
    if (!asIs(l)) continue;
    const ids = idsOf(l);
    if (ids.length !== 1) continue;
    const r = by.get(ids[0]);
    if (!r || r.transfer_id || !Math.round(r.amount * 100)) continue;
    // The words of a purchase, income or money back are the ledger's words for that row.
    if (counted.includes(l.type) && l.description !== (S(r.description || '').trim().slice(0, 200) || 'No description')) want.add(S(r.id));
    // The purchase a refund reverses, and the day it counts on, are the ledger's.
    if (l.type === 'refund' && ((r.counts_on || null) !== (l.counts_on || null) || S(r.refund_of ?? '') !== S(l.refund_of ?? ''))) want.add(S(r.id));
    const cat = S(r.category || '').toLowerCase();
    const named = S(r.currency || 'CAD').toUpperCase() === 'CAD' && (earns.has(cat) || costs.has(cat));
    const should = !named ? null : earns.has(cat) && r.amount > 0 ? 'income' : r.amount < 0 ? 'expense' : 'refund';
    if ((named && l.type !== should) || (!named && cat.startsWith('investment activity') && counted.includes(l.type))) want.add(S(r.id));
  }
  // Money in under one category is all income or all money back.
  const kinds = new Map();
  for (const l of live.lines) if (l.source === 'import' && (l.type === 'income' || l.type === 'refund')) { if (!kinds.has(l.ledger_category)) kinds.set(l.ledger_category, new Set()); kinds.get(l.ledger_category).add(l.type); }
  for (const l of live.lines) if (asIs(l) && (l.type === 'income' || l.type === 'refund') && kinds.get(l.ledger_category).size > 1) for (const x of idsOf(l)) if (by.has(x)) want.add(x);
  // Rows the file pairs across two accounts are on one line.
  // A split (one side on one account, the other on several) is held as one line per account on the many side; that is its settled shape.
  const settledSplit = (v) => {
    const rows = v.map((x) => by.get(x));
    const outs = rows.filter((r) => Number(r.amount) < 0), ins = rows.filter((r) => Number(r.amount) > 0);
    const one = outs.length === 1 ? outs[0] : ins.length === 1 ? ins[0] : null;
    const rest = one ? (Number(one.amount) < 0 ? ins : outs) : [];
    if (!one || rest.length < 2 || rest.some((r) => r.account === one.account)) return false;
    const per = new Map();
    for (const r of rest) per.set(r.account, [...(per.get(r.account) || []), S(r.id)]);
    const held = [...new Set(v.map((x) => (lineIds.get(x) || [x]).join('|')))].map((k) => k.split('|'));
    if (held.length !== per.size || held.some((ids) => ids.some((x) => !v.includes(x)))) return false;
    if (held.filter((ids) => ids.includes(S(one.id))).length !== 1) return false;
    const mine = [...per.values()].map((ids) => ids.slice().sort().join('|'));
    return held.every((ids) => mine.includes(ids.filter((x) => x !== S(one.id)).sort().join('|')));
  };
  for (const v of grp.values()) if (new Set(v.map((x) => (lineIds.get(x) || [x]).join())).size > 1 && new Set(v.map((x) => by.get(x).account)).size > 1 && !settledSplit(v)) v.forEach((x) => want.add(x));
  // A row the ledger matched to a line typed here comes along, so that line can give way to it (importHistory, app_line).
  for (const l of d.lines) if (l.app_line != null) want.add(S(l.id));
  // A row that is on no line yet comes along, with whatever it pairs with.
  for (const l of d.lines) if (!lineIds.has(S(l.id)) && Math.round(l.amount * 100)) want.add(S(l.id));
  const todo = [...want];
  while (todo.length) {
    const x = todo.pop();
    for (const y of [...(lineIds.get(x) || []), ...(grp.get(by.get(x).transfer_id) || [])]) if (by.has(y) && !want.has(y)) { want.add(y); todo.push(y); }
  }
  const rules = { ...R, refunds: [...new Set([...(R.refunds || []), 'Housing: Rent'])].sort() };
  return { rules, accounts: d.accounts, lines: d.lines.filter((l) => want.has(S(l.id))), schedules: d.schedules || [], refund_days_done: true, ...(d.later_lines ? { later_lines: d.later_lines } : {}),
    // what the ledger asks the person goes through whole on every sync
    ...(Array.isArray(d.questions) ? { questions: d.questions } : {}), ...(Array.isArray(d.room) ? { room: d.room } : {}),
    ...(Array.isArray(d.holdings) ? { holdings: d.holdings, holdings_as_of: d.holdings_as_of } : {}), ...(Array.isArray(d.tax_years) ? { tax_years: d.tax_years } : {}), ...(Array.isArray(d.facts) ? { facts: d.facts } : {}) };
}

module.exports = { differing };
