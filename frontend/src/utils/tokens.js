// Values here come straight from API payloads; junk (older build,
// partial response) must render as zero / a dash, never crash a screen
// or print NaN/Infinity.
const finiteNumber = (value) => {
  if (typeof value !== 'number' && typeof value !== 'string') return NaN;
  if (typeof value === 'string' && !value.trim()) return NaN;
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
};
const nonNegative = (value) => {
  const n = finiteNumber(value);
  return Number.isNaN(n) || n < 0 ? 0 : n;
};

// Token counts for people: 1,250 / 12.5K / 1.5M (Indian digit grouping for small numbers)
export function formatTokens(value) {
  const n = Math.floor(nonNegative(value));
  if (n < 10_000) return n.toLocaleString('en-IN');
  // Rounding must not print "1000K" / "1000M" just below a tier: promote
  // to the next suffix when the rounded value reaches 1000.
  const tiers = [[1_000, 'K'], [1_000_000, 'M'], [1_000_000_000, 'B']];
  let tier = n >= 1_000_000_000 ? 2 : n >= 1_000_000 ? 1 : 0;
  let shown = trim(n / tiers[tier][0]);
  while (Number(shown) >= 1000 && tier < tiers.length - 1) {
    tier += 1;
    shown = trim(n / tiers[tier][0]);
  }
  return `${shown}${tiers[tier][1]}`;
}

const trim = (x) => (x >= 100 ? Math.round(x) : Math.round(x * 10) / 10).toString();

// AI cost in USD (a plain number, not minor units): 4 decimals under $1 —
// a typical call costs a fraction of a cent — 2 decimals otherwise.
export function formatUsd(value) {
  const v = nonNegative(value);
  return `$${v.toFixed(v < 1 ? 4 : 2)}`;
}

// Amounts are in the smallest currency unit (paise for INR), as in the API.
// A missing/junk amount is a dash; an unknown currency shows the plain
// amount rather than throwing or inventing a symbol.
export function formatMoney(money) {
  const amount = finiteNumber(money?.amount);
  if (Number.isNaN(amount)) return '—';
  const minor = Math.trunc(amount);
  const currency = typeof money?.currency === 'string' ? money.currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(currency)) {
    return (minor / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: minor % 100 ? 2 : 0 }).format(minor / 100);
  } catch {
    return (minor / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
}
