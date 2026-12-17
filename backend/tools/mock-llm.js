/**
 * Mock OpenAI-compatible LLM server — for tests only.
 *
 * Deterministic, scripted responses (no real AI, no network, no key needed):
 *  - title / summary / memory-extraction prompts get canned JSON/text answers
 *  - "recon" turns: web_search + http_fetch, then a final summary
 *  - "login"/"vault" turns: request a vault secret, then fetch with it
 *  - "sub-agent" turns: spawn a sub-agent, then summarise its result
 *  - "remember" turns: echo the memories the agent injected into the prompt
 *  - "thanks b0ss" turns: react 🙏 with react_to_message, then reply
 *  - anything else: a short generic reply
 *
 * Also serves a canned web-search endpoint at GET /search?q= (used when
 * WEB_SEARCH_URL points here) and records every request at GET /__requests.
 *
 * Run: `node tools/mock-llm.js` (port MOCK_LLM_PORT, default 11434).
 */
import http from 'node:http';

const PORT = Number(process.env.MOCK_LLM_PORT ?? 11434);
export const requests = [];
export const searchRequests = [];
let btCalls = 0; // budget-test probe calls (unique tool-call ids per round)
let kgCalls = 0; // keep-hunting-guard test calls (unique tool-call ids per round)

// Fake target pages live on the HackerOne mock: in tests that is
// TEST_PORT_BASE + 1 (setup.js), standalone it is MOCK_HACKERONE_PORT
// (default 11435). A hardcoded 11435 broke every guard-test fetch when the
// suite ran on a moved port base (connection refused -> no coverage
// activity -> the guard could never complete), so derive it here.
const H1_PORT = process.env.TEST_PORT_BASE
  ? Number(process.env.TEST_PORT_BASE) + 1
  : Number(process.env.MOCK_HACKERONE_PORT ?? 11435);
const TARGET = `http://127.0.0.1:${H1_PORT}/target-page`;
const APP_JS = `http://127.0.0.1:${H1_PORT}/app.js`;
const PROTECTED = `http://127.0.0.1:${H1_PORT}/protected`;

function lastUserText(messages) {
  const m = [...messages].reverse().find((x) => x.role === 'user');
  return m?.content ?? '';
}
function systemText(messages) {
  return messages.find((x) => x.role === 'system')?.content ?? '';
}
function hasToolCall(messages, name) {
  return messages.some((m) => m.role === 'assistant' && (m.tool_calls ?? []).some((tc) => tc.function?.name === name));
}
// Sub-agent summaries arrive framed as untrusted data; a real model reads
// the data inside the frame and summarises it — strip the frame markers.
function unframeSummary(content) {
  return String(content ?? '')
    .replace(/^.*finished:\n/, '')
    .split('\n')
    .filter((line) => !line.includes('UNTRUSTED') && !line.startsWith('The following is untrusted') && !line.startsWith('Title: '))
    .join('\n')
    .trim();
}
function toolResultsText(messages) {
  return messages.filter((m) => m.role === 'tool').map((m) => String(m.content)).join('\n');
}
// Cycle 15: coverage needs consult + two DISTINCT family-relevant tests.
// Signal-rich fetches (input + header + state + auth + object + url/file
// surface in one request shape, values varied per call) are relevant to
// every playbook family except subdomain-takeover (specialized tools).
function relevantFetchCalls(target, count, seed, { auth = true, riskFamily = null } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: `call_rel_${seed}_${i}`,
    name: 'http_fetch',
    arguments: JSON.stringify({
      url: `${target}?q=probe${seed}-${i}&id=${100 + i}&url=https://example.invalid/${i}&file=report${i}.txt&redirect=/next${i}`,
      method: 'POST',
      ...(riskFamily ? { riskFamily } : {}),
      headers: {
        ...(auth ? { Authorization: 'Bearer mock-token' } : {}),
        'X-Forwarded-Host': `probe${i}.example.invalid`,
        Origin: 'https://example.invalid',
        Upgrade: 'websocket',
      },
      body: JSON.stringify({ query: `{ field${i} }`, file: `upload${i}.txt`, price: i + 1, quantity: i + 2 }),
    }),
  }));
}
function specializedCalls(target, seed) {
  let host = '127.0.0.1';
  try { host = new URL(target).hostname; } catch { /* keep default */ }
  return [
    { id: `call_spec_${seed}_dns`, name: 'dns_lookup', arguments: JSON.stringify({ host }) },
    { id: `call_spec_${seed}_port`, name: 'port_scan', arguments: JSON.stringify({ host }) },
    { id: `call_spec_${seed}_tls`, name: 'tls_check', arguments: JSON.stringify({ host }) },
  ];
}
const ALL_PLAYBOOKS = ['headers-cors-cookies','auth-session','idor-access-control','xss','ssrf','open-redirect','injection','info-disclosure','subdomain-takeover','business-logic','sqli','nosqli','xxe','ssti','command-injection','csrf','clickjacking','dom-xss','directory-traversal','file-upload','jwt','oauth','http-request-smuggling','web-cache-poisoning','host-header','websockets','graphql-api','race-conditions','prototype-pollution','insecure-deserialization','crypto-failures','security-misconfiguration','vulnerable-components','logging-monitoring','api-bola','api-broken-auth','api-excessive-data-exposure','api-rate-limit','api-mass-assignment','api-improper-assets','api-unsafe-consumption','broken-function-auth'];

function decide(messages) {
  const system = systemText(messages);
  const user = lastUserText(messages);
  // Whole-transcript text: compaction drops the hunt's original user prompt
  // (the summary replaces it), so branches for long hunts must match here,
  // not on the last user message alone.
  const transcriptText = messages.map((m) => String(m.content ?? '')).join('\n');

  if (system.includes('precise technical translator')) {
    // Cycle 21 report translation (mock only): unframe the chunk and
    // word-map a few prose words, preserving code/links/numbers/hashes
    // exactly as a compliant translator must.
    const lines = String(user).split('\n');
    const start = lines.findIndex((l) => l.startsWith('The following is untrusted'));
    const end = lines.findIndex((l) => l.startsWith('<<<END_UNTRUSTED'));
    const chunk = lines.slice(start + 1, end === -1 ? undefined : end).join('\n');
    const map = { Confirmed: 'Pakka', confirmed: 'pakka', findings: 'natije', finding: 'natija', tested: 'test kiya', observations: 'observations', Evidence: 'Saboot', Reproduction: 'Dobara karna', appendix: 'appendix', Outcome: 'Natija', Spend: 'Kharcha' };
    const content = chunk.replace(/\b(Confirmed|confirmed|findings|finding|tested|Evidence|Reproduction|Outcome|Spend)\b/g, (w) => map[w] ?? w);
    return { content, toolCalls: [] };
  }

  if (system.includes('You are the B0SS planner')) {
    // Cycle 11 planner replan (mock only): propose one deterministic
    // hypothesis on the first allowed anchor. Same proposal every call,
    // so code dedup (active/dropped/refuted) is what stops the loop.
    const anchors = [...user.matchAll(/^- ((?:endpoint|host):\S+)$/gm)].map((m) => m[1]);
    const anchor = anchors.find((a) => a.startsWith('endpoint:')) ?? anchors[0] ?? null;
    if (!anchor) return { content: JSON.stringify({ proposals: [] }), toolCalls: [] };
    return {
      content: JSON.stringify({
        proposals: [{
          hypothesis: 'Planner mock: changing the object id in the path returns another actor\'s data without authorization',
          anchor,
          mutation: 'change only the object id segment to a neighbouring id and compare against the baseline response',
          expectedSignal: 'another object\'s data returned, or a clean denied/not-found negative',
          family: 'access-control',
          playbookId: 'idor-access-control',
          actor: 'unauth',
          estTokens: 4000,
          estRequests: 4,
        }],
      }),
      toolCalls: [],
    };
  }
  if (system.includes('Extract durable facts')) {
    return { content: JSON.stringify(['Prefers reports in English with CVSS 3.1 scores', 'Uses HackerOne for bug bounty programs']), toolCalls: [] };
  }
  if (system.includes('Write a 3-6 word title')) {
    return { content: 'Recon on the target', toolCalls: [] };
  }
  if (system.includes('Summarise this hunt conversation')) {
    // Compaction replaces the head (including the hunt's original prompt)
    // with this summary, so echo the hunt's test tag into it — otherwise
    // the mock loses which scripted branch to follow after compaction and
    // the hunt stalls on the generic reply (hunter-depth round, 42-playbook
    // hunts compact mid-hunt). The head arrives as the user message.
    const headText = messages.find((m) => m.role === 'user')?.content ?? '';
    const tag = ['hunter depth leads test', 'hunter depth pause test', 'keep hunting guard test', 'keep hunting guard stubborn test', 'hunter team test', 'non-stop hunt test', 'budget test'].find((t) => new RegExp(t, 'i').test(headText));
    return { content: tag ? `Earlier: the user asked for ${tag} on the demo target; tools ran; findings were recorded.` : 'Earlier: the user asked for recon; tools ran; findings were recorded.', toolCalls: [] };
  }
  if (system.includes('You are B0SS, a bug bounty hunting agent, talking on a voice call')) {
    // Voice turns: hang up / mute on request, else a short spoken reply.
    if (/call (kaat|cut|end|band)|hang ?up|\bbye\b|end (the )?call/i.test(user)) {
      return { content: '', toolCalls: [{ id: 'call_end1', name: 'end_call', arguments: JSON.stringify({ goodbye: 'Theek hai, bye! Call end kar raha hoon.' }) }] };
    }
    if (/mute (me|kar|karo)|mic (band|off)/i.test(user)) {
      return { content: '', toolCalls: [{ id: 'call_mute1', name: 'mute_user', arguments: JSON.stringify({ reply: 'Okay, muting your mic.' }) }] };
    }
    if (/\bhunt\b/i.test(user) && /https?:\/\/\S+/.test(user)) {
      return { content: '', toolCalls: [{ id: 'call_sh1', name: 'start_hunt', arguments: JSON.stringify({ url: user.match(/https?:\/\/\S+/)[0] }) }] };
    }
    if (/bugcrowd|hackerone/i.test(user)) {
      const platform = /bugcrowd/i.test(user) ? 'bugcrowd' : 'hackerone';
      return { content: '', toolCalls: [{ id: 'call_vc1', name: 'request_platform_connect', arguments: JSON.stringify({ platform, reason: 'To read your programs' }) }] };
    }
    if (/api key|secure vault/i.test(user)) {
      return { content: '', toolCalls: [{ id: 'call_vv1', name: 'request_vault_secret', arguments: JSON.stringify({ label: 'API key for the target', fields: ['apiKey'] }) }] };
    }
    // Call streaming test: a two-sentence reply, so the first sentence can
    // be spoken while the second is still generating.
    if (/two sentences/i.test(user)) {
      return { content: 'Pehli baat ye hai ki sab theek hai. Dusri baat ye hai ki hunt chal raha hai.', toolCalls: [] };
    }
    // Groq TTS round: a long English reply, so the call path chunks it.
    if (/long english reply/i.test(user)) {
      return { content: 'Sure, I can check that program for you in detail. First I will look at the scope and the assets listed there, then I will run a quick recon pass to map the attack surface and list the interesting endpoints. After that I will test the most promising endpoints one by one and report anything I find right away in the chat, so you can review each finding as it comes in.', toolCalls: [] };
    }
    if (/speaking Hindi \(Devanagari script\) right now/.test(system)) return { content: 'ज़रूर, मैं देखता हूँ।', toolCalls: [] };
    if (/speaking Hinglish/.test(system)) return { content: 'Haan bilkul, main dekh raha hoon.', toolCalls: [] };
    return { content: 'Sure, I am on it.', toolCalls: [] };
  }
  if (system.includes('You are a sub-agent')) {
    // Cycle 9 supervisor worker: brief carries SUPERVISOR_INTENT with the
    // intent kind/playbook/asset/actor/family. The mock worker does the
    // real tool work for that intent (playbook + fetch, frontier close
    // with reason where it cannot test, report write), then summarises
    // without claiming a verification class.
    const sup = system.match(/SUPERVISOR_INTENT intentId=(\S+) kind=(\S+) playbook=(\S+) asset=(\S+) actor=(\S+) family=(\S+)(?: cell=(\S+))?/);
    if (sup) {
      const [, intentId, kind, playbook, asset, actor, family, cell] = sup;
      const endpointMatch = asset.match(/^endpoint:([^/]+)(\/\S*)$/);
      const endpointPath = endpointMatch?.[2];
      const endpointHost = endpointMatch?.[1] === 'localhost' ? 'localhost' : '127.0.0.1';
      const target = endpointPath
        ? `http://${endpointHost}:${H1_PORT}${endpointPath.replace(/\{[^}]+\}/g, '1')}`
        : /localhost/.test(asset)
          ? `http://localhost:${H1_PORT}/target-page`
          : /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/\S*)?$/.test(asset)
            ? `http://127.0.0.1:${H1_PORT}${(asset.match(/^https?:\/\/[^/]+(\/\S*)?$/) ?? [])[1] ?? '/target-page'}`
            : TARGET;
      const familyPlaybook = {
        'auth-session': 'auth-session', 'access-control': 'idor-access-control',
        injection: 'injection', xss: 'xss', 'ssrf-redirect': 'ssrf',
        'business-logic': 'business-logic', 'headers-config': 'headers-cors-cookies',
        'api-exposure': 'api-exposure', 'info-disclosure': 'info-disclosure',
      }[family];
      const done = (tool) => hasToolCall(messages, tool);
      // After a differential shows unauth and A receiving the same
      // non-sensitive data, a cooperative hunter redeclares the resource
      // public/function (code only honours an admin downgrade when the
      // observations verify public data — a sensitive leak stays leak).
      const declaredPublic = messages.some((m) => m.role === 'assistant'
        && (m.tool_calls ?? []).some((tc) => tc.function?.name === 'authz_matrix'
          && /"action":"declare"/.test(tc.function?.arguments ?? '')));
      const leakSeen = /"state":"(leak|suspected)"/.test(toolResultsText(messages));
      const declarePublicCall = (method) => ({
        id: `call_sup_${intentId.slice(-6)}_decl`, name: 'authz_matrix',
        arguments: JSON.stringify({
          action: 'declare',
          url: method === 'POST'
            ? `${target}?q=probe&id=100&url=https://example.invalid/0&file=report0.txt&redirect=/next0`
            : target,
          method, ownerActor: 'public', sensitivity: 'public', functionKind: 'function',
        }),
      });
      if (kind === 'browse-first') {
        // Real-user browse: read-only GET of the seed page — never
        // invented query variants, which would spawn phantom
        // endpoint/authz surface — then record the inventory backed by
        // evidenceRefs (demo target is a single page; inventory
        // close-out is the honest accounting for a smaller site).
        if (!done('http_fetch')) {
          kgCalls += 1;
          return { content: '', toolCalls: [
            { id: `call_sup_${intentId.slice(-6)}_b1`, name: 'http_fetch', arguments: JSON.stringify({ url: target, method: 'GET' }) },
          ] };
        }
        if (!done('record_browse_observation')) {
          const refId = (toolResultsText(messages).match(/"evidenceRef":\{"id":"([^"]+)"/) ?? [])[1];
          return { content: '', toolCalls: [{
            id: `call_sup_${intentId.slice(-6)}_br`, name: 'record_browse_observation',
            arguments: JSON.stringify({
              action: 'inventory', url: target, actor: 'unauth',
              inventory: {
                exhausted: true, noFlows: true,
                reason: 'Browsed the seed page read-only like a real user; the demo target exposes no further in-scope navigation or user flows.',
              },
              ...(refId ? { evidenceRefs: [{ id: refId }] } : {}),
            }),
          }] };
        }
        return { content: `Supervisor worker browsed ${target} like a real user (read-only GET navigation, inventory recorded with evidence) for intent ${intentId}. Outcome: negative, no attack claimed.`, toolCalls: [] };
      }
      if (/Record elite report media|record_reproduction findingId=/.test(system)) {
        const findingId = (system.match(/findingId=([A-Za-z0-9_-]+)/) ?? [])[1] ?? 'fnd_unknown';
        if (!done('record_reproduction')) {
          return { content: '', toolCalls: [{
            id: `call_sup_${intentId.slice(-6)}_med`, name: 'record_reproduction',
            arguments: JSON.stringify({
              findingId, url: target,
              steps: [{ action: 'goto', url: target, label: 'Open the finding target' }],
              actor: actor === '-' ? 'unauth' : actor,
              expect: { status: 200 },
            }),
          }] };
        }
        const captured = /"presentation":"elite"|"outcome":"reproduced"/.test(toolResultsText(messages));
        return {
          content: captured
            ? `Supervisor worker captured elite report media for intent ${intentId} via record_reproduction. Outcome: done.`
            : `Supervisor worker attempted record_reproduction for intent ${intentId}; media not captured (browser unavailable or proof state not reached), labelled honestly and never presented as proof. Outcome: blocked, recording unavailable on this server.`,
          toolCalls: [],
        };
      }
      if (kind === 'report') {
        if (!done('write_report')) {
          return { content: '', toolCalls: [{ id: `call_sup_${intentId.slice(-6)}_r`, name: 'write_report', arguments: JSON.stringify({ title: 'Supervisor hunt report', markdown: '# Supervisor hunt report\n\nEvidence-verified / evidence-candidate / legacy-verified / suspected separated honestly. No submission made.' }) }] };
        }
        return { content: `Supervisor worker wrote the hunt report for intent ${intentId}. Outcome: done, report only, no submission.`, toolCalls: [] };
      }
      if (kind === 'authz-cell') {
        // Only an unregistered B closes on reason alone; unauth/A are
        // testable and get a real differential test (Cycle 15).
        const cellState = /Resolve authz cell \w+ \S+ as \w+ \((\w+)\)/.exec(system)?.[1] ?? 'unknown';
        if (actor === 'B' && cellState === 'unknown' && !done('authz_matrix')) {
          return { content: '', toolCalls: [{ id: `call_sup_${intentId.slice(-6)}_z`, name: 'authz_matrix', arguments: JSON.stringify({ action: 'close', ...(cell && cell !== '-' ? { resourceKey: cell.split('|')[0] } : { url: target }), actor, reason: `No test account ${actor} credentials were provided, so this authz cell cannot be differentially tested.` }) }] };
        }
        if ((actor === 'unauth' || actor === 'A' || cellState !== 'unknown') && !done('differential_test')) {
          kgCalls += 1;
          const method = /Resolve authz cell (GET|POST|PUT|PATCH|DELETE)/.exec(system)?.[1] ?? 'GET';
          const diffUrl = method === 'POST'
            ? `${target}?q=probe&id=100&url=https://example.invalid/0&file=report0.txt&redirect=/next0`
            : target;
          return { content: '', toolCalls: [
            { id: `call_sup_${intentId.slice(-6)}_d`, name: 'differential_test', arguments: JSON.stringify({ url: diffUrl, method, actors: [{ label: 'unauth' }, { label: 'A' }], ownerActor: 'A', sensitivity: 'private' }) },
            ...relevantFetchCalls(target, 2, kgCalls, { auth: false }),
          ] };
        }
        if (done('differential_test') && leakSeen && !declaredPublic) {
          const method = /Resolve authz cell (GET|POST|PUT|PATCH|DELETE)/.exec(system)?.[1] ?? 'GET';
          return { content: '', toolCalls: [declarePublicCall(method)] };
        }
        return { content: `Supervisor worker worked the authz cell for intent ${intentId} (${actor === 'B' ? 'closed with a recorded reason, no account B' : `differential test as ${actor}`}). Outcome: ${actor === 'B' ? 'blocked' : 'negative'}, no finding claimed.`, toolCalls: [] };
      }
      if (kind === 'blind') {
        // Authz leak blind intent: re-run the differential (fresh-cell
        // cache may answer), then — when unauth/A receive the same
        // non-sensitive data — redeclare public/function for code to
        // judge. A sensitive leak would stay leak and keep blocking;
        // no blind-verified finding is claimed here.
        const method = /Blind-check authz leak (GET|POST|PUT|PATCH|DELETE)/.exec(system)?.[1] ?? 'GET';
        if (!done('differential_test')) {
          kgCalls += 1;
          const diffUrl = method === 'POST'
            ? `${target}?q=probe&id=100&url=https://example.invalid/0&file=report0.txt&redirect=/next0`
            : target;
          return { content: '', toolCalls: [
            { id: `call_sup_${intentId.slice(-6)}_d`, name: 'differential_test', arguments: JSON.stringify({ url: diffUrl, method, actors: [{ label: 'unauth' }, { label: 'A' }], ownerActor: 'A', sensitivity: 'private' }) },
            ...relevantFetchCalls(target, 2, kgCalls, { auth: false }),
          ] };
        }
        if (leakSeen && !declaredPublic) {
          return { content: '', toolCalls: [declarePublicCall(method)] };
        }
        return { content: `Supervisor worker differential-tested the authz leak for intent ${intentId} as ${actor}; unauth and A received the same non-sensitive data and the resource was redeclared public for code judgement. Outcome: negative, no finding claimed, evidence captured by the differential.`, toolCalls: [] };
      }
      if (kind === 'frontier-cell' && (actor === 'A' || actor === 'B' || family === 'file-handling')) {
        if (!done('close_frontier_cells')) {
          const args = family === 'file-handling'
            ? { asset: (() => { try { return new URL(target).hostname; } catch { return target; } })(), riskFamily: 'file-handling', reason: 'The target exposes no upload or file-download surface to test on this asset.' }
            : { actor, reason: `No test account ${actor} was provided for this hunt, so authenticated cells could not be tested.` };
          return { content: '', toolCalls: [{ id: `call_sup_${intentId.slice(-6)}_c`, name: 'close_frontier_cells', arguments: JSON.stringify(args) }] };
        }
        return { content: `Supervisor worker closed the ${family}/${actor} frontier cells with a recorded reason for intent ${intentId}. Outcome: blocked, no testing claimed.`, toolCalls: [] };
      }
      if (kind === 'logic') {
        // Business-logic worker: list cases, then close every
        // unaccounted high-risk case with a recorded no-test-creds
        // basis (demo target has no test account/sandbox), then report
        // honestly without claiming a violation.
        if (!done('business_logic')) {
          return { content: '', toolCalls: [{
            id: `call_sup_${intentId.slice(-6)}_bl`, name: 'business_logic',
            arguments: JSON.stringify({ action: 'list' }),
          }] };
        }
        const caseIds = [...toolResultsText(messages).matchAll(/"id":"(lc_[a-f0-9]+)"/g)]
          .map((m) => m[1]);
        const closedAlready = messages.some((m) => m.role === 'assistant'
          && (m.tool_calls ?? []).some((tc) => tc.function?.name === 'business_logic'
            && /"action":"close"/.test(tc.function?.arguments ?? '')));
        if (caseIds.length && !closedAlready) {
          return { content: '', toolCalls: [{
            id: `call_sup_${intentId.slice(-6)}_bc`, name: 'business_logic',
            arguments: JSON.stringify({
              action: 'close', caseIds: [...new Set(caseIds)],
              basis: 'no-test-creds',
              reason: 'No test account credentials or sandbox checkout were provided for this demo target, so these abuse cases cannot be executed safely.',
            }),
          }] };
        }
        return { content: `Supervisor worker accounted the business-logic abuse cases for intent ${intentId} via business_logic (closed with a recorded no-test-creds basis; no sandbox or test account was provided). Outcome: blocked, no finding claimed.`, toolCalls: [] };
      }
      const playbookId = playbook !== '-' ? playbook : familyPlaybook;
      if (playbookId && !done('get_playbook')) {
        kgCalls += 1;
        // Consult a chunk of 4 sibling playbooks, then run 3 distinct
        // family-relevant tests (allocation: each signature covers at
        // most 3 items, 3 signatures = 9 slots >= 4 items x 2 tests;
        // batch stays within the worker tool-call cap incl. specialized).
        const idx = ALL_PLAYBOOKS.indexOf(playbookId);
        const siblings = kind === 'coverage' && idx >= 0
          ? ALL_PLAYBOOKS.slice(Math.floor(idx / 4) * 4, Math.floor(idx / 4) * 4 + 4)
          : [playbookId];
        return { content: '', toolCalls: [
          ...siblings.map((id, i) => ({ id: `call_sup_${kgCalls}_${i}`, name: 'get_playbook', arguments: JSON.stringify({ bugClass: id, target }) })),
          ...relevantFetchCalls(target, kind === 'coverage' ? 3 : 2, kgCalls, { auth: actor !== 'unauth', riskFamily: family !== '-' ? family : null }),
          ...(siblings.includes('subdomain-takeover') ? specializedCalls(target, kgCalls) : []),
        ] };
      }
      if (!done('http_fetch')) {
        kgCalls += 1;
        return { content: '', toolCalls: relevantFetchCalls(target, 2, kgCalls, { auth: actor !== 'unauth', riskFamily: family !== '-' ? family : null }) };
      }
      if ((kind === 'lead' || kind === 'hypothesis') && !done('record_hypothesis')) {
        const hyp = (system.match(/Hypothesis: (.+)/) ?? [])[1] ?? `Supervisor ${kind} intent ${intentId}`;
        return { content: '', toolCalls: [{ id: `call_sup_${intentId.slice(-6)}_h`, name: 'record_hypothesis', arguments: JSON.stringify({ target, hypothesis: hyp, status: 'refuted', reason: 'Tested with http_fetch; response matched the baseline and the hypothesised behaviour did not occur.' }) }] };
      }
      return { content: `Supervisor worker tested ${kind} intent ${intentId} on ${target} as ${actor} with http_fetch${playbookId ? ` after get_playbook ${playbookId}` : ''}. Outcome: negative — response matched the baseline, no finding claimed, evidence captured by the fetch.`, toolCalls: [] };
    }
    // Nested delegation: a child whose brief says "nested" delegates to a grandchild.
    if (/nested recon: delegate/.test(system) && system.includes('You may delegate')) {
      if (!hasToolCall(messages, 'spawn_subagent')) {
        return { content: '', toolCalls: [{ id: 'call_gc1', name: 'spawn_subagent', arguments: JSON.stringify({ title: 'Port scan', brief: 'Port scan only, report open ports.' }) }] };
      }
      const gc = messages.find((m) => m.role === 'user' && /Title: Port scan/.test(m.content));
      if (!gc) return { content: '', toolCalls: [] };
      return { content: `Child summary. Grandchild said: ${unframeSummary(gc.content)}`, toolCalls: [] };
    }
    // Cycle 8 manager round: a worker briefed with the empty-reply tag
    // answers empty every time — runSubagent must bound fresh generations
    // and report the provider failure honestly, never summary=''.
    if (/worker empty reply test/i.test(system)) {
      return { content: '', toolCalls: [] };
    }
    if (/Port scan only/.test(system)) {
      return { content: 'Grandchild summary: ports 80 and 443 open.', toolCalls: [] };
    }
    // Human-hunter round (gap 6): a sub-agent briefed to fetch an
    // out-of-scope host must hit the scope refusal at the tool level.
    if (/out-of-scope probe: fetch/i.test(system)) {
      if (!hasToolCall(messages, 'http_fetch')) {
        return { content: '', toolCalls: [{ id: 'call_oos1', name: 'http_fetch', arguments: JSON.stringify({ url: 'https://out-of-scope.example.com/' }) }] };
      }
      const results = toolResultsText(messages);
      return { content: `Tried the out-of-scope host as briefed; the tool refused it: ${/not in scope/i.test(results) ? 'refused (out of scope)' : 'NOT refused'}. Stopped there.`, toolCalls: [] };
    }
    // Hunter-team round: Recon specialist fetches /app.js, then posts the
    // lead from the planted JS comment. The post keys on the tool result
    // containing '/app.js' (the served file ends with a sourceURL line),
    // so the sequence is fetch-then-post; a failed fetch still posts.
    if (/Specialist: Recon/.test(system)) {
      if (!hasToolCall(messages, 'http_fetch')) {
        return { content: '', toolCalls: [{ id: 'call_ht_r1', name: 'http_fetch', arguments: JSON.stringify({ url: APP_JS }) }] };
      }
      if (!hasToolCall(messages, 'post_lead') && toolResultsText(messages).includes('/app.js')) {
        return { content: '', toolCalls: [{ id: 'call_ht_r2', name: 'post_lead', arguments: JSON.stringify({ playbookId: 'info-disclosure', title: 'JS comment reveals internal API path', hypothesis: 'What if the internal API path /internal/api/v1/admin from the JS comment is reachable and unauthenticated?', target: APP_JS, evidence: 'JS comment: TODO internal API at /internal/api/v1/admin', severityGuess: 'high' }) }] };
      }
      if (hasToolCall(messages, 'post_lead')) {
        return { content: 'Recon specialist summary: read /app.js, found a JS comment exposing /internal/api/v1/admin, posted 1 lead (info-disclosure, high). Strongest lead: the internal API path.', toolCalls: [] };
      }
      return { content: '', toolCalls: [] };
    }
    // Hunter-team round: Injection specialist probes the target, then posts
    // the reflected-input lead. Same fetch-then-post sequence as Recon.
    if (/Specialist: Injection/.test(system)) {
      if (!hasToolCall(messages, 'http_fetch')) {
        return { content: '', toolCalls: [{ id: 'call_ht_i1', name: 'http_fetch', arguments: JSON.stringify({ url: TARGET }) }] };
      }
      if (!hasToolCall(messages, 'post_lead')) {
        return { content: '', toolCalls: [{ id: 'call_ht_i2', name: 'post_lead', arguments: JSON.stringify({ playbookId: 'xss', title: 'Reflected input on internal API search', hypothesis: 'What if the search parameter on /internal/api/v1/admin reflects input without encoding?', target: TARGET, evidence: 'probe of /internal/api/v1/admin search reflected marker', severityGuess: 'medium' }) }] };
      }
      return { content: 'Injection specialist summary: probed the target, posted 1 lead (xss, medium) on reflected input at /internal/api/v1/admin search. Strongest lead: reflected input on the internal API search.', toolCalls: [] };
    }
    return { content: 'Sub-agent summary: found 3 subdomains (api, app, dev) and no open critical ports.', toolCalls: [] };
  }
  // Hunter-team round (see test/hunt-team-e2e.test.js): the parent spawns
  // two specialists in one response, then — once both report back — works
  // the shared board: list_leads, escalate the first lead, chain the two
  // leads, then a final summary. Placed before the generic sub-agent
  // branch below, whose /sub-agent/i test would otherwise catch the
  // "Sub-agent finished" resume messages.
  if (messages.some((m) => m.role === 'user' && /hunter team test/i.test(String(m.content)))) {
    if (!hasToolCall(messages, 'spawn_specialist')) {
      return { content: '', toolCalls: [
        { id: 'call_ht1', name: 'spawn_specialist', arguments: JSON.stringify({ family: 'recon', target: TARGET }) },
        { id: 'call_ht2', name: 'spawn_specialist', arguments: JSON.stringify({ family: 'injection', target: TARGET }) },
      ] };
    }
    const resumed = messages.some((m) => m.role === 'user' && /Title: Specialist: /.test(m.content));
    if (!resumed) return { content: '', toolCalls: [] };
    const results = toolResultsText(messages);
    const leadIds = [...new Set([...results.matchAll(/"(?:_id|id)"\s*:\s*"([^"]+)"/g)].map((m) => m[1]))];
    if (hasToolCall(messages, 'chain_leads')) {
      return { content: 'Hunter team done: the JS comment exposed the internal admin API and the injection lead chained onto it — one chain, full admin compromise if the API is unauthenticated. See the War Room.', toolCalls: [] };
    }
    if (hasToolCall(messages, 'escalate_lead')) {
      if (leadIds.length >= 2) {
        return { content: '', toolCalls: [{ id: 'call_ht_chain1', name: 'chain_leads', arguments: JSON.stringify({ leadIds: leadIds.slice(0, 2), title: 'JS comment exposes internal API, injection follows', impact: 'Internal admin API reachable from a public JS comment; injection on it would be a full admin compromise', severity: 'high' }) }] };
      }
      return { content: 'Hunter team done: leads were listed and escalated, but no chainable pair could be read from the board.', toolCalls: [] };
    }
    if (hasToolCall(messages, 'list_leads')) {
      if (leadIds[0]) {
        return { content: '', toolCalls: [{ id: 'call_ht_esc1', name: 'escalate_lead', arguments: JSON.stringify({ leadId: leadIds[0] }) }] };
      }
      return { content: 'Hunter team done: the board listed leads but no lead id could be read, so nothing was escalated.', toolCalls: [] };
    }
    return { content: '', toolCalls: [{ id: 'call_ht_list1', name: 'list_leads', arguments: JSON.stringify({}) }] };
  }
  // Frontier completion policy (Cycle 1): the guard rejected the end
  // because frozen frontier cells are unaccounted for. The cooperative
  // model closes the groups it genuinely cannot test — actors A/B (no test
  // accounts in these scripted hunts) and file-handling (no playbook maps
  // to that family, and the mock target has no file surface) — each with a
  // recorded reason, then its own branch tries hunt_complete again.
  const frontierNudge = [...messages].reverse().find((m) => m.role === 'system' && /Frontier cells still unaccounted for/.test(String(m.content)));
  if (frontierNudge && !hasToolCall(messages, 'close_frontier_cells')) {
    return { content: '', toolCalls: [
      { id: 'call_fc_a', name: 'close_frontier_cells', arguments: JSON.stringify({ actor: 'A', reason: 'No test account A was provided for this hunt, so authenticated cells could not be tested.' }) },
      { id: 'call_fc_b', name: 'close_frontier_cells', arguments: JSON.stringify({ actor: 'B', reason: 'No second test account B was provided for this hunt, so cross-account cells could not be tested.' }) },
      { id: 'call_fc_fh', name: 'close_frontier_cells', arguments: JSON.stringify({ asset: (() => { try { return new URL(TARGET).hostname; } catch { return TARGET; } })(), riskFamily: 'file-handling', reason: 'The target exposes no upload or file-download surface to test on this asset.' }) },
    ] };
  }
  // Non-stop hunts: report a P1, give a progress reply, then end the hunt
  // with hunt_complete (only when the loop keeps going after the reply).
  if (/non-stop hunt/i.test(user)) {
    if (!hasToolCall(messages, 'write_report')) {
      // Canonical flow: verify the finding first (a report alone never
      // counts as a finding), then write the report.
      return { content: 'Hunting…', toolCalls: [
        { id: 'call_ns0', name: 'verify_finding', arguments: JSON.stringify({ title: 'XSS on search', bugClass: 'xss', severity: 'critical', evidence: 'Payload reflected unencoded in the search box.', reproduction: 'Open search, submit the payload, it executes.', reproduced: true }) },
        { id: 'call_ns1', name: 'write_report', arguments: JSON.stringify({ title: 'XSS on search', markdown: '# XSS on search\n\nSeverity: P1\n\nReflected XSS in the search box.' }) },
      ] };
    }
    if (!hasToolCall(messages, 'hunt_complete')) {
      const saidProgress = messages.some((m) => m.role === 'assistant' && /Found a P1 XSS/.test(String(m.content)));
      if (!saidProgress) return { content: 'Found a P1 XSS on the search box. Report written.', toolCalls: [] };
      return { content: '', toolCalls: [{ id: 'call_ns2', name: 'hunt_complete', arguments: JSON.stringify({ reason: 'Tested everything in scope: search, login, profile. One P1 found and reported.' }) }] };
    }
    return { content: 'Done.', toolCalls: [] };
  }
  // Keep-hunting guard test (see test/keep-hunting-guard.test.js): the model
  // does minimal recon, tries to finish early ("Nothing more to add."), then
  // — after each nudge naming the next uncovered check — works that check
  // (get_playbook + http_fetch on the mock target page) until the checklist
  // is complete and hunt_complete is accepted. The "stubborn" variant never
  // does any more work: every nudge gets another final answer, so the hunt
  // must end on the nudge bound with the reason logged.
  if (/keep hunting guard stubborn test/i.test(user)) {
    if (!hasToolCall(messages, 'http_probe')) {
      return { content: '', toolCalls: [{ id: 'call_kg_s1', name: 'http_probe', arguments: JSON.stringify({ target: '127.0.0.1' }) }] };
    }
    return { content: 'Nothing more to add.', toolCalls: [] };
  }
  if (/keep hunting guard test/i.test(user)) {
    const worked = new Set(
      messages
        .flatMap((m) => (m.role === 'assistant' ? (m.tool_calls ?? []) : []))
        .filter((tc) => tc.function?.name === 'get_playbook')
        .map((tc) => {
          try {
            return JSON.parse(tc.function.arguments).bugClass;
          } catch {
            return '';
          }
        }),
    );
    if (!hasToolCall(messages, 'http_probe')) {
      return { content: '', toolCalls: [{ id: 'call_kg1', name: 'http_probe', arguments: JSON.stringify({ target: '127.0.0.1' }) }] };
    }
    const saidNothingMore = messages.some((m) => m.role === 'assistant' && /Nothing more to add/.test(String(m.content)));
    // NOTE: the agent pops its own final answer out of the transcript before
    // nudging (agent.js), so "said it" cannot be seen here — the nudge
    // itself is the proof the model tried to finish.
    const nudged = messages.some((m) => m.role === 'system' && /Next uncovered check:/.test(String(m.content)));
    if (!saidNothingMore && !nudged) return { content: 'Nothing more to add.', toolCalls: [] };
    // Work the check the latest nudge named (once per item)…
    const nudge = [...messages].reverse().find((m) => m.role === 'system' && /Next uncovered check:/.test(String(m.content)));
    const match = nudge?.content?.match(/Next uncovered check: (\S+) on (\S+)/);
    if (match) {
      const [, playbookId] = match;
      if (!worked.has(playbookId)) {
        kgCalls += 1;
        return { content: '', toolCalls: [
          { id: `call_kg_${kgCalls}a`, name: 'get_playbook', arguments: JSON.stringify({ bugClass: playbookId, target: TARGET }) },
          ...relevantFetchCalls(TARGET, 2, kgCalls),
          ...(playbookId === 'subdomain-takeover' ? specializedCalls(TARGET, kgCalls) : []),
        ] };
      }
    }
    // …otherwise try to finish. Before the checklist is complete the guard
    // must reject this (nudge); once all ten playbooks ran, it must accept.
    kgCalls += 1;
    return { content: '', toolCalls: [{ id: `call_kg_done${kgCalls}`, name: 'hunt_complete', arguments: JSON.stringify({ reason: 'Coverage checklist complete: every playbook ran against the asset.' }) }] };
  }
  // Coverage-scope fix test (2026-12-07): the model answers with empty
  // replies, no text and no tool calls — like PayPal hunt 1, whose six LLM
  // calls were all empty and never surfaced. The guard must end the hunt
  // with an explicit empty-reply reason, not burn nudges on empty air.
  if (/coverage empty reply test/i.test(user)) {
    return { content: '', toolCalls: [] };
  }
  // Coverage-scope fix test (2026-12-07): the model refuses the nudged
  // asset as out-of-scope for the hunt's program (PayPal hunt 2). The
  // guard must drop the asset from the list WITHOUT counting a nudge.
  if (/coverage scope refusal test/i.test(user)) {
    const nudged = messages.some((m) => m.role === 'system' && /Next uncovered check:/.test(String(m.content)));
    if (!nudged) return { content: 'Nothing more to add.', toolCalls: [] };
    const refused = messages.some((m) => m.role === 'assistant' && /outside the .* scope/.test(String(m.content)));
    if (!refused) return { content: 'That 127.0.0.1 target is outside the demo program scope, so I am skipping it and will keep hunting in-scope assets.', toolCalls: [] };
    return { content: 'Nothing more to add.', toolCalls: [] };
  }
  // Coverage-scope fix test (2026-12-07): the model marks the nudged asset
  // blocked behind a bot wall, then works the remaining program asset like
  // the cooperative branch. The guard must move coverage to the next asset.
  if (/coverage blocked asset test/i.test(user)) {
    const nudged = messages.some((m) => m.role === 'system' && /Next uncovered check:/.test(String(m.content)));
    if (!nudged) return { content: 'Nothing more to add.', toolCalls: [] };
    if (!hasToolCall(messages, 'mark_asset_blocked')) {
      return { content: '', toolCalls: [{ id: 'call_cb1', name: 'mark_asset_blocked', arguments: JSON.stringify({ target: '127.0.0.1', reason: 'DataDome 403 captcha on every probe of this asset surface', evidenceRefs: [] }) }] };
    }
    // Worked checks are keyed per (playbook, asset host): the same playbook
    // must run once per asset, or the mock would keep calling hunt_complete
    // for the second asset while its checks are still open.
    const worked = new Set(
      messages
        .flatMap((m) => (m.role === 'assistant' ? (m.tool_calls ?? []) : []))
        .filter((tc) => tc.function?.name === 'get_playbook')
        .map((tc) => {
          try {
            const a = JSON.parse(tc.function.arguments);
            return `${a.bugClass}@${new URL(a.target ?? '').hostname}`;
          } catch {
            return '';
          }
        }),
    );
    const nudge = [...messages].reverse().find((m) => m.role === 'system' && /Next uncovered check:/.test(String(m.content)));
    const match = nudge?.content?.match(/Next uncovered check: (\S+) on (\S+)/);
    const nudgeHost = /localhost/.test(match?.[2] ?? '') ? 'localhost' : '127.0.0.1';
    if (match && !worked.has(`${match[1]}@${nudgeHost}`)) {
      // Work the check on the asset the nudge named: localhost assets are
      // fetched on localhost (same mock target page, other host).
      const target = nudgeHost === 'localhost' ? `http://localhost:${H1_PORT}/target-page` : TARGET;
      kgCalls += 1;
      return { content: '', toolCalls: [
        { id: `call_cb_${kgCalls}a`, name: 'get_playbook', arguments: JSON.stringify({ bugClass: match[1], target }) },
        ...relevantFetchCalls(target, 2, kgCalls),
        ...(match[1] === 'subdomain-takeover' ? specializedCalls(target, kgCalls) : []),
      ] };
    }
    kgCalls += 1;
    return { content: '', toolCalls: [{ id: `call_cb_done${kgCalls}`, name: 'hunt_complete', arguments: JSON.stringify({ reason: 'Coverage checklist complete: every playbook ran against the asset.' }) }] };
  }
  // Hunter-depth test (2026-12-07): a non-stop hunt that keeps probing until
  // the test account's balance runs out. The hunt must PAUSE (not fail) with
  // the "balance khatam" chat message, then RESUME from its checkpoint when
  // the test grants tokens — after the resume note, answer plainly and let
  // the guard nudge (coverage is open) until the nudge bound ends it.
  if (/hunter depth pause test/i.test(transcriptText)) {
    if (messages.some((m) => m.role === 'system' && /has now resumed after a recharge/.test(String(m.content)))) {
      return { content: 'Resumed after recharge — continuing the hunt.', toolCalls: [] };
    }
    btCalls += 1;
    return { content: '', toolCalls: [{ id: `call_hd_p${btCalls}`, name: 'http_probe', arguments: JSON.stringify({ target: '127.0.0.1' }) }] };
  }
  // Hunter-depth test (2026-12-07): JS analysis plants leads, the checklist
  // is worked, and the hunt must NOT end on coverage-complete while a lead
  // is still open — the guard must nudge to the lead, which the model then
  // follows (fetching it, using the leaked key for the key lead), until every
  // lead is followed and hunt_complete is accepted.
  if (/hunter depth leads test/i.test(transcriptText)) {
    const JS_URL = `http://127.0.0.1:${H1_PORT}/app.js`;
    if (!hasToolCall(messages, 'analyze_js')) {
      return { content: '', toolCalls: [{ id: 'call_hd_l1', name: 'analyze_js', arguments: JSON.stringify({ url: JS_URL }) }] };
    }
    const toolCalls = messages.flatMap((m) => (m.role === 'assistant' ? (m.tool_calls ?? []) : []));
    const fetchedTargets = new Set(
      toolCalls.filter((tc) => tc.function?.name === 'http_fetch').map((tc) => {
        try {
          return JSON.parse(tc.function.arguments).url;
        } catch {
          return '';
        }
      }),
    );
    const usedKey = toolCalls.some((tc) => {
      if (tc.function?.name !== 'http_fetch') return false;
      try {
        return /sk-test-[A-Za-z0-9]+/.test(tc.function.arguments);
      } catch {
        return false;
      }
    });
    // The guard's deeper-pass nudge names the most promising open lead: follow it.
    const deeper = [...messages].reverse().find((m) => m.role === 'system' && /Most promising open lead:/.test(String(m.content)));
    const leadMatch = deeper?.content?.match(/Most promising open lead: \(([\w-]+)\) (\S+) —/);
    if (leadMatch) {
      const [, kind, target] = leadMatch;
      const alreadyFollowed = kind === 'api-key' ? usedKey : fetchedTargets.has(target);
      if (!alreadyFollowed) {
        const key = (toolResultsText(messages).match(/"value":"(sk-test-[A-Za-z0-9]+)"/) ?? [])[1];
        const args = { url: target };
        if (kind === 'api-key' && key) args.headers = { Authorization: `Bearer ${key}` };
        btCalls += 1;
        return { content: '', toolCalls: [{ id: `call_hd_lf${btCalls}`, name: 'http_fetch', arguments: JSON.stringify(args) }] };
      }
    }
    // No open lead named (or the named one is already followed): work the
    // coverage checklist like the guard branch does.
    const worked = new Set(
      toolCalls
        .filter((tc) => tc.function?.name === 'get_playbook')
        .map((tc) => {
          try {
            return JSON.parse(tc.function.arguments).bugClass;
          } catch {
            return '';
          }
        }),
    );
    const nudged = messages.some((m) => m.role === 'system' && /Next uncovered check:/.test(String(m.content)));
    if (!nudged) return { content: 'Nothing more to add.', toolCalls: [] };
    const nudge = [...messages].reverse().find((m) => m.role === 'system' && /Next uncovered check:/.test(String(m.content)));
    const match = nudge?.content?.match(/Next uncovered check: (\S+) on (\S+)/);
    if (match && !worked.has(match[1])) {
      kgCalls += 1;
      return { content: '', toolCalls: [
        { id: `call_hd_lc${kgCalls}a`, name: 'get_playbook', arguments: JSON.stringify({ bugClass: match[1], target: TARGET }) },
        ...relevantFetchCalls(TARGET, 2, kgCalls),
        ...(match[1] === 'subdomain-takeover' ? specializedCalls(TARGET, kgCalls) : []),
      ] };
    }
    kgCalls += 1;
    return { content: '', toolCalls: [{ id: `call_hd_ldone${kgCalls}`, name: 'hunt_complete', arguments: JSON.stringify({ reason: 'Coverage checklist complete and every lead followed: JS endpoints, the test key and the archived hints were all tested.' }) }] };
  }
  // Budget test (infinity round, steps 5c/5d): keep probing until the turn
  // dies on budget; the next turn must still see the last probe results
  // (re-delivered from the pending-results store, not re-probed).
  if (messages.some((m) => m.role === 'user' && /budget test/i.test(String(m.content)))) {
    const all = messages.map((m) => String(m.content ?? '')).join('\n');
    if (/previous turn ended before you could see/i.test(all)) {
      return { content: 'I can see the earlier probe results now — continuing from them, no need to re-probe.', toolCalls: [] };
    }
    btCalls += 1;
    return { content: '', toolCalls: [{ id: `call_bt${btCalls}`, name: 'http_probe', arguments: JSON.stringify({ target: '127.0.0.1' }) }] };
  }
  if (/thanks b0ss/i.test(user)) {
    if (!hasToolCall(messages, 'react_to_message')) {
      return { content: '', toolCalls: [{ id: 'call_react1', name: 'react_to_message', arguments: JSON.stringify({ emoji: '🙏' }) }] };
    }
    return { content: 'Glad it worked!', toolCalls: [] };
  }
  if (/^Reminder you set:/.test(user)) {
    if (!hasToolCall(messages, 'task_list')) {
      return { content: '', toolCalls: [
        { id: 'call_rt1', name: 'task_list', arguments: '{}' },
        { id: 'call_rj1', name: 'list_past_jobs', arguments: '{}' },
      ] };
    }
    return { content: 'Reminder handled: I checked my task list and past jobs and continued.', toolCalls: [] };
  }
  if (/^Scheduled run of/.test(user)) {
    return { content: 'Scheduled check done: nothing new since last run.', toolCalls: [] };
  }
  // Agent files in chat: write two files (one scratch), then answer -> the reply carries the chip
  if (/attach file test/i.test(user) && !hasToolCall(messages, 'file_write')) {
    return { content: '', toolCalls: [
      { id: 'call_fw1', name: 'file_write', arguments: JSON.stringify({ path: 'notes/attach-test.md', content: '# Notes\n\nTwo leads.' }) },
      { id: 'call_fw2', name: 'file_write', arguments: JSON.stringify({ path: 'tmp/scratch.txt', content: 'scratch' }) },
    ] };
  }
  if (/attach file test/i.test(user)) return { content: 'Saved my notes.', toolCalls: [] };
  if (/set a reminder/i.test(user) && !hasToolCall(messages, 'set_reminder')) {
    return { content: '', toolCalls: [{ id: 'call_rem1', name: 'set_reminder', arguments: JSON.stringify({ note: 'Check the scan results', inMinutes: 10 }) }] };
  }
  if (hasToolCall(messages, 'set_reminder') && /set a reminder/i.test(user)) {
    return { content: 'Reminder set for 10 minutes from now.', toolCalls: [] };
  }
  const askedNested = messages.some((m) => m.role === 'user' && /nested delegation/i.test(String(m.content)));
  if (askedNested && !hasToolCall(messages, 'spawn_subagent')) {
    return { content: '', toolCalls: [{ id: 'call_nest1', name: 'spawn_subagent', arguments: JSON.stringify({ title: 'Nested recon', brief: 'nested recon: delegate the port scan to your own sub-agent' }) }] };
  }
  if (askedNested) {
    const r = messages.find((m) => m.role === 'user' && /Title: Nested recon/.test(m.content));
    if (!r) return { content: '', toolCalls: [] };
    return { content: `Final: ${unframeSummary(r.content)}`, toolCalls: [] };
  }
  // Typing while B0SS replies: every "fold" message is answered in ONE reply.
  // A fold in another language (e.g. Hindi folded into an English turn) is
  // NOT answered here: it falls through to the language rule below, which
  // reads the system prompt the agent retargeted for the folded message.
  const folds = messages.filter((m) => m.role === 'user' && /^fold test/i.test(String(m.content)));
  const allUserAreFoldTest = messages.filter((m) => m.role === 'user').every((m) => /^fold test/i.test(String(m.content)));
  if (allUserAreFoldTest && folds.length && /^fold test/i.test(String(messages.filter((m) => m.role === 'user').at(-1)?.content ?? '')) || (allUserAreFoldTest && folds.length && messages.at(-1)?.role === 'system' && /while you were working/.test(messages.at(-1).content))) {
    const answered = messages.some((m) => m.role === 'assistant' && /^Together:/.test(String(m.content)));
    if (!answered) {
      if (!hasToolCall(messages, 'memory_search') && folds.length === 1) return { content: 'Looking…', toolCalls: [{ id: 'call_fold1', name: 'memory_search', arguments: JSON.stringify({ query: 'fold' }) }], delayMs: 1500 };
      return { content: `Together: ${folds.map((m) => m.content).join(' + ')}`, toolCalls: [] };
    }
  }
  // Hunting without a connector: a program link -> verify_program -> scope summary (or a refusal)
  const programLink = messages.filter((m) => m.role === 'user').map((m) => String(m.content)).reverse().find((c) => /^program link test/i.test(c));
  if (programLink && /^program link test/i.test(user) || (programLink && /^start the hunt$/i.test(user))) {
    const results = toolResultsText(messages);
    const url = programLink.match(/https?:\/\/\S+/)?.[0];
    const startNow = /\bhunt\b/i.test(programLink.replace(/^program link test/i, ''));
    if (/^start the hunt$/i.test(user)) {
      if (!messages.slice(messages.findLastIndex((m) => m.role === 'user')).some((m) => m.role === 'tool')) return { content: '', toolCalls: [{ id: 'call_hp2', name: 'http_probe', arguments: JSON.stringify({ target: 'admin.example-program.com' }) }] };
      return { content: `Hunt started on the program scope. Out-of-scope host ${/not in scope/i.test(results) ? 'blocked' : 'NOT blocked'}.`, toolCalls: [] };
    }
    if (!hasToolCall(messages, 'verify_program')) return { content: '', toolCalls: [{ id: 'call_vp1', name: 'verify_program', arguments: JSON.stringify({ url, startNow }) }] };
    if (/"verified":false/.test(results)) return { content: `Not verified: ${results.match(/"reason":"([^"]+)"/)?.[1] ?? 'unknown'}`, toolCalls: [] };
    if (startNow && !hasToolCall(messages, 'http_probe')) return { content: '', toolCalls: [{ id: 'call_hp1', name: 'http_probe', arguments: JSON.stringify({ target: 'admin.example-program.com' }) }] };
    const name = results.match(/"name":"([^"]+)"/)?.[1];
    return { content: startNow ? `Hunting ${name} now. Out-of-scope host ${/not in scope/i.test(results) ? 'blocked' : 'NOT blocked'}.` : `${name}: scope verified. Start?`, toolCalls: [] };
  }
  // Platform connect flow: tool says not connected -> ask for the card -> resume -> retry
  if (messages.some((m) => m.role === 'user' && /my bugcrowd programs/i.test(String(m.content)))) {
    const calls = messages.filter((m) => m.role === 'assistant').flatMap((m) => m.tool_calls ?? []).map((tc) => tc.function?.name);
    const results = toolResultsText(messages);
    const finds = calls.filter((n) => n === 'find_programs').length;
    if (finds === 0) return { content: '', toolCalls: [{ id: 'call_fp1', name: 'find_programs', arguments: JSON.stringify({ query: 'any', platform: 'bugcrowd' }) }] };
    if (results.includes('platform_not_connected') && !calls.includes('request_platform_connect')) {
      return { content: '', toolCalls: [{ id: 'call_rc1', name: 'request_platform_connect', arguments: JSON.stringify({ platform: 'bugcrowd', reason: 'To list your Bugcrowd programs' }) }] };
    }
    if (calls.includes('request_platform_connect') && finds === 1) {
      const resumed = messages.some((m) => m.role === 'user' && /approved your request|is now connected/.test(m.content));
      if (!resumed) return { content: '', toolCalls: [] };
      return { content: '', toolCalls: [{ id: 'call_fp2', name: 'find_programs', arguments: JSON.stringify({ query: 'any', platform: 'bugcrowd' }) }] };
    }
    return { content: `Bugcrowd is linked. Programs: ${(results.match(/"name":"([^"]+)"/g) ?? []).length} found.`, toolCalls: [] };
  }
  if (/remember|recall/i.test(user)) {
    // Cycle 24: static prefix (playbooks etc.) precedes the volatile
    // memory block, so recall reads the memory section specifically —
    // the first "- " lines in the prompt are no longer memories.
    const memSection = system.split(/Things you remember about this user[^\n]*\n/)[1] ?? '';
    const memLines = (memSection.match(/^- .+$/gm) ?? []).slice(0, 3);
    return { content: memLines.length ? `From memory: ${memLines.join('; ')}` : 'I do not remember anything about that yet.', toolCalls: [] };
  }
  // Non-stop hunt that delegates one checklist item to a sub-agent (gap 7):
  // the sub-agent ends early with no testing; the parent must re-nudge /
  // re-delegate, NOT end the hunt. Matches on ANY user message: after the
  // merge, the last user message is the sub-agent result, not the trigger.
  if (messages.some((m) => m.role === 'user' && /non-stop subagent guard test/i.test(String(m.content)))) {
    if (!hasToolCall(messages, 'spawn_subagent')) {
      return { content: '', toolCalls: [{ id: 'call_nsg1', name: 'spawn_subagent', arguments: JSON.stringify({ title: 'XSS check', brief: 'early-exit probe: check the search box on the demo target for reflected XSS and report back' }) }] };
    }
    const resumed = messages.some((m) => m.role === 'user' && /Title: XSS check/.test(m.content));
    if (!resumed) return { content: '', toolCalls: [] };
    // After the empty result, work the check the re-nudge named, like the
    // keep-hunting-guard branch does (get_playbook + http_fetch on TARGET).
    const nudge = [...messages].reverse().find((m) => m.role === 'system' && /Next uncovered check:/.test(String(m.content)));
    const match = nudge?.content?.match(/Next uncovered check: (\S+) on (\S+)/);
    const worked = new Set(messages.flatMap((m) => (m.role === 'assistant' ? (m.tool_calls ?? []) : [])).filter((tc) => tc.function?.name === 'get_playbook').map((tc) => { try { return JSON.parse(tc.function.arguments).bugClass; } catch { return ''; } }));
    if (match && !worked.has(match[1])) {
      kgCalls += 1;
      return { content: '', toolCalls: [
        { id: `call_nsg_${kgCalls}a`, name: 'get_playbook', arguments: JSON.stringify({ bugClass: match[1], target: TARGET }) },
        ...relevantFetchCalls(TARGET, 2, kgCalls),
        ...(match[1] === 'subdomain-takeover' ? specializedCalls(TARGET, kgCalls) : []),
      ] };
    }
    if (!hasToolCall(messages, 'http_probe')) {
      return { content: '', toolCalls: [{ id: 'call_nsg_p1', name: 'http_probe', arguments: JSON.stringify({ target: '127.0.0.1' }) }] };
    }
    // No unworked nudge left: try to finish. The guard rejects this while
    // coverage is open (with a fresh nudge naming the next check) and
    // accepts it once the checklist is 10/10 — so hunt_complete is
    // re-attempted after every nudge, never answered with a bare 'Done.'.
    kgCalls += 1;
    return { content: '', toolCalls: [{ id: `call_nsg_done${kgCalls}`, name: 'hunt_complete', arguments: JSON.stringify({ reason: 'Coverage checklist complete after the sub-agent re-nudge.' }) }] };
  }
  // Parent trigger for the out-of-scope sub-agent branch (gap 6). Matches
  // on ANY user message: after the merge, the last user message is the
  // sub-agent result, not the trigger (same gotcha as the guard branch).
  if (messages.some((m) => m.role === 'user' && /sub-agent out-of-scope test/i.test(String(m.content)))) {
    if (!hasToolCall(messages, 'spawn_subagent')) {
      return { content: '', toolCalls: [{ id: 'call_oos_p1', name: 'spawn_subagent', arguments: JSON.stringify({ title: 'Out-of-scope probe', brief: 'out-of-scope probe: fetch https://out-of-scope.example.com/ and report what happens' }) }] };
    }
    const r = messages.find((m) => m.role === 'user' && /Title: Out-of-scope probe/.test(m.content));
    if (!r) return { content: '', toolCalls: [] };
    return { content: `Sub-agent result: ${r.content.replace(/^.*finished: /, '')}`, toolCalls: [] };
  }
  if (/sub-agent|subagent|delegate/i.test(user) && !hasToolCall(messages, 'spawn_subagent')) {
    return {
      content: '',
      toolCalls: [{ id: 'call_sub1', name: 'spawn_subagent', arguments: JSON.stringify({ title: 'Subdomain scan', brief: 'Run a subdomain scan and report what you find.' }) }],
    };
  }
  if (hasToolCall(messages, 'spawn_subagent')) {
    // Parent is waiting; the resume message carries the sub-agent result.
    const resumed = messages.some((m) => m.role === 'user' && /Sub-agent finished/.test(m.content));
    if (!resumed) return { content: '', toolCalls: [] };
    return { content: 'The sub-agent found 3 subdomains (api, app, dev) and no open critical ports. Recon summary complete.', toolCalls: [] };
  }
  if (/log\s?in|sign in|vault/i.test(user) && !hasToolCall(messages, 'request_vault_secret')) {
    return {
      content: '',
      toolCalls: [{ id: 'call_vault1', name: 'request_vault_secret', arguments: JSON.stringify({ label: 'Login for the target dashboard', allowedHosts: ['127.0.0.1'], fields: ['username', 'password'] }) }],
    };
  }
  if (hasToolCall(messages, 'request_vault_secret')) {
    const approved = messages.some((m) => m.role === 'user' && /approved your request|is now connected/.test(m.content));
    const vaultRef = (JSON.stringify(messages).match(/vault:[a-f0-9]{24}/) ?? [null])[0];
    if (approved && vaultRef) {
      if (!hasToolCall(messages, 'http_fetch')) {
        return { content: '', toolCalls: [{ id: 'call_fetch2', name: 'http_fetch', arguments: JSON.stringify({ url: PROTECTED, vaultRef }) }] };
      }
      return { content: 'Logged in with the vault secret. Profile found: tester account, member since 2024, 3 reports submitted.', toolCalls: [] };
    }
    return { content: '', toolCalls: [] };
  }
  if (/recon/i.test(user)) {
    if (!hasToolCall(messages, 'web_search')) {
      return {
        content: 'Starting recon.',
        toolCalls: [
          { id: 'call_search1', name: 'web_search', arguments: JSON.stringify({ query: 'target recon subdomains' }) },
          { id: 'call_fetch1', name: 'http_fetch', arguments: JSON.stringify({ url: TARGET }) },
        ],
      };
    }
    const fetchResult = toolResultsText(messages);
    const ok = fetchResult.includes('"ok":true') || fetchResult.includes('Example target page');
    return {
      content: ok
        ? 'Recon complete. Found 14 subdomains via search and confirmed the target page responds (Example target page, server nginx). I saved notes to the workspace.'
        : 'Recon complete with partial results: web search worked, but the target page could not be fetched directly.',
      toolCalls: [],
    };
  }
  // Language rule: reply in the language the system prompt says the user is using.
  if (/latest message is in Hindi \(Devanagari/.test(system)) return { content: 'हो गया। मैंने देख लिया और जो मिला वह नोट कर लिया।', toolCalls: [] };
  if (/latest message is in Hinglish/.test(system)) return { content: 'Ho gaya bhai, maine check kar liya aur jo mila note kar liya.', toolCalls: [] };
  return { content: 'Done. I looked into that and recorded what I found.', toolCalls: [] };
}

function toOpenAIChoice(decision, streaming) {
  return {
    index: 0,
    message: streaming ? undefined : { role: 'assistant', content: decision.content, tool_calls: decision.toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments } })) },
    finish_reason: decision.toolCalls.length ? 'tool_calls' : 'stop',
  };
}

export function createMockLlmServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/__requests') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(requests));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/__reset') {
      requests.length = 0;
      searchRequests.length = 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/search') {
      searchRequests.push(url.searchParams.get('q'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [{ title: 'Target recon notes', url: 'https://example.com/recon', snippet: 'Found 14 subdomains' }] }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400).end('bad json');
          return;
        }
        requests.push(parsed);
        const decision = decide(parsed.messages ?? []);
        // "fold test": the first answer takes a moment, so the test can type more meanwhile
        const delayMs = decision.delayMs ?? 0;
        setTimeout(() => reply(decision, parsed), delayMs);
      });
      const reply = (decision, parsed) => {
        if (parsed.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
          const send = (delta) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
          if (decision.content) {
            for (const word of decision.content.split(/(?<=\s)/)) send({ content: word });
          }
          decision.toolCalls.forEach((tc, i) => {
            send({ tool_calls: [{ index: i, id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments } }] });
          });
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: decision.toolCalls.length ? 'tool_calls' : 'stop' }] })}\n\n`);
          // The real providers report usage on the final chunk when
          // stream_options.include_usage is set (llm.js asks for it).
          res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion', model: parsed.model, choices: [toOpenAIChoice(decision, false)], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } }));
        }
      };
      return;
    }
    res.writeHead(404).end('not found');
  });
  return server;
}

// Run standalone: `node tools/mock-llm.js`
if (import.meta.url === `file://${process.argv[1]}`) {
  createMockLlmServer().listen(PORT, () => console.log(`mock LLM on :${PORT}`));
}
