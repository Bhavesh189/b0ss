/**
 * Cron cycle 2026-12-19 (backend): redaction depth caps returned the RAW
 * subtree once nesting passed the cap (redactForLog >8, redactDeep >6,
 * maskServerSecrets >8), so a credential buried deep in tool args / a
 * logged object / a tool result was stored and shown verbatim. Circular
 * structures came back still circular (JSON.stringify in the logging path
 * throws) with secrets intact. Hash-fragment credentials
 * (#/reset/<token> SPA style) and the `pwd` query param were not masked.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.JWT_SECRET = 'server-secret-value-for-test-1234';

const { redactForLog, redactDeep, maskServerSecrets, redactUrlString } = await import('../src/lib/redact.js');

const nest = (inner, levels) => {
  let v = inner;
  for (let i = 0; i < levels; i += 1) v = { a: v };
  return v;
};

test('redactForLog: credential past the depth cap never leaks raw', () => {
  const out = JSON.stringify(redactForLog(nest({ password: 'hunter2secret' }, 12)));
  assert.ok(!out.includes('hunter2secret'), out);
});

test('redactDeep: bearer token past the depth cap never leaks raw', () => {
  const out = JSON.stringify(redactDeep(nest({ note: 'Bearer abcdefghijklmnop' }, 10)));
  assert.ok(!out.includes('abcdefghijklmnop'), out);
});

test('maskServerSecrets: server secret past the depth cap never leaks raw', () => {
  const out = JSON.stringify(maskServerSecrets(nest({ note: 'leak server-secret-value-for-test-1234 here' }, 12)));
  assert.ok(!out.includes('server-secret-value-for-test-1234'), out);
});

test('circular structures redact safely and stay JSON-serialisable', () => {
  const circ = { password: 'hunter2secret', list: [] };
  circ.self = circ;
  circ.list.push(circ);
  for (const fn of [redactForLog, redactDeep, maskServerSecrets]) {
    JSON.stringify(fn(circ)); // must not throw / stay circular
  }
  // Key-based masking is redactForLog's layer.
  assert.ok(!JSON.stringify(redactForLog(circ)).includes('hunter2secret'));
});

test('shared (non-circular) references still redact fully in both places', () => {
  const shared = { token: 'abc123XYZtokenvalue' };
  const out = JSON.stringify(redactForLog({ one: shared, two: shared }));
  assert.ok(!out.includes('abc123XYZtokenvalue'), out);
});

test('normal shallow content is preserved, sensitive keys still masked', () => {
  const out = redactForLog({ method: 'GET', nested: { ok: true, password: 'hunter2secret' } });
  assert.equal(out.method, 'GET');
  assert.equal(out.nested.ok, true);
  assert.equal(out.nested.password, '[redacted]');
});

test('hash-fragment path credential is masked, route words stay readable', () => {
  const out = redactUrlString('https://app.example.com/#/reset/abc123XYZtokenvalue');
  assert.ok(!out.includes('abc123XYZtokenvalue'), out);
  assert.ok(out.includes('#/reset/'), out);
  const plain = redactUrlString('https://app.example.com/#/dashboard/settings');
  assert.ok(plain.includes('#/dashboard/settings'), plain);
});

test('pwd / pass query params are masked like password', () => {
  for (const key of ['pwd', 'pass', 'jwt']) {
    const out = redactUrlString(`https://app.example.com/cb?${key}=abc123XYZtokenvalue`);
    assert.ok(!out.includes('abc123XYZtokenvalue'), `${key}: ${out}`);
  }
});
