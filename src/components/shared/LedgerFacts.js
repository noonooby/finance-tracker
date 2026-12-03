import React from 'react';
import { ledgerFacts } from '../../utils/ledgerFacts';

export default function LedgerFacts({ account }) {
  const lines = ledgerFacts(account);
  if (!lines.length) return null;
  return <div className="text-xs text-muted mt-1">{lines.map((t) => <span key={t} className="block">{t}</span>)}</div>;
}
