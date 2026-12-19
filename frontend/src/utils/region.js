/*
  Where is the user paying from? Best effort, from the browser only:
    1. timezone Asia/Kolkata (or the old name Asia/Calcutta) -> India
    2. otherwise the locale's region (en-IN, hi-IN -> India; en-US -> US …)
  Used for two things:
    - India: show the UPI QR (payments are India-only for now)
    - everyone else: show "payments coming soon" and pack prices converted to
      their own currency (approximate; the real price is in INR)
  Nothing here is a security check: the server only takes UPI in INR anyway.
*/

const INDIA_ZONES = new Set(['Asia/Kolkata', 'Asia/Calcutta']);

// Region -> currency for the "≈" hint. Anything missing falls back to USD.
const EURO = ['AT', 'BE', 'CY', 'DE', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PT', 'SI', 'SK'];
const CURRENCY_BY_REGION = Object.assign(Object.create(null), {
  IN: 'INR', US: 'USD', GB: 'GBP', AE: 'AED', SA: 'SAR', QA: 'QAR', KW: 'KWD', OM: 'OMR', BH: 'BHD', CA: 'CAD', AU: 'AUD',
  NZ: 'NZD', SG: 'SGD', HK: 'HKD', JP: 'JPY', CN: 'CNY', KR: 'KRW', MY: 'MYR', ID: 'IDR', PH: 'PHP', TH: 'THB', VN: 'VND',
  PK: 'PKR', BD: 'BDT', NP: 'NPR', LK: 'LKR', ZA: 'ZAR', NG: 'NGN', KE: 'KES', EG: 'EGP', BR: 'BRL', MX: 'MXN', AR: 'ARS',
  CH: 'CHF', SE: 'SEK', NO: 'NOK', DK: 'DKK', PL: 'PLN', CZ: 'CZK', HU: 'HUF', TR: 'TRY', RU: 'RUB', IL: 'ILS', UA: 'UAH',
  ...Object.fromEntries(EURO.map((r) => [r, 'EUR'])),
});

function timeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

function localeRegion() {
  const tags = typeof navigator !== 'undefined' ? [...(navigator.languages || []), navigator.language].filter(Boolean) : [];
  for (const tag of tags) {
    try {
      const region = new Intl.Locale(tag).maximize().region;
      if (region) return region.toUpperCase();
    } catch {
      /* ignore bad tags */
    }
  }
  return '';
}

/** Two-letter region code, e.g. "IN" or "US" ('' when unknown). */
export function detectRegion() {
  if (INDIA_ZONES.has(timeZone())) return 'IN';
  return localeRegion();
}

export const isIndia = (region = detectRegion()) => region === 'IN';

/** The user's own currency code for the "≈" price hint. */
export function localCurrency(region = detectRegion()) {
  return CURRENCY_BY_REGION[region] || 'USD';
}

/**
 * "≈ $5.95" for an INR amount in paise, using the server's rate table
 * (units per 1 INR). Returns null when no rate is known.
 */
export function approxInCurrency(amountPaise, currency, fx) {
  const rate = fx?.rates?.[currency];
  if (currency === 'INR' || !/^[A-Z]{3}$/.test(currency || '')) return null;
  if (!Number.isFinite(rate) || rate <= 0) return null;
  if (!Number.isFinite(amountPaise) || amountPaise < 0) return null;
  const value = (amountPaise / 100) * rate;
  if (!Number.isFinite(value)) return null;
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: value >= 100 ? 0 : 2 }).format(value);
  } catch {
    return `${value.toFixed(2)} ${currency}`;
  }
}
