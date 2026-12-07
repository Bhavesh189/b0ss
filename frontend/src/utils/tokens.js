// Token counts for people: 1,250 / 12.5K / 1.5M (Indian digit grouping for small numbers)
export function formatTokens(value) {
  const n = Number(value) || 0;
  if (n >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (n >= 10_000) return `${trim(n / 1_000)}K`;
  return n.toLocaleString('en-IN');
}

const trim = (x) => (x >= 100 ? Math.round(x) : Math.round(x * 10) / 10).toString();

// AI cost in USD (a plain number, not minor units): 4 decimals under $1 —
// a typical call costs a fraction of a cent — 2 decimals otherwise.
export function formatUsd(value) {
  const v = Number(value) || 0;
  return `$${v.toFixed(v < 1 ? 4 : 2)}`;
}

// Amounts are in the smallest currency unit (paise for INR), as in the API
export const formatMoney = ({ amount, currency }) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: amount % 100 ? 2 : 0 }).format(amount / 100);
