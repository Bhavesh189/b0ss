/** Deterministic probe_input pack: stable marker, baseline diffing,
 * signal detection, brakes (scope/governor/429), redirect never fetched. */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
const { probeMarker, planProbes, detectSignal, runProbeInput } = await import('../src/services/probeInput.js');
const { NoiseGovernor } = await import('../src/services/brakes.js');

test('marker + plan are deterministic and ordered', () => {
  assert.equal(probeMarker('https://a.example.com/search', 'q'),
    probeMarker('https://a.example.com/search', 'q'));
  assert.notEqual(probeMarker('https://a.example.com/search', 'q'),
    probeMarker('https://a.example.com/search', 'next'));
  const a = planProbes({ marker: 'b0ss1234' });
  const b = planProbes({ marker: 'b0ss1234' });
  assert.deepEqual(a, b);
  assert.deepEqual([...new Set(a.map((p) => p.family))],
    ['reflection', 'sqli', 'ssti', 'traversal', 'redirect']);
  assert.deepEqual(planProbes({ marker: 'm', families: ['ssti'] }).map((p) => p.id),
    ['ssti-curly', 'ssti-dollar', 'ssti-erb']);
});

test('detectSignal: reflection context, sqli, ssti, traversal, redirect', () => {
  const base = { status: 200, body: 'hello b0ss1234 world' };
  const raw = detectSignal({ family: 'reflection', id: 'reflect-html', value: '<b0ss1234>' },
    { status: 200, body: 'x <b0ss1234> y' }, base);
  assert.equal(raw[0].kind, 'reflection-raw-metachars');
  const enc = detectSignal({ family: 'reflection', id: 'reflect-html', value: '<b0ss1234>' },
    { status: 200, body: 'x &lt;b0ss1234&gt; y' }, base);
  assert.equal(enc[0].kind, 'reflection-encoded');
  const sql = detectSignal({ family: 'sqli', id: 'sqli-quote', value: "b0ss1234'" },
    { status: 500, body: 'You have an error in your SQL syntax near' }, base);
  assert.equal(sql[0].kind, 'sql-error-signature');
  const ssti = detectSignal({ family: 'ssti', id: 'ssti-curly', value: '{{31337*7}}b0ss1234' },
    { status: 200, body: 'result 219359 b0ss1234' }, base);
  assert.equal(ssti[0].kind, 'ssti-arithmetic-evaluated');
  const trav = detectSignal({ family: 'traversal', id: 'trav-dotdot', value: '../../../../etc/passwd' },
    { status: 200, body: 'root:x:0:0:root:/root:/bin/bash' }, base);
  assert.equal(trav[0].kind, 'traversal-passwd-shape');
  const redir = detectSignal({ family: 'redirect', id: 'redirect-absolute', value: 'https://example.com/b0ss1234' },
    { status: 302, body: '', headers: {}, redirectRefused: { to: 'https://example.com/b0ss1234' } }, base);
  assert.equal(redir[0].kind, 'open-redirect-location');
  // Baseline already containing the artefact = no signal.
  assert.deepEqual(detectSignal({ family: 'ssti', id: 'x', value: 'v' },
    { status: 200, body: '219359' }, { status: 200, body: '219359' }), []);
});

function fakeApp(calls) {
  return async (url, opts) => {
    calls.push(url);
    const q = new URL(url).searchParams.get('q') ?? '';
    if (q.includes('{{31337*7}}')) return { status: 200, headers: {}, body: `hi 219359 ${q}` };
    if (q.endsWith("'")) return { status: 500, headers: {}, body: 'error in your SQL syntax' };
    if (q.startsWith('https://example.com/')) {
      return { status: 302, headers: { location: q }, body: '' };
    }
    return { status: 200, headers: {}, body: `results for ${q}` };
  };
}
const scopeApp = async (url) => {
  if (new URL(url).hostname !== 'app.example.com') {
    const err = new Error('out of scope'); err.code = 'forbidden'; throw err;
  }
};

test('run: baseline first, signals judged, redirect hop never fetched', async () => {
  const calls = [];
  const out = await runProbeInput({
    url: 'https://app.example.com/search', param: 'q',
    assertScope: scopeApp, transport: fakeApp(calls),
  });
  assert.equal(out.ok, true);
  assert.equal(out.baseline.status, 200);
  const kinds = out.results.flatMap((r) => r.signals.map((s) => s.kind));
  assert.ok(kinds.includes('ssti-arithmetic-evaluated'));
  assert.ok(kinds.includes('sql-error-signature'));
  assert.ok(kinds.includes('open-redirect-location'));
  assert.ok(calls.every((u) => new URL(u).hostname === 'app.example.com'),
    'example.com redirect target never requested');
  assert.match(out.note, /not XSS/);
  // Deterministic: same run again, same marker + same signal kinds.
  const again = await runProbeInput({
    url: 'https://app.example.com/search', param: 'q',
    assertScope: scopeApp, transport: fakeApp([]),
  });
  assert.equal(again.marker, out.marker);
  assert.deepEqual(again.results.flatMap((r) => r.signals.map((s) => s.kind)), kinds);
});

test('brakes: scope-refused baseline sends nothing; 429 stops pack', async () => {
  const calls = [];
  const refused = await runProbeInput({
    url: 'https://app.example.com/search', param: 'q',
    assertScope: async () => { const e = new Error('out of scope'); e.code = 'forbidden'; throw e; },
    transport: fakeApp(calls),
  });
  assert.equal(refused.ok, false);
  assert.equal(calls.length, 0);

  let n = 0;
  const out = await runProbeInput({
    url: 'https://app.example.com/search', param: 'q',
    assertScope: scopeApp,
    transport: async () => { n += 1; return n === 1
      ? { status: 200, headers: {}, body: 'ok' }
      : { status: 429, headers: {}, body: 'slow down' }; },
  });
  assert.equal(n, 2, 'pack stopped at first 429');
  assert.match(out.stoppedReason, /noise-brake/);

  const govCalls = [];
  const gov = await runProbeInput({
    url: 'https://app.example.com/search', param: 'q',
    assertScope: scopeApp, transport: fakeApp(govCalls),
    governor: new NoiseGovernor({ capacity: 0, refillPerSec: 0.0001 }),
  });
  assert.equal(gov.ok, false);
  assert.equal(govCalls.length, 0, 'governor denial = nothing sent');
});

test('json location posts the probed field, template preserved', async () => {
  const seen = [];
  const out = await runProbeInput({
    url: 'https://app.example.com/api/search', param: 'query', location: 'json',
    bodyTemplate: { page: 1 }, families: ['reflection'],
    assertScope: scopeApp,
    transport: async (url, opts) => {
      seen.push(JSON.parse(opts.body));
      return { status: 200, headers: {}, body: `echo ${JSON.parse(opts.body).query}` };
    },
  });
  assert.equal(out.ok, true);
  assert.ok(seen.every((b) => b.page === 1 && typeof b.query === 'string'));
});

test('tool wiring: probe_input registered, gated, not cacheable', async () => {
  const { buildTools, TARGET_FACING_TOOLS, WORKER_TOOL_ALLOWLISTS } = await import('../src/services/tools.js');
  const tools = buildTools({ userId: 'u1', chatId: 'c1' });
  assert.ok(tools.some((t) => t.name === 'probe_input'));
  assert.ok(TARGET_FACING_TOOLS.has('probe_input'));
  assert.ok(WORKER_TOOL_ALLOWLISTS.injection.includes('probe_input'));
  const { browseGateBlocksTool } = await import('../src/services/huntBrowse.js');
  assert.equal(browseGateBlocksTool('probe_input', {}), true);
  const { isCacheableCall } = await import('../src/services/brakes.js');
  assert.equal(isCacheableCall('probe_input', {}), false);
});
