// "$15,000" / "$100 – $15,000" from a program's bountyRange.
//
// bountyRange arrives straight from the API (a Mixed field server-side),
// so nothing here can be trusted: a missing/junk currency used to throw
// inside Intl and take the whole program list down, Infinity rendered
// "$∞", and a min above the max printed the range backwards. Junk ends
// are dropped, an unknown currency shows the plain amount (never an
// invented symbol), and no usable max means no label at all.
const amount = (value) => {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

export function formatBounty(range) {
  const max = amount(range?.max);
  if (max === null) return '';
  const min = amount(range?.min);
  const currency = typeof range?.currency === 'string' ? range.currency.trim().toUpperCase() : '';
  const money = (value) => {
    if (/^[A-Z]{3}$/.test(currency)) {
      try {
        return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 0 }).format(value);
      } catch {
        // Well-formed but unknown to this engine: plain amount below.
      }
    }
    return value.toLocaleString('en-US', { maximumFractionDigits: 0 });
  };
  return min !== null && min < max ? `${money(min)} – ${money(max)}` : money(max);
}
