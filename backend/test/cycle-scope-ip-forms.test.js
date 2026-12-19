/**
 * Cron cycle 2026-12-19 (backend): scope matching compared IP hosts and
 * CIDRs by literal family, so an IPv4 deny (host or CIDR) was dodged by
 * writing the same address in a translated IPv6 form — ::ffff:a.b.c.d
 * (v4-mapped), ::ffff:0:a.b.c.d (v4-translated), 64:ff9b::a.b.c.d
 * (NAT64) and, on the deny side, 2002:xxxx:: (6to4). The allow side
 * failed closed but also refused the same host in mapped form, and a
 * bare (unbracketed) IPv6 identifier did not parse at all.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { assetMatchesTarget, cidrContains, matchesDenyRef, parseScopeRef } = await import('../src/lib/scopeMatch.js');

const V4 = '93.184.216.34';
const FORMS = [
  `https://[${'::ffff:'}${V4}]/admin`, // v4-mapped
  `https://[::ffff:0:${V4}]/admin`, // v4-translated
  `https://[64:ff9b::${V4}]/admin`, // NAT64 well-known prefix
  'https://[::ffff:5db8:d822]/admin', // mapped, hex tail (URL canonical form)
];

test('deny: IPv4 host and CIDR denies catch translated IPv6 forms', () => {
  for (const url of FORMS) {
    assert.equal(matchesDenyRef({ identifier: V4 }, { url }), true, url);
    assert.equal(matchesDenyRef({ identifier: '93.184.216.0/24' }, { url }), true, url);
  }
  // 6to4 embeds the v4 address in bits 16..48 — deny side only.
  assert.equal(matchesDenyRef({ identifier: V4 }, { url: 'https://[2002:5db8:d822::]/admin' }), true);
  assert.equal(matchesDenyRef({ identifier: '93.184.216.0/24' }, { url: 'https://[2002:5db8:d822::]/admin' }), true);
  // Teredo (client v4 XOR-obfuscated, low 32 bits) and ISATAP
  // (0000:5efe interface id) likewise, deny side only.
  assert.equal(matchesDenyRef({ identifier: V4 }, { url: 'https://[2001:0:4136:e378:8000:63bf:a247:27dd]/' }), true);
  assert.equal(matchesDenyRef({ identifier: V4 }, { url: 'https://[2606:4700::5efe:5db8:d822]/' }), true);
  assert.equal(assetMatchesTarget(V4, 'https://[2001:0:4136:e378:8000:63bf:a247:27dd]/'), false);
  assert.equal(assetMatchesTarget(V4, 'https://[2606:4700::5efe:5db8:d822]/'), false);
});

test('deny: translated-form denies catch the plain IPv4 target', () => {
  const url = `https://${V4}/admin`;
  for (const identifier of [
    `[::ffff:${V4}]`,
    `::ffff:${V4}`, // bare, unbracketed
    '::ffff:93.184.216.0/120',
    '64:ff9b::93.184.216.0/120',
    '[2002:5db8:d822::]',
  ]) {
    assert.equal(matchesDenyRef({ identifier }, { url }), true, identifier);
  }
  // Cross-form: mapped deny CIDR vs NAT64 target, same embedded address.
  assert.equal(
    matchesDenyRef({ identifier: '::ffff:93.184.216.0/120' }, { url: `https://[64:ff9b::${V4}]/` }),
    true,
  );
});

test('deny: neighbouring addresses and other hosts stay allowed', () => {
  const rule = { identifier: '93.184.216.0/24' };
  assert.equal(matchesDenyRef(rule, { url: 'https://[::ffff:93.184.217.34]/' }), false);
  assert.equal(matchesDenyRef({ identifier: V4 }, { url: 'https://[::ffff:93.184.216.35]/' }), false);
  assert.equal(matchesDenyRef(rule, { url: 'https://[2001:4860:4860::8888]/' }), false);
  assert.equal(matchesDenyRef({ identifier: 'example.com' }, { url: FORMS[0] }), false);
  // Path-scoped deny still binds through the translated form.
  const pathRule = { identifier: V4, pathPrefix: '/admin' };
  assert.equal(matchesDenyRef(pathRule, { url: FORMS[0] }), true);
  assert.equal(matchesDenyRef(pathRule, { url: `https://[::ffff:${V4}]/public` }), false);
});

test('allow: same host in mapped/translated/NAT64 form matches, 6to4 does not', () => {
  for (const target of FORMS) {
    assert.equal(assetMatchesTarget(V4, target), true, target);
    assert.equal(assetMatchesTarget('93.184.216.0/24', target), true, target);
  }
  assert.equal(assetMatchesTarget(`[::ffff:${V4}]`, `https://${V4}/`), true);
  assert.equal(assetMatchesTarget('::ffff:93.184.216.0/120', `https://${V4}/`), true);
  // 6to4 is a subnet relay form, not the same host — never authorised by
  // a v4 asset (deny catches it, allow does not widen to it).
  assert.equal(assetMatchesTarget(V4, 'https://[2002:5db8:d822::]/'), false);
  assert.equal(assetMatchesTarget('93.184.216.0/24', 'https://[2002:5db8:d822::]/'), false);
  // No widening to neighbours or plain IPv6.
  assert.equal(assetMatchesTarget('93.184.216.0/24', 'https://[::ffff:93.184.217.34]/'), false);
  assert.equal(assetMatchesTarget('93.184.216.0/24', 'https://[2001:4860:4860::8888]/'), false);
  assert.equal(assetMatchesTarget('0.0.0.0/0', 'https://[2001:4860:4860::8888]/'), false);
});

test('cidrContains: cross-family only through translation forms', () => {
  assert.equal(cidrContains({ base: '93.184.216.0', bits: 24 }, `::ffff:${V4}`), true);
  assert.equal(cidrContains({ base: '::ffff:93.184.216.0', bits: 120 }, V4), true);
  assert.equal(cidrContains({ base: '93.184.216.0', bits: 24 }, '2001:4860:4860::8888'), false);
  assert.equal(cidrContains({ base: '2001:4860::', bits: 32 }, V4), false);
  assert.equal(cidrContains({ base: '2001:4860::', bits: 32 }, '2001:4860:4860::8888'), true);
});

test('bare IPv6 identifiers parse as hosts', () => {
  assert.equal(parseScopeRef('2001:4860:4860::8888')?.host, '2001:4860:4860::8888');
  assert.equal(assetMatchesTarget('2001:4860:4860::8888', 'https://[2001:4860:4860::8888]/'), true);
  assert.equal(matchesDenyRef({ identifier: '2001:4860:4860::8888' }, { url: 'https://[2001:4860:4860::8888]/' }), true);
  assert.equal(matchesDenyRef({ identifier: '2001:4860:4860::8888' }, { url: 'https://[2001:4860:4860::8844]/' }), false);
});

test('deny: local-use NAT64 64:ff9b:1::/48 embedding cannot dodge a v4 deny', () => {
  // RFC 6052 /48 embedding of 93.184.216.34 (5db8:d822):
  // 64:ff9b:1:5db8:d8:2200:: — high 16 bits, reserved octet, then the
  // low 16 bits split across the next two groups (d8 | 22).
  const nat = '64:ff9b:1:5db8:d8:2200::';
  const url = `https://[${nat}]/admin`;
  assert.equal(matchesDenyRef({ identifier: V4 }, { url }), true);
  assert.equal(matchesDenyRef({ identifier: '93.184.216.0/24' }, { url }), true);
  // A deny written in the local-NAT64 form catches the plain v4 target.
  assert.equal(matchesDenyRef({ identifier: `[${nat}]` }, { url: `https://${V4}/` }), true);
  assert.equal(matchesDenyRef({ identifier: nat }, { url: `https://${V4}/` }), true);
  // Non-conforming reserved octet / suffix still deny (fail closed).
  assert.equal(matchesDenyRef({ identifier: V4 }, { url: 'https://[64:ff9b:1:5db8:ffd8:22ab:1234:5678]/' }), true);
  // Neighbours and look-alike prefixes do not match.
  assert.equal(matchesDenyRef({ identifier: V4 }, { url: 'https://[64:ff9b:1:5db8:d8:2300::]/' }), false);
  assert.equal(matchesDenyRef({ identifier: '93.184.216.0/24' }, { url: 'https://[64:ff9b:1:5db8:d9:2200::]/' }), false);
  assert.equal(matchesDenyRef({ identifier: V4 }, { url: 'https://[64:ff9b:2:5db8:d8:2200::]/' }), false);
  // Path-scoped deny still binds through the embedding.
  assert.equal(matchesDenyRef({ identifier: V4, pathPrefix: '/admin' }, { url }), true);
  assert.equal(matchesDenyRef({ identifier: V4, pathPrefix: '/admin' }, { url: `https://[${nat}]/public` }), false);
  // Allow never widens to the relay form.
  assert.equal(assetMatchesTarget(V4, url), false);
  assert.equal(assetMatchesTarget('93.184.216.0/24', url), false);
  assert.equal(cidrContains({ base: '93.184.216.0', bits: 24 }, nat), false);
  assert.equal(cidrContains({ base: '93.184.216.0', bits: 24 }, nat, { relayForms: true }), true);
});
