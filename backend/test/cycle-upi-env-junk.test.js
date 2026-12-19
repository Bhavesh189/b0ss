/**
 * Non-stop cycle — manual UPI payee config must be junk-safe at source.
 * config.UPI_ID / UPI_PAYEE_NAME came from env raw: a whitespace-only or
 * malformed UPI_ID still enabled payments (manualEnabled only checked
 * Boolean), so createTopup handed out a QR/link paying a blank or
 * unpayable id while the screen showed it as the payee, and an unbounded
 * payee name rode into every link. An env typo must never sell: junk id
 * = payments unavailable, padded valid id = trimmed exact, payee name
 * trimmed/capped with the B0SS fallback. Valid config stays exact.
 * Zero confirmed bugs; no hunt run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.PAYMENT_PROVIDER = 'manual_upi';
process.env.UPI_ID = 'boss-test@ibl';
process.env.UPI_PAYEE_NAME = 'B0SS';

const { reloadConfig } = await import('../src/config/env.js');
const { gatewayConfigured, upiLink, getWallet, createTopup } = await import('../src/services/payments.js');

function setEnv(upiId, payeeName) {
  process.env.UPI_ID = upiId;
  process.env.UPI_PAYEE_NAME = payeeName;
  reloadConfig();
}
const params = (link) => new URL(link.replace('upi://pay?', 'https://x/?')).searchParams;

test('valid UPI config exact', () => {
  setEnv('boss-test@ibl', 'B0SS');
  assert.equal(gatewayConfigured(), 'manual_upi');
  const q = params(upiLink({ amountMinor: 49900, ref: 'PAY-7KQ2MX' }));
  assert.equal(q.get('pa'), 'boss-test@ibl');
  assert.equal(q.get('pn'), 'B0SS');
  assert.equal(q.get('am'), '499.00');
  assert.equal(q.get('cu'), 'INR');
  assert.equal(q.get('tn'), 'B0SS PAY-7KQ2MX');
});

test('padded valid UPI id trims to the exact payee', () => {
  setEnv('  boss.test_1@okhdfcbank  ', '  My Shop  ');
  assert.equal(gatewayConfigured(), 'manual_upi');
  const q = params(upiLink({ amountMinor: 9900, ref: 'PAY-AAAAAA' }));
  assert.equal(q.get('pa'), 'boss.test_1@okhdfcbank');
  assert.equal(q.get('pn'), 'My Shop');
});

test('junk UPI id never enables payments', async () => {
  for (const junk of ['   ', 'not-a-upi', 'a@b&am=0.01', 'a b@ibl', '@ibl', 'boss@', 'boss@@ibl',
    'boss@i', `${'a'.repeat(65)}@ibl`, 'boss@ibl/evil', 'boss@ibl?x=1', 'boss@ibl#x', '']) {
    setEnv(junk, 'B0SS');
    assert.equal(gatewayConfigured(), null, `UPI_ID=${JSON.stringify(junk)}`);
    assert.equal((await getWallet({ credits: 0 })).paymentsAvailable, false, `UPI_ID=${JSON.stringify(junk)}`);
    await assert.rejects(createTopup('507f1f77bcf86cd799439011', { packId: 'starter', region: 'IN' }),
      undefined, `UPI_ID=${JSON.stringify(junk)}`);
  }
});

test('payee name bounded, control-free, B0SS fallback', () => {
  setEnv('boss-test@ibl', 'x'.repeat(500));
  assert.equal(params(upiLink({ amountMinor: 100, ref: 'PAY-AAAAAA' })).get('pn').length, 60);
  setEnv('boss-test@ibl', 'Bad\tName\nHere');
  assert.equal(params(upiLink({ amountMinor: 100, ref: 'PAY-AAAAAA' })).get('pn'), 'BadNameHere');
  setEnv('boss-test@ibl', '   ');
  assert.equal(params(upiLink({ amountMinor: 100, ref: 'PAY-AAAAAA' })).get('pn'), 'B0SS');
  setEnv('boss-test@ibl', 'B0SS');
});
