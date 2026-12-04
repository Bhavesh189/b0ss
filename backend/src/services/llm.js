/**
 * LLM provider client — any OpenAI-compatible chat completions API.
 *
 * The agent never invents replies: when no provider is configured every call
 * throws `ai_not_configured` (503) and the hunt tells the user plainly.
 *
 * Cost controls live here:
 *  - two models: a strong one for planning/reporting and a cheap one for small
 *    jobs (titles, memory extraction, summaries); both are env-configurable;
 *  - per-hunt token budgets (checked by the agent loop, counted here);
 *  - a tiny in-memory cache for deterministic, non-streaming calls (titles,
 *    memory extraction) so the same prompt is never paid for twice;
 *  - the system prompt is kept stable across turns so providers that cache
 *    prompts automatically (OpenAI, Anthropic-compatible, etc.) can reuse it.
 */
import crypto from 'node:crypto';
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { currentMeter, assertWithinBudget, recordUsage } from './metering.js';
import { readUsage, isTrainingTierModel } from '../config/pricing.js';
import { redactSecrets } from '../lib/redact.js';

export function llmConfigured() {
  return config.aiConfigured;
}

// ---- hybrid routing: laptop relay first, direct key as the safety net -------
/*
  AI_RELAY_URL points at the relay on Bhavesh's laptop (paid key). Its health is
  checked at most every 30 s with a 2 s timeout and cached. Up -> calls go there;
  any connection error / timeout / 5xx / 429 / auth failure from the relay marks it
  down and the same call goes to AI_BASE_URL with the normal retry + model fallback.
  Metering and budgets run the same way on both paths.
*/
const RELAY_TTL_MS = 30_000;
const RELAY_DOWN_TTL_MS = 30_000;
const relay = { state: 'unknown', checkedAt: 0, lastError: null, served: 0, failed: 0 };

function relayBase() {
  return config.AI_RELAY_URL.replace(/\/$/, '');
}

export async function relayStatus({ fresh = false } = {}) {
  if (!config.aiRelayConfigured) return 'off';
  const ttl = relay.state === 'down' ? RELAY_DOWN_TTL_MS : RELAY_TTL_MS;
  if (!fresh && relay.state !== 'unknown' && Date.now() - relay.checkedAt < ttl) return relay.state;
  try {
    const res = await fetch(`${relayBase()}/health`, { headers: { 'x-relay-token': config.AI_RELAY_TOKEN }, signal: AbortSignal.timeout(2000) });
    relay.state = res.ok ? 'up' : 'down';
    relay.lastError = res.ok ? null : `health ${res.status}`;
  } catch (err) {
    relay.state = 'down';
    relay.lastError = err.name === 'TimeoutError' ? 'timeout' : 'unreachable';
  }
  relay.checkedAt = Date.now();
  return relay.state;
}

function markRelayDown(reason) {
  relay.state = 'down';
  relay.checkedAt = Date.now();
  relay.lastError = reason;
  relay.failed += 1;
  logger.warn({ reason }, 'AI relay unavailable, using the direct key');
}

/** For /health and the admin page. */
export function relayInfo() {
  return { state: config.aiRelayConfigured ? relay.state : 'off', checkedAt: relay.checkedAt ? new Date(relay.checkedAt).toISOString() : null, lastError: relay.lastError, servedSinceStart: relay.served, fallbacksSinceStart: relay.failed };
}

/** Test hook */
export function resetRelayCache() {
  Object.assign(relay, { state: 'unknown', checkedAt: 0, lastError: null, served: 0, failed: 0 });
}

export function requireLlm() {
  if (!llmConfigured()) throw errors.aiNotConfigured();
}

/** Rough token estimate (English text averages ~4 chars per token). */
export function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length / 4);
}

export function pickModel(kind = 'strong') {
  if (kind === 'fast') return config.AI_FAST_MODEL || config.AI_MODEL;
  return config.AI_MODEL;
}

// ---- response cache (deterministic non-streaming calls only) ----------------
const cache = new Map(); // key -> { at, value }
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 200;

function cacheKey(model, messages, tools) {
  return crypto.createHash('sha256').update(JSON.stringify({ model, messages, tools: tools?.map((t) => t.function?.name) ?? null })).digest('hex');
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), value });
}

// ---- SSE parsing ----------------------------------------------------------

function parseSseChunk(text, onEvent) {
  for (const block of text.split('\n\n')) {
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        onEvent(JSON.parse(payload));
      } catch {
        /* partial JSON at a chunk boundary: the buffer handles it */
      }
    }
  }
}

/**
 * One chat completions call.
 * - `stream: true` + `onDelta(text)` streams tokens; the returned `content` is the full text.
 * - `tools` is an array of OpenAI-style function definitions.
 * Returns `{ content, toolCalls: [{id, name, arguments}], usage, model, finishReason }`.
 */
export async function chatCompletions({ messages, tools = null, model, stream = false, onDelta = null, signal = null, maxTokens = config.AI_MAX_OUTPUT_TOKENS, temperature = 0.2, useCache = false, meter = null }) {
  requireLlm();
  const chosen = model || pickModel('strong');
  // Contributor-tier models let the provider train on the traffic: never with user data.
  if (isTrainingTierModel(chosen) && config.AI_ALLOW_TRAINING_TIER !== 'true') {
    throw errors.server('This AI model is a training-tier model and is turned off for user data.');
  }
  // Spending control: who pays for this call (set by the worker / voice call / route).
  const meterCtx = meter ?? currentMeter();
  await assertWithinBudget(meterCtx?.userId ?? null, { free: Boolean(meterCtx?.free) });
  const url = `${config.AI_BASE_URL.replace(/\/$/, '')}/chat/completions`;
  const directAuth = { Authorization: `Bearer ${config.AI_API_KEY}` };

  if (useCache && !stream) {
    const hit = cacheGet(cacheKey(chosen, messages, tools));
    if (hit) return structuredClone(hit);
  }

  const body = {
    model: chosen,
    messages,
    temperature,
    max_tokens: maxTokens,
    stream,
    // Ask for the token counts on streams too (sent as a last chunk), so usage is never guessed.
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    ...(tools?.length ? { tools, tool_choice: 'auto' } : {}),
  };
  applyReasoningEffort(body);

  /*
    Providers (Gemini especially) sometimes answer 503 "high demand" or 5xx for a few
    seconds. Retry the same model with a short backoff, then fall back to the other
    configured model, so a hunt does not die on a temporary spike.
  */
  const candidates = [chosen, ...fallbackModels(chosen)];
  const TRANSIENT = new Set([500, 502, 503, 504]);
  let res;
  let lastError;
  let route = 'direct';

  // 1) Laptop relay, when it's up. One try: if it hiccups, the direct path takes over.
  if ((await relayStatus()) === 'up') {
    try {
      const relayed = await sendOnce(`${relayBase()}/chat/completions`, body, signal, { 'x-relay-token': config.AI_RELAY_TOKEN });
      if (relayed.ok) {
        res = relayed;
        route = 'relay';
        relay.served += 1;
      } else {
        await relayed.text().catch(() => '');
        markRelayDown(`status ${relayed.status}`);
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      markRelayDown(err.message);
    }
  }
  if (!res && !config.aiDirectConfigured) throw errors.server('The AI server (laptop) is offline and no backup AI key is set on this server.');

  // 2) Direct key (Render's own), with retry + model fallback.
  if (!res) outer: for (const candidate of candidates) {
    body.model = candidate;
    applyReasoningEffort(body);
    if (isTrainingTierModel(candidate) && config.AI_ALLOW_TRAINING_TIER !== 'true') continue;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await sleep(800 * 2 ** (attempt - 1), signal);
      try {
        res = await sendOnce(url, body, signal, directAuth);
      } catch (err) {
        // No HTTP response at all (DNS / connection blip): the retry loop
        // only ran on 5xx responses, so a network failure used to kill the
        // whole turn on the first try. Retry it like a 5xx instead.
        if (signal?.aborted) throw err;
        lastError = err.message;
        logger.warn({ model: candidate, attempt, error: err.message }, 'AI provider unreachable, retrying');
        continue;
      }
      if (res.ok) {
        if (candidate !== chosen) logger.warn({ from: chosen, to: candidate }, 'AI fell back to another model');
        break outer;
      }
      if (!TRANSIENT.has(res.status)) break outer; // auth, bad request, rate limit: no point retrying
      lastError = await res.text().catch(() => '');
      logger.warn({ status: res.status, model: candidate, attempt }, 'AI provider busy, retrying');
    }
  }

  if (!res) {
    // Every candidate was skipped (training-tier) or unreachable: no
    // response object exists at all, so there is no status to report.
    // (Used to be a raw TypeError from `res.ok` below.)
    throw errors.server('The AI provider could not be reached. Please try again.');
  }
  if (!res.ok) {
    const detail = res.bodyUsed ? lastError : await res.text().catch(() => '');
    logger.warn({ status: res.status }, 'AI provider error');
    if (res.status === 401 || res.status === 403) throw errors.server('The AI provider rejected the API key');
    if (res.status === 429) throw errors.rateLimited(30);
    if (TRANSIENT.has(res.status)) throw errors.server('The AI model is busy right now. Please try again in a minute.');
    // The provider's own error text goes to the log only (redacted); the user gets a clean message.
    if (detail) logger.warn({ status: res.status, detail: redactSecrets(detail.slice(0, 300)) }, 'AI provider error body');
    // 404 almost always means a wrong AI_MODEL id or an AI_BASE_URL without
    // its version path (e.g. https://api.meta.ai instead of https://api.meta.ai/v1).
    if (res.status === 404) logger.error({ model: body.model, baseUrlHasVersion: /\/v\d/.test(config.AI_BASE_URL ?? '') }, 'AI provider 404: check AI_MODEL and AI_BASE_URL (it must end with the API version, e.g. /v1)');
    const e = errors.server(`The AI provider could not answer this request (status ${res.status}). Please try again.`);
    e.provider = true;
    e.providerStatus = res.status;
    throw e;
  }

  let content = '';
  let toolCalls = [];
  let usage = null;
  let finishReason = null;

  if (stream) {
    if (!res.body) throw errors.server('The AI provider returned an unreadable response');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const toolFragments = new Map(); // index -> { id, name, arguments }
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const splitAt = buffer.lastIndexOf('\n\n');
      if (splitAt === -1) continue;
      const chunk = buffer.slice(0, splitAt);
      buffer = buffer.slice(splitAt + 2);
      parseSseChunk(chunk, (event) => {
        const choice = event.choices?.[0];
        // Usage arrives on the final chunk (with or without an empty choices array).
        if (event.usage) usage = event.usage;
        if (!choice) return;
        const delta = choice.delta ?? {};
        if (delta.content) {
          content += delta.content;
          onDelta?.(delta.content);
        }
        for (const tc of delta.tool_calls ?? []) {
          const slot = toolFragments.get(tc.index) ?? { id: '', name: '', arguments: '' };
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.name = tc.function.name;
          if (tc.function?.arguments) slot.arguments += tc.function.arguments;
          // Gemini 3+ attaches a thought signature that must be sent back unchanged
          if (tc.extra_content) slot.extra_content = tc.extra_content;
          toolFragments.set(tc.index, slot);
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
      });
    }
    toolCalls = [...toolFragments.values()]
      .filter((t) => t.name)
      .map((t) => ({ id: t.id || `call_${crypto.randomBytes(8).toString('hex')}`, name: t.name, arguments: t.arguments || '{}', ...(t.extra_content && { extra_content: t.extra_content }) }));
  } else {
    // A 200 with a non-JSON body (relay/proxy error page) used to throw a
    // raw SyntaxError out of the turn; report it as a provider error.
    const data = await res.json().catch(() => {
      throw errors.server('The AI provider returned an unreadable response');
    });
    const choice = data.choices?.[0];
    content = choice?.message?.content ?? '';
    finishReason = choice?.finish_reason ?? null;
    usage = data.usage ?? null;
    toolCalls = (choice?.message?.tool_calls ?? []).map((tc) => ({ id: tc.id, name: tc.function?.name, arguments: tc.function?.arguments ?? '{}', ...(tc.extra_content && { extra_content: tc.extra_content }) }));
  }

  // Only the provider's own counts are money. When it sends none, the call is
  // marked "usage not reported"; a rough estimate is kept apart, used only for
  // the per-hunt cap and the user's balance so a missing field can't be free.
  const reported = readUsage(usage);
  const estimate = { prompt_tokens: estimateTokens(JSON.stringify(messages)), completion_tokens: estimateTokens(content) };
  const result = {
    content,
    toolCalls,
    usage: reported ? { prompt_tokens: reported.promptTokens, completion_tokens: reported.completionTokens, cached_tokens: reported.cachedTokens, reasoning_tokens: reported.reasoningTokens } : estimate,
    usageReported: Boolean(reported),
    model: body.model,
    finishReason,
    route,
  };
  if (useCache && !stream) cacheSet(cacheKey(chosen, messages, tools), result);
  await recordUsage({
    userId: meterCtx?.userId ?? null,
    chatId: meterCtx?.chatId ?? null,
    jobId: meterCtx?.jobId ?? null,
    kind: meterCtx?.kind ?? 'other',
    model: result.model,
    route,
    usageReported: Boolean(reported),
    promptTokens: reported?.promptTokens ?? 0,
    completionTokens: reported?.completionTokens ?? 0,
    cachedTokens: reported?.cachedTokens ?? 0,
    reasoningTokens: reported?.reasoningTokens ?? 0,
    estimatedTokens: reported ? 0 : estimate.prompt_tokens + estimate.completion_tokens,
    free: Boolean(meterCtx?.free),
  });
  return result;
}

/** Embeddings for memory search; falls back to the local hash embedder (memory.js) when none is configured. */
export async function embedTexts(texts) {
  requireLlm();
  if (!config.AI_EMBEDDING_MODEL || !config.aiDirectConfigured) return null;
  const url = `${config.AI_BASE_URL.replace(/\/$/, '')}/embeddings`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.AI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: config.AI_EMBEDDING_MODEL, input: texts }),
  }).catch(() => null);
  if (!res?.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.data?.map((d) => d.embedding) ?? null;
}

/**
 * Turns a parsed tool call back into the OpenAI wire shape for the next request.
 * Keeps provider extras (Gemini thought signatures) so multi-step tool use works.
 */
export function toWireToolCall(tc) {
  return { id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments }, ...(tc.extra_content && { extra_content: tc.extra_content }) };
}

/**
 * `reasoning_effort` for a model, or null to leave it out of the request.
 * The fast model has its own knob; everything else uses AI_REASONING_EFFORT.
 */
export function reasoningEffortFor(model) {
  const fast = config.AI_FAST_MODEL && model === config.AI_FAST_MODEL && model !== config.AI_MODEL;
  const effort = (fast ? config.AI_FAST_REASONING_EFFORT || config.AI_REASONING_EFFORT : config.AI_REASONING_EFFORT).trim();
  return effort || null;
}

/** Sets or removes reasoning_effort on a request body for the model it is about to use. */
function applyReasoningEffort(body) {
  const effort = reasoningEffortFor(body.model);
  if (effort) body.reasoning_effort = effort;
  else delete body.reasoning_effort;
}

/** Other configured models to try when the chosen one is overloaded. */
function fallbackModels(chosen) {
  return [...new Set([config.AI_FALLBACK_MODEL, config.AI_MODEL, config.AI_FAST_MODEL].filter((m) => m && m !== chosen))];
}

/** Waits `ms`, but returns early if the caller aborts. */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

/** One HTTP attempt with its own timeout. Network failures become typed errors. */
async function sendOnce(url, body, signal, auth) {
  if (signal?.aborted) throw errors.server('The AI request was cancelled');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.AI_REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await fetch(url, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw errors.server('The AI request timed out');
    throw errors.server('The AI provider could not be reached');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
