/**
 * Approximate exchange rates for the "≈ your currency" hint next to pack
 * prices. Display only: the real charge is always in INR over UPI.
 *
 * Rates are "units of currency X per 1 INR". A built-in table (rough
 * values, Dec 2026) is used until a live fetch succeeds; the live table
 * (FX_RATES_URL, a free no-key endpoint) is refreshed at most every 12 hours
 * in the background, so the wallet never waits on it.
 */
import { config } from '../config/env.js';
import { logger } from '../lib/logger.js';

const FALLBACK = {
  INR: 1, USD: 0.0118, EUR: 0.0102, GBP: 0.0089, AED: 0.0434, SAR: 0.0443, QAR: 0.043, KWD: 0.0036, OMR: 0.0045, BHD: 0.0044,
  CAD: 0.0165, AUD: 0.0181, NZD: 0.0201, SGD: 0.0153, HKD: 0.092, JPY: 1.78, CNY: 0.084, KRW: 16.4, MYR: 0.05, IDR: 195,
  PHP: 0.68, THB: 0.39, VND: 300, PKR: 3.3, BDT: 1.43, NPR: 1.6, LKR: 3.5, ZAR: 0.21, NGN: 17.5, KES: 1.52, EGP: 0.58,
  BRL: 0.065, MXN: 0.215, ARS: 12, CHF: 0.0094, SEK: 0.112, NOK: 0.119, DKK: 0.076, PLN: 0.043, CZK: 0.256, HUF: 4.1,
  TRY: 0.49, RUB: 0.95, ILS: 0.039, UAH: 0.49,
};
const MAX_AGE_MS = 12 * 3600 * 1000;

let cache = { rates: FALLBACK, asOf: null, source: 'approximate' };
let fetchedAt = 0;
let inFlight = null;

async function refresh() {
  if (!config.FX_RATES_URL || config.NODE_ENV === 'test') return;
  try {
    const res = await fetch(config.FX_RATES_URL, { signal: AbortSignal.timeout(5000) });
    const body = await res.json();
    if (!res.ok || !body?.rates || typeof body.rates.USD !== 'number') throw new Error(`bad response ${res.status}`);
    const rates = {};
    for (const [code, value] of Object.entries(body.rates)) if (/^[A-Z]{3}$/.test(code) && Number.isFinite(value) && value > 0) rates[code] = value;
    cache = { rates, asOf: new Date((body.time_last_update_unix ?? Date.now() / 1000) * 1000).toISOString(), source: 'live' };
  } catch (err) {
    logger.warn({ err: err.message }, 'fx refresh failed; using approximate rates');
  } finally {
    fetchedAt = Date.now();
  }
}

/** Current table (never blocks; kicks off a background refresh when stale). */
export function fxRates() {
  if (Date.now() - fetchedAt > MAX_AGE_MS && !inFlight) {
    inFlight = refresh().finally(() => {
      inFlight = null;
    });
  }
  return { base: 'INR', ...cache };
}
