/**
 * Hunting without a connector (Bhavesh, 2026-12-03):
 *  - a public program link is checked from its PUBLIC data (HackerOne GraphQL,
 *    Bugcrowd brief JSON, YesWeHack API, Intigriti list, a VDP page);
 *  - verified -> its in-scope + out-of-scope assets become THAT hunt's scope;
 *    the testing tools accept in-scope hosts and refuse out-of-scope ones and
 *    everything else; other hunts don't get the scope;
 *  - private / closed / unknown / scope-less programs are not verified -> no hunt;
 *  - the reply carries Start hunt / Not now buttons unless the user said "hunt";
 *  - no connect card is shown for a public program.
 * Mock network + mock LLM, nothing real is contacted.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { setup } from './helpers/setup.js';

const t = await setup();
const { request, auth, signup, readStream, base } = t;
const pp = await import('../src/services/publicPrograms.js');
const { isInScope, resolveScope } = await import('../src/services/scope.js');

// ---- fake public endpoints ----
const H1_TEAM = {
  handle: 'example-program', name: 'Example Program', url: 'https://hackerone.com/example-program', state: 'public_mode', submission_state: 'open', offers_bounties: true, policy: '# Rules\nNo DoS. Use the X-Bug-Bounty header.',
  structured_scopes: { edges: [
    { node: { asset_identifier: '*.example-program.com', asset_type: 'WILDCARD', eligible_for_submission: true, eligible_for_bounty: true, max_severity: 'critical', instruction: '' } },
    { node: { asset_identifier: 'com.example.app', asset_type: 'GOOGLE_PLAY_APP_ID', eligible_for_submission: true, eligible_for_bounty: true, max_severity: 'high', instruction: '' } },
    { node: { asset_identifier: 'admin.example-program.com', asset_type: 'URL', eligible_for_submission: false, eligible_for_bounty: false, max_severity: null, instruction: 'Out of scope' } },
  ] },
};
const BC_ID = '0123abcd-0123-4567-89ab-0123456789ab';
const routes = {
  'POST https://hackerone.com/graphql': (body) => {
    const h = JSON.parse(body).variables.h;
    if (h === 'example-program') return { status: 200, json: { data: { team: H1_TEAM } } };
    if (h === 'private-one') return { status: 200, json: { data: { team: { ...H1_TEAM, handle: 'private-one', state: 'soft_launched' } } } };
    if (h === 'paused-one') return { status: 200, json: { data: { team: { ...H1_TEAM, handle: 'paused-one', submission_state: 'paused' } } } };
    return { status: 200, json: { data: { team: null } } };
  },
  'GET https://bugcrowd.com/engagements/acme-bc': () => ({ status: 200, text: `<html><a href="/engagements/acme-bc/changelog/${BC_ID}">brief</a></html>` }),
  [`GET https://bugcrowd.com/engagements/acme-bc/changelog/${BC_ID}.json`]: () => ({ status: 200, json: { data: { brief: { name: 'Acme BC', description: 'Be nice' }, engagement: { state: 'in_progress' }, engagementConfiguration: { participation: 'open' }, scope: [
    { inScope: true, rewardRange: { p1: '$5000' }, targets: [{ name: 'api.acme-bc.com', uri: 'https://api.acme-bc.com', category: 'api' }] },
    { inScope: false, targets: [{ name: 'blog.acme-bc.com', uri: 'blog.acme-bc.com', category: 'website' }] },
  ] } } }),
  'GET https://api.yeswehack.com/programs/ywh-demo': () => ({ status: 200, json: { title: 'YWH Demo', slug: 'ywh-demo', public: true, disabled: false, archived: false, bounty: true, status: 'V', rules: 'Rules here', scopes: [{ scope: '*.ywh-demo.se', scope_type: 'web-application', asset_value: 'HIGH' }], out_of_scope: ['careers.ywh-demo.se'] } }),
  'GET https://app.intigriti.com/api/core/public/programs': () => ({ status: 200, json: [{ handle: 'inti', companyHandle: 'co', name: 'Inti Program', status: 3, confidentialityLevel: 4 }] }),
  'GET https://shop.example-vdp.com/security': () => ({ status: 200, text: '<h1>Vulnerability Disclosure Policy</h1><p>We welcome security researchers. In scope: shop.example-vdp.com, api.example-vdp.com. Also see cdn.other.net</p><h2>Out of scope</h2><p>legacy.example-vdp.com</p>' }),
  'GET https://shop.example-vdp.com/.well-known/security.txt': () => ({ status: 404, text: '' }),
  'GET https://plain.example.org/about': () => ({ status: 200, text: '<h1>About us</h1><p>We sell shoes.</p>' }),
  'GET https://plain.example.org/.well-known/security.txt': () => ({ status: 404, text: '' }),
};
pp.setProgramFetch(async (url, { method = 'GET', body } = {}) => {
  const r = routes[`${method} ${url}`]?.(body) ?? { status: 404, text: 'not found' };
  const text = r.json ? JSON.stringify(r.json) : r.text;
  return { status: r.status, text: () => text };
});

test('link parsing: platform + handle', () => {
  assert.deepEqual(pp.parseProgramUrl('https://hackerone.com/example-program?type=team'), { platform: 'hackerone', handle: 'example-program', url: 'https://hackerone.com/example-program' });
  assert.equal(pp.parseProgramUrl('https://bugcrowd.com/engagements/acme-bc').handle, 'acme-bc');
  assert.equal(pp.parseProgramUrl('bugcrowd.com/acme-bc').platform, 'bugcrowd');
  assert.equal(pp.parseProgramUrl('https://yeswehack.com/programs/ywh-demo').platform, 'yeswehack');
  assert.equal(pp.parseProgramUrl('https://app.intigriti.com/programs/co/inti/detail').handle, 'inti');
  assert.equal(pp.parseProgramUrl('https://shop.example-vdp.com/security').platform, 'vdp');
});

test('HackerOne public program: verified, network assets in, apps listed apart, out-of-scope kept', async () => {
  const out = await pp.verifyProgram('https://hackerone.com/example-program');
  assert.equal(out.ok, true);
  assert.deepEqual(out.program.inScope.map((a) => a.identifier), ['*.example-program.com']);
  assert.deepEqual(out.program.outOfScope.map((a) => a.identifier), ['admin.example-program.com']);
  assert.match(out.program.otherInScope[0], /com\.example\.app/);
  assert.match(out.program.rules, /No DoS/);
});

test('Bugcrowd, YesWeHack, VDP page readers', async () => {
  const bc = await pp.verifyProgram('https://bugcrowd.com/engagements/acme-bc');
  assert.equal(bc.ok, true);
  assert.deepEqual(bc.program.inScope.map((a) => a.identifier), ['https://api.acme-bc.com'], 'asset-exact: scheme preserved');
  assert.deepEqual(bc.program.outOfScope.map((a) => a.identifier), ['blog.acme-bc.com']);
  const ywh = await pp.verifyProgram('https://yeswehack.com/programs/ywh-demo');
  assert.equal(ywh.ok, true);
  assert.deepEqual(ywh.program.outOfScope.map((a) => a.identifier), ['careers.ywh-demo.se']);
  const vdp = await pp.verifyProgram('https://shop.example-vdp.com/security');
  assert.equal(vdp.ok, true);
  assert.deepEqual(vdp.program.inScope.map((a) => a.identifier).sort(), ['api.example-vdp.com', 'shop.example-vdp.com']);
  assert.deepEqual(vdp.program.outOfScope.map((a) => a.identifier), ['legacy.example-vdp.com']);
  assert.ok(!vdp.program.inScope.some((a) => /other\.net/.test(a.identifier)), 'another company\'s host is never scope');
});

test('not verified -> no hunt: private, paused, unknown, Intigriti without scope, a non-policy page', async () => {
  assert.equal((await pp.verifyProgram('https://hackerone.com/private-one')).code, 'private');
  assert.equal((await pp.verifyProgram('https://hackerone.com/paused-one')).code, 'closed');
  assert.equal((await pp.verifyProgram('https://hackerone.com/nobody-here')).code, 'not_found');
  assert.equal((await pp.verifyProgram('https://app.intigriti.com/programs/co/inti/detail')).code, 'no_scope');
  assert.equal((await pp.verifyProgram('https://plain.example.org/about')).code, 'not_a_program');
});

let alice;
let chatA;
test('public link in a hunt: Start hunt / Not now buttons, no connect card, scope only for that hunt', async () => {
  alice = await signup('Alice');
  chatA = (await request.post('/v1/chats').set(auth(alice.token)).send({})).body.id;
  await readStream(`/v1/chats/${chatA}/messages`, alice.token, { body: { content: 'program link test https://hackerone.com/example-program' }, timeoutMs: 30000 });
  const msgs = (await request.get(`/v1/chats/${chatA}/messages`).set(auth(alice.token))).body.items;
  const reply = msgs.at(-1);
  assert.equal(reply.role, 'assistant');
  assert.match(reply.content, /Example Program: scope verified/);
  assert.deepEqual(reply.choices.map((c) => c.label), ['Start hunt', 'Not now']);
  const cards = await request.get(`/v1/approvals?status=pending&chatId=${chatA}`).set(auth(alice.token));
  assert.equal(cards.body.items.filter((a) => a.kind === 'connect').length, 0, 'no connect card for a public program');

  // The guardrail: in-scope yes, out-of-scope no, anything else no, and only in this hunt
  assert.equal(await isInScope(alice.user.id, 'api.example-program.com', { chatId: chatA }), true);
  assert.equal(await isInScope(alice.user.id, 'admin.example-program.com', { chatId: chatA }), false);
  assert.equal(await isInScope(alice.user.id, 'evil.com', { chatId: chatA }), false);
  assert.equal(await isInScope(alice.user.id, 'api.example-program.com'), false, 'no hunt -> no program scope');
  const otherChat = (await request.post('/v1/chats').set(auth(alice.token)).send({})).body.id;
  assert.equal(await isInScope(alice.user.id, 'api.example-program.com', { chatId: otherChat }), false, 'another hunt does not get it');
  const scope = await resolveScope(alice.user.id, { chatId: chatA });
  assert.equal(scope.huntProgram.name, 'Example Program');
  assert.equal(scope.huntProgram.offersBounties, true);
  assert.equal(scope.huntProgram.handle, 'example-program');
  const huntAsset = scope.assets.find((a) => a.huntProgram);
  assert.equal(huntAsset.eligibleForBounty, true);
  assert.equal(huntAsset.offersBounties, true);
  assert.equal(huntAsset.programHandle, 'example-program');
  assert.equal(huntAsset.maxSeverity, 'critical');

  // Start hunt (the button's reply): the out-of-scope host is still refused by the tool
  await readStream(`/v1/chats/${chatA}/messages`, alice.token, { body: { content: 'Start the hunt' }, timeoutMs: 30000 });
  const after = (await request.get(`/v1/chats/${chatA}/messages`).set(auth(alice.token))).body.items.at(-1);
  assert.match(after.content, /Out-of-scope host blocked/);
  assert.equal(after.choices, undefined);
});

test('"hunt" said with the link: starts at once (no buttons); unverified link: refused, nothing saved', async () => {
  const chat = (await request.post('/v1/chats').set(auth(alice.token)).send({})).body.id;
  await readStream(`/v1/chats/${chat}/messages`, alice.token, { body: { content: 'program link test hunt https://bugcrowd.com/engagements/acme-bc' }, timeoutMs: 30000 });
  const reply = (await request.get(`/v1/chats/${chat}/messages`).set(auth(alice.token))).body.items.at(-1);
  assert.match(reply.content, /Hunting Acme BC now/);
  assert.equal(reply.choices, undefined);

  const bad = (await request.post('/v1/chats').set(auth(alice.token)).send({})).body.id;
  await readStream(`/v1/chats/${bad}/messages`, alice.token, { body: { content: 'program link test https://hackerone.com/private-one' }, timeoutMs: 30000 });
  const no = (await request.get(`/v1/chats/${bad}/messages`).set(auth(alice.token))).body.items.at(-1);
  assert.match(no.content, /Not verified: .*private/);
  assert.equal(no.choices, undefined);
  assert.equal(await pp.getHuntScope(alice.user.id, bad), null);
});

test('on a call: "hunt <link>" verifies the public program and starts the hunt, no connect card', async () => {
  const call = await request.post('/v1/calls').set(auth(alice.token)).send({ voiceId: null });
  assert.equal(call.status, 201, JSON.stringify(call.body));
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/voice?callId=${call.body.callId}`);
  const frames = [];
  ws.on('message', (raw, isBinary) => { if (!isBinary) frames.push(JSON.parse(raw.toString())); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: alice.token, caps: ['playback'] }));
  const deadline = Date.now() + 15000;
  while (!frames.some((f) => f.type === 'state' && f.state === 'listening') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  ws.send(JSON.stringify({ type: 'text', text: 'hunt https://hackerone.com/example-program', uid: 'call-hunt-1' }));
  let said = null;
  while (!said && Date.now() < deadline + 15000) {
    said = frames.find((f) => f.type === 'caption' && f.role === 'assistant')?.text ?? null;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.match(said, /Example Program is verified, with 1 in-scope assets/);
  assert.ok(!frames.some((f) => f.type === 'card'), 'no connect card');
  const chatId = frames.find((f) => f.type === 'chat')?.chatId;
  assert.ok(chatId);
  assert.equal(await isInScope(alice.user.id, 'api.example-program.com', { chatId }), true);
  // The real hunting agent got the job in that hunt
  let started = false;
  while (!started && Date.now() < deadline + 25000) {
    const msgs = (await request.get(`/v1/chats/${chatId}/messages`).set(auth(alice.token))).body.items;
    started = msgs.some((m) => m.role === 'user' && /Hunt this program now/.test(m.content));
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(started);
  ws.send(JSON.stringify({ type: 'playback', state: 'end' }));
  ws.close();
});

test('deleting the hunt deletes its program scope', async () => {
  await request.delete(`/v1/chats/${chatA}`).set(auth(alice.token));
  assert.equal(await pp.getHuntScope(alice.user.id, chatA), null);
});

test('teardown', async () => {
  pp.setProgramFetch(null);
  await t.teardown();
});
