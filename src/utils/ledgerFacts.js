import { formatCurrency, formatDate } from './helpers';

const short = (d) => formatDate(d).replace(/,?\s*\d{4}$/, '');

// What the ledger read about an account, as short plain sentences (shown muted, read-only).
export function ledgerFacts(a) {
  if (!a) return [];
  const out = [];
  if (Number(a.original_balance) > 0 && a.original_currency) {
    out.push(`${a.original_currency} ${Number(a.original_balance).toLocaleString('en-CA', { maximumFractionDigits: 2 })}${a.rate_date ? ` at the ${short(a.rate_date)} rate` : ''}`);
  }
  if (a.balance_read_date) out.push(`Balance read ${short(a.balance_read_date)}`);
  if (a.confirmed_date) out.push(`Confirmed by the bank ${short(a.confirmed_date)}`);
  if (Number(a.original_principal) > 0) out.push(`Borrowed ${formatCurrency(a.original_principal)}${a.opened ? ` on ${formatDate(a.opened)}` : ''}${a.matures ? `, ends ${formatDate(a.matures)}` : ''}`);
  else if (a.matures) out.push(`Ends ${formatDate(a.matures)}`);
  if (a.limit_source && Number(a.credit_limit) > 0) out.push(`Limit from ${String(a.limit_source).charAt(0).toLowerCase()}${String(a.limit_source).slice(1)}`);
  // A bank account's overdraft as the ledger states it (its limit, or that it has one with the limit not known yet), with its source.
  const od = (a.ledger_facts || {}).overdraft;
  if (od && od.value) out.push(String(od.value));
  return out;
}
