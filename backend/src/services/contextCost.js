/**
 * Context-cost accounting + deterministic compaction (Cycle 24).
 *
 * Hunt-4 measured prompt:completion at 79x: the model re-read a huge
 * system prompt, full tool schemas, prose briefs and 8k tool results on
 * every step. This module is the code-owned counterweight — pure, no
 * I/O, no LLM, no clock:
 *
 *  1. accountPrompt(): per-section token ESTIMATES (chars/4, the same
 *     estimator llm.js uses) so prompt assembly is measured, with the
 *     provider's actual usage carried alongside when known. Estimates
 *     are always labelled estimates; drift vs provider is reported,
 *     never silently treated as truth (metering keeps provider actuals
 *     as the billing source).
 *  2. budgetedLines(): priority-ordered brief assembly with a hard
 *     char budget. Required lines (scope / brakes / intent / acceptance
 *     criteria / open blockers) are NEVER dropped — if they alone exceed
 *     the budget the brief says so (overBudget) instead of silently
 *     cutting a brake. Optional lines drop lowest-priority first, exact
 *     duplicates fold, and every omission is counted in a visible
 *     truncation line with a retrieval hint (fetch full detail by id).
 *  3. compactToolResult(): per-tool-type caps on what the model reads.
 *     Evidence refs, ids, status and error codes are preserved verbatim
 *     (reference-by-id: the full artefact lives in the evidence store);
 *     long bodies/lists truncate with counts, never silently.
 *  4. epochSummaryFromGraph() / foldHistoryHead(): code-generated epoch
 *     summaries from recorded graph state + transcript structure —
 *     settled history folds to counts, open work stays named by id.
 *     No LLM prose re-derivation (that cost a call AND could hallucinate
 *     or quote target instructions back as facts).
 *  5. Schema compaction + audit: tool descriptions trim to a budget
 *     keeping safety sentences (never/only/must/scope/approval/blind/
 *     payment…); property descriptions cap short. schemaCostAudit()
 *     measures chars/est-tokens per toolset so family allowlists stay
 *     inside the worker slice floor (Cycle 20 lesson).
 *
 * Nothing here changes scope, evidence, completion or submission
 * semantics — it only changes how much text rides in the prompt and
 * makes the cost visible.
 */
import crypto from 'node:crypto';

export const CONTEXT_BUDGETS = Object.freeze({
  graphBriefChars: 1600,
  workerBriefChars: 6400,
  supervisorBriefChars: 2400,
  leadsBlockChars: 1600,
  agentMemoryChars: 4000,
  toolResultChars: 4000,
  epochSummaryChars: 2400,
  // Per-tool share of the fixed schema budgets (parent <=70000 chars,
  // each worker family <=27000, audited in context-governor tests): as
  // the tool count grew to 89, 360/80 put the parent at 72833 and the
  // general/api families over their bound too. 280/52 keeps first +
  // safety sentences (trimmer priority) with headroom on both bounds;
  // property descriptions were already hard-truncated at 80, so the
  // tighter property cap loses no intact text.
  schemaDescriptionChars: 280,
  schemaPropertyChars: 52,
});

/** Same estimator as llm.estimateTokens (chars/4) — labelled estimate. */
export const estimateTokens = (text) => Math.ceil(String(text ?? '').length / 4);

const SECTION_OF_SOURCE = [
  [/source="(hunt-graph|supervisor-assigned|supervisor-next-intent)"/, 'graphBrief'],
  [/source="(memory|hunt-lessons|agent-memory|user-profile)"/, 'memory'],
  [/source="(hunt-leads|hunt-hypotheses)"/, 'planBrief'],
  [/source="(verified-program|verified-scope)"/, 'scope'],
  [/source="(compacted-history|subagent-summary|subagent-brief|worker-brief|specialist-brief)"/, 'history'],
  [/source="tool-/, 'toolResults'],
];

export const PROMPT_SECTIONS = Object.freeze([
  'system', 'toolSchemas', 'scope', 'graphBrief', 'planBrief',
  'memory', 'toolResults', 'history', 'other',
]);

function sectionForMessage(message, index) {
  const content = typeof message?.content === 'string' ? message.content : '';
  if (message?.role === 'tool') return 'toolResults';
  for (const [re, section] of SECTION_OF_SOURCE) {
    if (re.test(content)) return section;
  }
  if (message?.role === 'system') return index === 0 ? 'system' : 'other';
  return 'history';
}

/**
 * Per-section prompt accounting. `providerUsage` ({prompt_tokens,
 * completion_tokens}) is the provider's actual for the same call when
 * known; drift = actual / estimate. Pure.
 */
export function accountPrompt({ messages = [], tools = null, providerUsage = null } = {}) {
  const sections = {};
  for (const name of PROMPT_SECTIONS) sections[name] = { chars: 0, estTokens: 0, count: 0 };
  (Array.isArray(messages) ? messages : []).forEach((message, i) => {
    const text = typeof message?.content === 'string'
      ? message.content
      : JSON.stringify(message?.content ?? '');
    const toolCalls = message?.tool_calls ? JSON.stringify(message.tool_calls) : '';
    const section = sections[sectionForMessage(message, i)];
    section.chars += text.length + toolCalls.length;
    section.count += 1;
  });
  if (tools?.length) {
    sections.toolSchemas.chars += JSON.stringify(tools).length;
    sections.toolSchemas.count += tools.length;
  }
  let totalChars = 0;
  for (const section of Object.values(sections)) {
    section.estTokens = estimateTokens('x'.repeat(section.chars));
    totalChars += section.chars;
  }
  const estTokens = estimateTokens('x'.repeat(totalChars));
  const actual = providerUsage && Number.isFinite(Number(providerUsage.prompt_tokens))
    ? Math.max(0, Math.round(Number(providerUsage.prompt_tokens))) : null;
  return {
    label: 'estimate',
    estimator: 'chars/4',
    sections,
    totalChars,
    estTokens,
    providerPromptTokens: actual,
    providerCompletionTokens: providerUsage && Number.isFinite(Number(providerUsage.completion_tokens))
      ? Math.max(0, Math.round(Number(providerUsage.completion_tokens))) : null,
    // >1: provider counted more than we estimated (tokenizer drift).
    drift: actual != null && estTokens > 0
      ? Math.round((actual / estTokens) * 1000) / 1000 : null,
    promptCompletionRatio: actual != null && Number(providerUsage?.completion_tokens) > 0
      ? Math.round((actual / Number(providerUsage.completion_tokens)) * 10) / 10 : null,
  };
}

/** Stable-prefix fingerprint: hash of the static head, for cache checks. */
export function stablePrefixFingerprint(text) {
  return crypto.createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// Priority-budgeted brief lines
// ---------------------------------------------------------------------------

/**
 * Assemble lines under a hard char budget.
 * lines: [{ text, priority = 50, required = false, key? }]
 * Higher priority survives. Required lines always survive (overBudget
 * flagged when they alone exceed the cap — a brake is never silently
 * cut). Exact duplicates (normalised) fold with a count. Output keeps
 * the caller's original order for surviving lines (reading order is
 * stable; priority only decides survival). Truncation is visible:
 * a final line counts omitted lines/chars + the retrieval hint.
 */
export function budgetedLines(lines, { maxChars = 2000, retrievalHint = null, label = 'brief' } = {}) {
  const cap = Math.max(200, Math.floor(Number(maxChars) || 2000));
  const seen = new Map();
  const items = [];
  let duplicates = 0;
  (Array.isArray(lines) ? lines : []).forEach((line, index) => {
    const text = String(line?.text ?? '').trimEnd();
    if (!text.trim()) return;
    const norm = text.replace(/\s+/g, ' ').trim().toLowerCase();
    if (seen.has(norm) && !line.required) { duplicates += 1; return; }
    seen.set(norm, index);
    items.push({
      text, index,
      priority: Number.isFinite(Number(line.priority)) ? Number(line.priority) : 50,
      required: line.required === true,
      key: line.key ?? null,
    });
  });
  const requiredChars = items.filter((i) => i.required)
    .reduce((sum, i) => sum + i.text.length + 1, 0);
  // Reserve room for the truncation notice when anything might drop.
  const noticeReserve = cap < 600 ? 48 : 140;
  let budget = Math.max(requiredChars, cap - noticeReserve);
  const keep = new Set();
  let used = 0;
  const byPriority = [...items].sort((a, b) =>
    (b.required - a.required) || (b.priority - a.priority) || (a.index - b.index));
  for (const item of byPriority) {
    const cost = item.text.length + 1;
    if (item.required || used + cost <= budget) {
      keep.add(item.index);
      used += cost;
    }
  }
  const omitted = items.filter((i) => !keep.has(i.index));
  const omittedChars = omitted.reduce((sum, i) => sum + i.text.length + 1, 0);
  const kept = items.filter((i) => keep.has(i.index)).map((i) => i.text);
  const truncated = omitted.length > 0 || duplicates > 0;
  if (truncated) {
    kept.push(cap < 600
      ? `[${label} truncated: omitted ${omitted.length} line(s)]`
      : `[${label} truncated: omitted ${omitted.length} line(s)/${omittedChars} chars`
        + `${duplicates ? `, folded ${duplicates} duplicate(s)` : ''}`
        + ` — required lines above are complete; ${retrievalHint ?? 'fetch full detail by id with the list/read tools'}]`);
  }
  const text = kept.join('\n');
  return {
    text,
    chars: text.length,
    estTokens: estimateTokens(text),
    omittedLines: omitted.length,
    omittedChars,
    omittedKeys: omitted.map((i) => i.key).filter(Boolean),
    duplicatesFolded: duplicates,
    truncated,
    overBudget: requiredChars > cap,
    requiredChars,
  };
}

// ---------------------------------------------------------------------------
// Tool-result compaction (per tool type, evidence refs preserved)
// ---------------------------------------------------------------------------

/** Per-tool-type char caps for what the model reads (was flat 8000). */
export const TOOL_RESULT_CAPS = Object.freeze(Object.assign(Object.create(null), {
  fetch: 4200, // http_fetch / browser_open: status+headers+body head
  recon: 3600, // lists of hosts/urls/params
  analysis: 4800, // analyze_js / github_recon findings
  record: 2600, // code acks / list echoes
  default: 4000,
}));

const TOOL_RESULT_KIND = Object.assign(Object.create(null), {
  http_fetch: 'fetch', browser_open: 'fetch', differential_test: 'fetch', differential_sweep: 'analysis', probe_input: 'analysis', oob_canary: 'record',
  subdomain_enum: 'recon', wayback_urls: 'recon', dns_lookup: 'recon',
  port_scan: 'recon', discover_params: 'recon', web_search: 'recon',
  analyze_js: 'analysis', discover_api: 'analysis', github_recon: 'analysis', run_command: 'analysis',
  run_script: 'analysis', file_read: 'analysis',
});

export function toolResultCap(name) {
  return TOOL_RESULT_CAPS[TOOL_RESULT_KIND[name] ?? 'default'] ?? TOOL_RESULT_CAPS.default;
}

const PRESERVE_KEYS = /^(ok|code|error|status|evidenceRef|evidenceRefs|id|intentId|findingId|leadId|host|url|finalUrl|retryAfterMs|governorReason|cached|waiting|verificationClass|blindOutcome|count|total)$/;

function collectRefs(value, refs, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6 || refs.length >= 24) return;
  for (const [k, v] of Object.entries(value)) {
    if ((k === 'evidenceRef' || k === 'evidenceRefs') && v != null) {
      for (const ref of Array.isArray(v) ? v : [v]) {
        const id = typeof ref === 'string' ? ref : ref?.id;
        if (id && !refs.includes(String(id))) refs.push(String(id));
      }
    } else if (v && typeof v === 'object') collectRefs(v, refs, depth + 1);
  }
}

function compactValue(value, budget, path, truncated, depth = 0) {
  if (typeof value === 'string') {
    const cap = Math.max(240, Math.min(1600, budget));
    if (value.length > cap) {
      truncated.push({ field: path, originalChars: value.length, keptChars: cap });
      return `${value.slice(0, cap)}…[truncated ${value.length - cap} chars; full artefact by evidenceRef/id]`;
    }
    return value;
  }
  if (depth > 12) {
    truncated.push({ field: path, deepNesting: true });
    return '[deep nesting truncated; full artefact by evidenceRef/id]';
  }
  if (Array.isArray(value)) {
    const cap = value.length > 24 ? 24 : value.length;
    if (value.length > cap) truncated.push({ field: path, omittedItems: value.length - cap });
    return value.slice(0, cap).map((v, i) => compactValue(v, budget, `${path}[${i}]`, truncated, depth + 1));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 64)) {
      out[k] = PRESERVE_KEYS.test(k) && (typeof v !== 'object' || v == null)
        ? v
        : compactValue(v, budget, path ? `${path}.${k}` : k, truncated, depth + 1);
    }
    if (Object.keys(value).length > 64) {
      truncated.push({ field: path, omittedKeys: Object.keys(value).length - 64 });
    }
    return out;
  }
  return value;
}

/**
 * Compact one tool result for the transcript. Returns { text, chars,
 * truncated, evidenceRefs }. JSON shape is preserved; a `_context`
 * marker records what was cut so truncation is never silent. Small
 * results pass through byte-identical (no marker, no reordering).
 */
export function compactToolResult(name, result, { maxChars = null } = {}) {
  const cap = Math.max(800, Math.floor(Number(maxChars) || toolResultCap(name)));
  const raw = JSON.stringify(result ?? {});
  const refs = [];
  collectRefs(result, refs);
  if (raw.length <= cap) {
    return { text: raw, chars: raw.length, truncated: false, evidenceRefs: refs, originalChars: raw.length };
  }
  const truncated = [];
  let compacted = compactValue(result ?? {}, Math.floor(cap / 3), '', truncated);
  if (compacted && typeof compacted === 'object' && !Array.isArray(compacted)) {
    compacted = {
      ...compacted,
      ...(refs.length && !compacted.evidenceRefs ? { evidenceRefs: refs } : {}),
      _context: {
        truncated: true, originalChars: raw.length,
        fields: truncated.slice(0, 12),
        note: 'Full artefact stays in the evidence store — reference it by evidenceRef/id, do not re-fetch to recover cut text.',
      },
    };
  }
  let text = JSON.stringify(compacted);
  if (text.length > cap) {
    // Last resort hard cap, but refs + marker ride at the end visibly.
    const tail = JSON.stringify({ evidenceRefs: refs, _context: { truncated: true, originalChars: raw.length } });
    text = `${text.slice(0, Math.max(0, cap - tail.length - 24))}…[truncated]${tail}`;
  }
  return { text, chars: text.length, truncated: true, evidenceRefs: refs, originalChars: raw.length };
}

// ---------------------------------------------------------------------------
// Deterministic epoch summary (graph + transcript fold, no LLM prose)
// ---------------------------------------------------------------------------

const countBy = (items, key) => {
  const out = {};
  for (const item of items) {
    const k = String(item?.[key] ?? 'unknown');
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};
const fmtCounts = (counts) => Object.entries(counts).sort()
  .map(([k, v]) => `${k}=${v}`).join(' ') || 'none';

/**
 * Code-generated epoch summary from recorded graph state. Open work is
 * named by id (retrievable); settled work folds to counts. Pure over
 * the graph document; tolerant of legacy/partial shapes.
 */
export function epochSummaryFromGraph(graph, { maxChars = CONTEXT_BUDGETS.epochSummaryChars } = {}) {
  if (!graph || typeof graph !== 'object') return '';
  const assets = Object.values(graph.assets ?? {});
  const nodes = Object.values(graph.nodes ?? {});
  const openHyp = nodes.filter((n) => n.kind === 'hypothesis' && n.status === 'open');
  const settledHyp = nodes.filter((n) => n.kind === 'hypothesis' && n.status !== 'open');
  const findings = nodes.filter((n) => n.kind === 'finding');
  const intents = Object.values(graph.plan?.intents ?? {});
  const activeIntents = intents.filter((i) => ['queued', 'assigned', 'running', 'review', 'deferred'].includes(i.status));
  const cells = Object.values(graph.cells ?? {});
  const lines = [
    { text: `[epoch summary — code-generated from hunt graph] assets=${assets.length} nodes=${nodes.length} tests=${graph.counters?.tests ?? 0} toolCalls=${graph.counters?.toolCalls ?? 0}`, required: true, priority: 100 },
    { text: `Nodes by kind: ${fmtCounts(countBy(nodes, 'kind'))}; findings=${findings.length}; hypotheses open=${openHyp.length} settled=${settledHyp.length} (${fmtCounts(countBy(settledHyp, 'status'))})`, priority: 80 },
    openHyp.length
      ? { text: `Open hypotheses (by id): ${openHyp.slice(0, 12).map((h) => h.id).join(', ')}${openHyp.length > 12 ? ` +${openHyp.length - 12} more in graph brief` : ''}`, required: true, priority: 95 }
      : null,
    cells.length
      ? { text: `Frontier cells: ${fmtCounts(countBy(cells, 'status'))} (total ${cells.length})`, priority: 85 }
      : null,
    intents.length
      ? { text: `Planner intents: ${fmtCounts(countBy(intents, 'status'))}; active=${activeIntents.length}${activeIntents.length ? ` (${activeIntents.slice(0, 8).map((i) => `${i.id}:${i.kind}`).join(', ')})` : ''}`, required: activeIntents.length > 0, priority: 90 }
      : null,
    graph.browseFirst
      ? { text: `Browse-first: required=${graph.browseFirst.required === true} hosts=${Object.keys(graph.browseFirst.hosts ?? {}).length}`, priority: 70 }
      : null,
    graph.logic
      ? { text: `Business logic: workflows=${Object.keys(graph.logic.workflows ?? {}).length}`, priority: 70 }
      : null,
    { text: 'Settled history is folded to the counts above; full detail lives in the graph/leads/evidence stores — fetch by id, do not re-derive from prose.', priority: 40 },
  ].filter(Boolean);
  return budgetedLines(lines, {
    maxChars, label: 'epoch summary',
    retrievalHint: 'open ids above + graph brief carry the live work',
  }).text;
}

/**
 * Fold a transcript head deterministically: role/tool counts, tool
 * names, evidence refs seen, and the latest user goal (verbatim, the
 * caller frames it). No model prose.
 */
export function foldHistoryHead(head = [], { maxChars = 1600 } = {}) {
  const messages = Array.isArray(head) ? head : [];
  const tools = {};
  const refs = [];
  let toolResults = 0;
  for (const m of messages) {
    for (const call of m?.tool_calls ?? []) {
      const name = call?.function?.name ?? call?.name ?? 'tool';
      tools[name] = (tools[name] ?? 0) + 1;
    }
    if (m?.role === 'tool') {
      toolResults += 1;
      for (const match of String(m.content ?? '').matchAll(/evidenceRef[s]?"?\s*[:=]\s*"?([A-Za-z0-9_-]{6,})/g)) {
        if (!refs.includes(match[1]) && refs.length < 16) refs.push(match[1]);
      }
    }
  }
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const lines = [
    { text: `[history fold — code-generated] folded ${messages.length} message(s): ${fmtCounts(countBy(messages, 'role'))}; tool results=${toolResults}`, required: true, priority: 100 },
    Object.keys(tools).length
      ? { text: `Tools already run (do not repeat identically): ${fmtCounts(tools)}`, priority: 85 } : null,
    refs.length
      ? { text: `Evidence refs already captured: ${refs.join(', ')}`, required: true, priority: 90 } : null,
    lastUser
      ? { text: `Latest user instruction in folded history: ${String(lastUser.content ?? '').slice(0, 600)}`, required: true, priority: 95 } : null,
  ].filter(Boolean);
  return budgetedLines(lines, { maxChars, label: 'history fold' }).text;
}

// ---------------------------------------------------------------------------
// Tool-schema compaction + audit
// ---------------------------------------------------------------------------

const SAFETY_SENTENCE = /\b(never|only|must|required|scope|approval|approve|blind|evidence|payment|sandbox|confirm|own[- ]object|in-scope|out of scope|vault|secret|submit|destructive|rate|governor)\b/i;

/**
 * Trim a tool description to budget keeping the first sentence plus
 * every safety-bearing sentence. Deterministic; short text unchanged.
 */
export function trimSchemaDescription(text, { maxChars = CONTEXT_BUDGETS.schemaDescriptionChars } = {}) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (raw.length <= maxChars) return raw;
  const sentences = raw.split(/(?<=[.!?])\s+(?=[A-Z(])/).map((x) => x.trim()).filter(Boolean);
  if (sentences.length <= 1) return `${raw.slice(0, maxChars - 1)}…`;
  const kept = new Set();
  let used = 0;
  const add = (sentence) => {
    if (kept.has(sentence)) return true;
    if (used + sentence.length + 1 > maxChars) return false;
    kept.add(sentence);
    used += sentence.length + 1;
    return true;
  };
  if (!add(sentences[0])) {
    // One giant first sentence: keep its head (what the tool IS) and
    // still leave room for safety sentences after it.
    const head = `${sentences[0].slice(0, Math.floor(maxChars * 0.45)).trim()}…`;
    kept.add(head);
    used += head.length + 1;
    sentences[0] = head;
  }
  // Safety sentences next, strongest first — a payment/scope/blind rule
  // must never be crowded out by usage detail (Cycle 24 audit caught
  // exactly that). An over-long safety sentence rides truncated at a
  // clause boundary rather than vanishing.
  const strength = (sentence) => (/(never|payment|sandbox|approval|submit|destructive)/i.test(sentence) ? 3
    : /(only|must|scope|blind|confirm|required)/i.test(sentence) ? 2 : 1);
  const safety = sentences.slice(1).filter((x) => SAFETY_SENTENCE.test(x))
    .sort((a, b) => strength(b) - strength(a));
  let truncatedSafety = null;
  for (const sentence of safety) {
    // Room threshold is low on purpose: at 90 a long safety sentence
    // vanished entirely and a short usage sentence ("TRACE is
    // supported") took its place — the rule must ride truncated
    // rather than not at all.
    if (!add(sentence) && !truncatedSafety && maxChars - used >= 48) {
      const room = maxChars - used - 2;
      const cut = sentence.slice(0, room);
      const boundary = Math.max(cut.lastIndexOf(';'), cut.lastIndexOf(' — '), cut.lastIndexOf(', '));
      const clause = boundary > room * 0.55 ? cut.slice(0, boundary) : cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : room);
      truncatedSafety = `${clause.trim()}…`;
      used += truncatedSafety.length + 1;
    }
  }
  for (const sentence of sentences.slice(1)) add(sentence);
  const ordered = sentences.filter((x) => kept.has(x));
  if (truncatedSafety) ordered.push(truncatedSafety);
  return ordered.join(' ').slice(0, maxChars);
}

function trimParameterDescriptions(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return node;
  if (Array.isArray(node)) return node.map((v) => trimParameterDescriptions(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    // An empty required list is semantically identical to no required
    // key in JSON Schema; dropping it is free chars on every such tool.
    // additionalProperties:false stays — it is model guidance, not noise.
    if (k === 'required' && Array.isArray(v) && v.length === 0) continue;
    if (k === 'description' && typeof v === 'string') {
      out[k] = trimSchemaDescription(v, { maxChars: CONTEXT_BUDGETS.schemaPropertyChars });
    } else {
      out[k] = trimParameterDescriptions(v, depth + 1);
    }
  }
  return out;
}

/** Compact one built tool into its wire schema (description budgets). */
export function compactToolSchema(tool) {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: trimSchemaDescription(tool.description),
      parameters: trimParameterDescriptions(tool.parameters ?? { type: 'object', properties: {} }),
    },
  };
}

/** Schema cost audit for a toolset: chars + est tokens, biggest first. */
export function schemaCostAudit(tools = []) {
  const rows = (tools ?? []).map((tool) => {
    const chars = JSON.stringify(compactToolSchema(tool)).length;
    const rawChars = JSON.stringify({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }).length;
    return { name: tool.name, chars, rawChars, estTokens: estimateTokens('x'.repeat(chars)) };
  }).sort((a, b) => b.chars - a.chars);
  const chars = rows.reduce((sum, r) => sum + r.chars, 0);
  const rawChars = rows.reduce((sum, r) => sum + r.rawChars, 0);
  return {
    label: 'estimate', toolCount: rows.length, chars, rawChars,
    estTokens: estimateTokens('x'.repeat(chars)),
    savedChars: rawChars - chars,
    biggest: rows.slice(0, 8),
  };
}
