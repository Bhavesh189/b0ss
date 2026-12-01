// "Up to $15,000" / "$100 – $15,000" from a program's bountyRange
const money = (amount, currency) => new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 0 }).format(amount);

export function formatBounty(range) {
  if (!range?.max) return '';
  const max = money(range.max, range.currency);
  return range.min ? `${money(range.min, range.currency)} – ${max}` : max;
}
