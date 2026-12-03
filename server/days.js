// Small rules shared by the server and the ledger reader: what a real day is, and whole cents.
// A real calendar day written YYYY-MM-DD (February 31st is not one).
const isDay = (d) => {
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const [y, m, day] = d.split('-').map(Number);
  const x = new Date(Date.UTC(y, m - 1, day));
  return x.getUTCFullYear() === y && x.getUTCMonth() === m - 1 && x.getUTCDate() === day;
};
// Whole cents, halves rounded away from zero and float error ignored (1.005 is 101 cents, -0.125 is -13), so the two
// sides of a transfer always agree.
const cents = (v) => { const n = Number(v || 0) * 100; return Math.sign(n) * Math.round(Math.abs(n) + 1e-7); };
module.exports = { isDay, cents };
