/** JS/API discovery: template normalisation, source maps, OpenAPI /
 * GraphQL discovery — with scope brakes proven by a counting transport. */
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
const {
  normalizeEndpointTemplate, extractEndpointTemplates, parseSourceMap,
  parseOpenApi, parseGraphqlIntrospection, discoverApiSurface, SPEC_CANDIDATES,
} = await import('../src/services/apiDiscovery.js');
const { NoiseGovernor } = await import('../src/services/brakes.js');

test('templates: ids, uuids, declared slots and query keys normalise', () => {
  assert.equal(normalizeEndpointTemplate('/api/users/123/orders').template, '/api/users/{userId}/orders');
  assert.equal(normalizeEndpointTemplate('/api/users/${userId}/orders').template, '/api/users/{userId}/orders');
  assert.equal(normalizeEndpointTemplate('/api/users/:id').template, '/api/users/{id}');
  assert.equal(normalizeEndpointTemplate('/api/users/{id}').template, '/api/users/{id}');
  assert.equal(
    normalizeEndpointTemplate('/api/items/550e8400-e29b-41d4-a716-446655440000').template,
    '/api/items/{uuid}');
  const q = normalizeEndpointTemplate('/api/search?q=secret-value&page=2&q=again');
  assert.deepEqual(q.queryKeys, ['page', 'q']);
  assert.ok(!JSON.stringify(q).includes('secret-value'), 'query values never ride along');
  assert.equal(normalizeEndpointTemplate('https://other.example/api/users/9').template, '/api/users/{userId}',
    'absolute URL keeps path only — no host smuggled into a template');
  assert.equal(normalizeEndpointTemplate('data:text/plain;base64,AAAA'), null);
  assert.equal(normalizeEndpointTemplate('just-a-word'), null);
  const slot = normalizeEndpointTemplate('/api/users/123').slots[0];
  assert.deepEqual(slot, { name: 'userId', kind: 'numeric-id', position: 2 });
});

test('extract: template literals, concatenation and dedup collapse', () => {
  const js = `
    fetch(\`/api/users/\${id}/orders\`);
    axios.get('/api/users/42/orders');
    const u = '/api/invoices/' + invoiceId;
    fetch("/api/search?q=x");
    fetch("/api/search?q=y");
  `;
  const templates = extractEndpointTemplates(js).map((t) => t.template);
  assert.ok(templates.includes('/api/users/{id}/orders'));
  assert.ok(templates.includes('/api/users/{userId}/orders'));
  assert.ok(templates.includes('/api/invoices/{invoiceId}'));
  assert.equal(templates.filter((t) => t === '/api/search').length, 1, 'deduped');
});

test('source map: sources + templates, never source text', () => {
  const map = JSON.stringify({
    version: 3, file: 'app.js',
    sources: ['webpack:///./src/api.js', 'webpack:///./src/view.js'],
    sourcesContent: [
      "fetch(`/api/accounts/${accountId}/statements`); const k='do-not-return-me';",
      'export const x = 1;',
    ],
  });
  const parsed = parseSourceMap(map);
  assert.equal(parsed.sourceCount, 2);
  assert.equal(parsed.sourcesWithContent, 2);
  assert.ok(parsed.templates.some((t) => t.template === '/api/accounts/{accountId}/statements'));
  assert.ok(!JSON.stringify(parsed).includes('do-not-return-me'));
  assert.equal(parseSourceMap('{"nope":true}'), null);
  assert.equal(parseSourceMap('not json'), null);
});

test('openapi + graphql parsers extract operations/fields', () => {
  const spec = parseOpenApi(JSON.stringify({
    openapi: '3.0.0', info: { title: 'Shop', version: '2' },
    servers: [{ url: 'https://api.other.example/v2' }],
    paths: {
      '/users/{id}': { get: { operationId: 'getUser', security: [{ bearer: [] }],
        parameters: [{ name: 'id', in: 'path', required: true }] } },
      '/orders': { post: { summary: 'Create order' }, parameters: [] },
    },
  }));
  assert.equal(spec.operationCount, 2);
  assert.equal(spec.operations[0].template, '/users/{id}');
  assert.equal(spec.operations[0].secured, true);
  assert.equal(spec.serversFollowed, false);
  assert.equal(parseOpenApi('{"paths":{}}'), null, 'no openapi/swagger marker = not a spec');

  const gql = parseGraphqlIntrospection(JSON.stringify({ data: { __schema: {
    queryType: { name: 'Query' }, mutationType: { name: 'Mutation' },
    types: [
      { name: 'Query', kind: 'OBJECT', fields: [{ name: 'me', args: [] },
        { name: 'user', args: [{ name: 'id', type: { name: null, kind: 'NON_NULL', ofType: { name: 'ID', kind: 'SCALAR' } } }] }] },
      { name: 'Mutation', kind: 'OBJECT', fields: [{ name: 'updateProfile', args: [] }] },
      { name: '__Schema', kind: 'OBJECT', fields: [] },
    ],
  } } }));
  assert.deepEqual(gql.queries.map((q) => q.name), ['me', 'user']);
  assert.equal(gql.queries[1].args[0].type, 'ID');
  assert.deepEqual(gql.mutations.map((m) => m.name), ['updateProfile']);
  assert.equal(parseGraphqlIntrospection('{"data":{}}'), null);
});

function fakeTransport(routes, calls) {
  return async (url, opts) => {
    calls.push({ url, method: opts.method });
    const route = routes[`${opts.method} ${url}`] ?? routes[url];
    if (!route) return { status: 404, headers: {}, body: 'not found' };
    return route;
  };
}
const inScopeOnly = (host) => async (url) => {
  if (new URL(url).hostname !== host) throw new Error(`out of scope: ${url}`);
};

test('discovery: spec found, candidates bounded, servers not followed', async () => {
  const calls = [];
  const transport = fakeTransport({
    'https://app.example.com/openapi.json': { status: 200, headers: {}, body: JSON.stringify({
      openapi: '3.1.0', info: { title: 'App', version: '1' },
      servers: [{ url: 'https://evil.example.net/' }],
      paths: { '/api/users/{id}': { get: {} } },
    }) },
    'POST https://app.example.com/graphql': { status: 200, headers: {}, body: JSON.stringify({
      data: { __schema: { queryType: { name: 'Query' }, mutationType: null,
        types: [{ name: 'Query', kind: 'OBJECT', fields: [{ name: 'me', args: [] }] }] } },
    }) },
  }, calls);
  const out = await discoverApiSurface('https://app.example.com/dashboard', {
    assertScope: inScopeOnly('app.example.com'), transport,
  });
  assert.equal(out.openapi.title, 'App');
  assert.equal(out.graphql.queries[0].name, 'me');
  assert.ok(out.templates.some((t) => t.template === '/api/users/{id}'));
  assert.ok(calls.every((c) => new URL(c.url).hostname === 'app.example.com'),
    'spec-declared server never fetched');
  assert.ok(out.requestsUsed <= 12);
});

test('brakes: out-of-scope redirect refused before fetch; budget hard-caps', async () => {
  const calls = [];
  const transport = fakeTransport({
    'https://app.example.com/openapi.json': { status: 302, headers: { location: 'https://outside.example.net/spec.json' }, body: '' },
  }, calls);
  const out = await discoverApiSurface('https://app.example.com/', {
    assertScope: inScopeOnly('app.example.com'), transport, maxRequests: 3,
  });
  assert.equal(out.openapi, null);
  assert.ok(calls.every((c) => new URL(c.url).hostname === 'app.example.com'),
    'redirect target never requested');
  assert.ok(out.attempts.some((a) => a.refused), 'refusal recorded');
  assert.ok(out.requestsUsed <= 3, 'budget respected');
  assert.ok(SPEC_CANDIDATES.length >= 5);
});

test('brakes: scope refusal sends nothing; governor denial recorded', async () => {
  const calls = [];
  const out = await discoverApiSurface('https://app.example.com/', {
    assertScope: async () => { throw new Error('out of scope'); },
    transport: fakeTransport({}, calls),
  });
  assert.equal(calls.length, 0, 'transport never called when scope refuses');
  assert.ok(out.attempts.every((a) => a.refused));

  const govCalls = [];
  const governor = new NoiseGovernor({ capacity: 0, refillPerSec: 0.0001 });
  const out2 = await discoverApiSurface('https://app.example.com/', {
    assertScope: inScopeOnly('app.example.com'),
    transport: fakeTransport({}, govCalls), governor, maxRequests: 2,
  });
  assert.equal(govCalls.length, 0, 'governor denial = no request sent');
  assert.ok(out2.attempts.some((a) => a.refused));
});

test('bundle mode: sourceMappingURL followed scope-checked, map parsed', async () => {
  const calls = [];
  const transport = fakeTransport({
    'https://app.example.com/assets/app.js': { status: 200, headers: {},
      body: 'fetch(`/api/me`);\n//# sourceMappingURL=app.js.map' },
    'https://app.example.com/assets/app.js.map': { status: 200, headers: {}, body: JSON.stringify({
      version: 3, sources: ['src/api.js'],
      sourcesContent: ['fetch(`/api/wallets/${walletId}`)'],
    }) },
  }, calls);
  const out = await discoverApiSurface('https://app.example.com/assets/app.js', {
    assertScope: inScopeOnly('app.example.com'), transport,
  });
  assert.equal(out.sourceMap.sourceCount, 1);
  assert.ok(out.templates.some((t) => t.template === '/api/wallets/{walletId}'));
  assert.ok(out.templates.some((t) => t.template === '/api/me'));
  assert.equal(out.requestsUsed, 2);
});

test('tool wiring: discover_api registered, governed, worker-visible', async () => {
  const { buildTools, TARGET_FACING_TOOLS, WORKER_TOOL_ALLOWLISTS } = await import('../src/services/tools.js');
  const tools = buildTools({ userId: 'u1', chatId: 'c1' });
  assert.ok(tools.some((t) => t.name === 'discover_api'));
  assert.ok(TARGET_FACING_TOOLS.has('discover_api'));
  assert.ok(WORKER_TOOL_ALLOWLISTS.api.includes('discover_api'));
  assert.ok(WORKER_TOOL_ALLOWLISTS.recon.includes('discover_api'));
  const { isCacheableCall } = await import('../src/services/brakes.js');
  assert.equal(isCacheableCall('discover_api', {}), true);
});
