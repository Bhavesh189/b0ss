/**
 * Cron cycle 2026-12-19 (backend): the FX refresh was the last outbound
 * fetch reading an unbounded res.json() — a misbehaving/compromised rates
 * endpoint could balloon memory on the 1 GB VM inside the 5 s timeout.
 * It also replaced the whole table with whatever arrived (a partial reply
 * blanked INR and every other currency hint) and threw good rates away
 * when time_last_update_unix was junk (Invalid Date -> toISOString threw).
 * Now: 256 KB bounded read, sane rate bounds, live rates merge over the
 * fallback with INR pinned to 1, junk timestamps fall back to now.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
const fx = await import('../src/services/fx.js');

const jsonReply = (obj) => new Response(JSON.stringify(obj), {
  status: 200, headers: { 'Content-Type': 'application/json' },
});

async function waitForLive() {
  for (let i = 0; i < 100; i++) {
    const out = fx.fxRates();
    if (out.source === 'live') return out;
    await new Promise((r) => setTimeout(r, 20));
  }
  return fx.fxRates();
}

test('fx: sane live reply merges over fallback, INR pinned', async () => {
  fx.setFxFetch(async () => jsonReply({
    rates: { USD: 0.012, EUR: 0.0105 }, // partial: no INR, no JPY
    time_last_update_unix: 1766000000,
  }));
  try {
    const out = await waitForLive();
    assert.equal(out.source, 'live');
    assert.equal(out.rates.USD, 0.012);
    assert.equal(out.rates.INR, 1, 'base currency never blanks');
    assert.ok(out.rates.JPY > 0, 'currencies missing from the reply keep fallback rates');
    assert.equal(out.asOf, new Date(1766000000 * 1000).toISOString());
  } finally {
    fx.setFxFetch(null);
  }
});

test('fx: oversized body is refused, fallback stays', async () => {
  const rates = { USD: 0.012, INR: 1 };
  for (let i = 0; i < 60000; i++) rates[`X${String(i).padStart(2, '0')}`] = 1; // ~1.2 MB JSON
  fx.setFxFetch(async () => jsonReply({ rates, time_last_update_unix: 1766000000 }));
  try {
    fx.fxRates(); // kick refresh
    await new Promise((r) => setTimeout(r, 400));
    const out = fx.fxRates();
    assert.equal(out.source, 'approximate', 'oversized body never becomes the live table');
    assert.equal(out.rates.INR, 1);
  } finally {
    fx.setFxFetch(null);
  }
});

test('fx: absurd rates dropped, junk timestamp keeps good rates', async () => {
  fx.setFxFetch(async () => jsonReply({
    rates: { USD: 1e308, EUR: 0.0105, GBP: -3, JPY: 'x' },
    time_last_update_unix: 'not-a-number',
  }));
  try {
    // USD is absurd -> dropped -> no usable USD -> whole reply refused,
    // fallback stays (never display a 1e308 hint).
    fx.fxRates();
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(fx.fxRates().source, 'approximate');
  } finally {
    fx.setFxFetch(null);
  }

  fx.setFxFetch(async () => jsonReply({
    rates: { USD: 0.012, EUR: 1e308 },
    time_last_update_unix: 'not-a-number',
  }));
  try {
    const out = await waitForLive();
    assert.equal(out.source, 'live', 'junk timestamp does not throw good rates away');
    assert.equal(out.rates.USD, 0.012);
    assert.ok(out.rates.EUR < 1, 'absurd EUR dropped, fallback kept');
    assert.ok(!Number.isNaN(Date.parse(out.asOf)), 'asOf is a real date');
  } finally {
    fx.setFxFetch(null);
  }
});
