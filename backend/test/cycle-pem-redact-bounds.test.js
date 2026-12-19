/**
 * PEM private-key redaction must fail closed at any size: the old pattern
 * only matched when the END marker (or end of text) fell within 10,000
 * chars of BEGIN, so a longer key — or an unterminated key in a long
 * target response — matched nothing at all and the whole key reached
 * logs/evidence verbatim. Redaction is the last line before disk, so
 * size must never turn it off.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const { redactSecrets, redactForLog } = await import('../src/lib/redact.js');

const pem = (body, label = 'PRIVATE KEY') =>
  `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`;

test('a private key longer than 10k chars is still redacted, surroundings kept', () => {
  const body = 'A'.repeat(20000);
  const out = redactSecrets(`found:\n${pem(body)}\nafter`);
  assert.ok(!out.includes(body.slice(0, 64)), 'key material leaked');
  assert.ok(out.startsWith('found:\n[redacted]'), out.slice(0, 40));
  assert.ok(out.endsWith('\nafter'), out.slice(-20));
});

test('an unterminated long private key is redacted to the end, never leaked', () => {
  const body = 'B'.repeat(50000);
  const out = redactSecrets(`prefix -----BEGIN RSA PRIVATE KEY-----\n${body}`);
  assert.ok(!out.includes(body.slice(0, 64)), 'unterminated key material leaked');
  assert.equal(out, 'prefix [redacted]');
});

test('short keys, two keys in one text, and labelled keys still redact exactly', () => {
  const out = redactSecrets(`a ${pem('shortsecret')} b ${pem('othersecret', 'OPENSSH PRIVATE KEY')} c`);
  assert.equal(out, 'a [redacted] b [redacted] c');
});

test('a certificate next to a key survives; only the key is masked', () => {
  const cert = pem('publiccertmaterial', 'CERTIFICATE');
  const out = redactSecrets(`${pem('C'.repeat(15000))}\n${cert}`);
  assert.ok(!out.includes('C'.repeat(64)), 'key material leaked');
  assert.ok(out.includes(cert), 'certificate must stay readable');
});

test('nested log values carrying a long key are masked too', () => {
  const body = 'D'.repeat(12000);
  const out = redactForLog({ note: `dump ${pem(body)} end` });
  assert.ok(!JSON.stringify(out).includes(body.slice(0, 64)), 'key material leaked via redactForLog');
});

test('a space-padded key label does not dodge redaction', () => {
  const out = redactSecrets(`-----BEGIN ${' '.repeat(900)}PRIVATE KEY-----\nsecretmaterial\n-----END PRIVATE KEY----- tail`);
  assert.ok(!out.includes('secretmaterial'));
  assert.ok(out.endsWith(' tail'));
});

test('ordinary text and a bare BEGIN mention without a key label survive', () => {
  assert.equal(redactSecrets('the report is ready'), 'the report is ready');
  assert.equal(
    redactSecrets('-----BEGIN CERTIFICATE-----\npublic\n-----END CERTIFICATE-----'),
    '-----BEGIN CERTIFICATE-----\npublic\n-----END CERTIFICATE-----',
  );
});
