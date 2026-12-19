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
import { readBoundedJson, readBoundedText } from '../lib/boundedBody.js';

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
const relay = { state: 'unknown', checkedAt: 0, lastError: null, served: 0, failed: 0, generation: 0 };
let relayProbe = null; // single-flight: parallel callers share one health probe

function relayBase() {
  return config.AI_RELAY_URL.replace(/\/$/, '');
}

export async function relayStatus({ fresh = false } = {}) {
  if (!config.aiRelayConfigured) return 'off';
  const ttl = relay.state === 'down' ? RELAY_DOWN_TTL_MS : RELAY_TTL_MS;
  if (!fresh && relay.state !== 'unknown' && Date.now() - relay.checkedAt < ttl) return relay.state;
  // Single-flight: without this, every parallel worker (and every
  // unauthenticated /health hit) probes the laptop relay at once the
  // moment the cache expires — the "at most every 30 s" promise above
  // only held for sequential callers. A fresh caller joins the probe
  // already in flight instead of starting a second one.
  if (relayProbe) return relayProbe;
  const generation = relay.generation;
  const probe = (async () => {
    let state;
    let lastError;
    try {
      const res = await fetch(`${relayBase()}/health`, { headers: { 'x-relay-token': config.AI_RELAY_TOKEN }, signal: AbortSignal.timeout(2000) });
      state = res.ok ? 'up' : 'down';
      lastError = res.ok ? null : `health ${res.status}`;
      await res.body?.cancel?.().catch(() => {});
    } catch (err) {
      state = 'down';
      lastError = err.name === 'TimeoutError' ? 'timeout' : 'unreachable';
    }
    // A real call failing (markRelayDown) or a reset during the probe is
    // newer evidence than this probe: never let the probe overwrite it.
    if (generation !== relay.generation) return relay.state;
    relay.state = state;
    relay.lastError = lastError;
    relay.checkedAt = Date.now();
    return relay.state;
  })();
  relayProbe = probe;
  try {
    return await probe;
  } finally {
    if (relayProbe === probe) relayProbe = null;
  }
}

function markRelayDown(reason) {
  relay.generation += 1;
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
  relayProbe = null;
  Object.assign(relay, { state: 'unknown', checkedAt: 0, lastError: null, served: 0, failed: 0, generation: relay.generation + 1 });
}

export function requireLlm() {
  if (!llmConfigured()) throw errors.aiNotConfigured();
}

/*
  Reply size caps. The VM has 1 GB of RAM and several workers can be in
  flight at once, so a misbehaving provider/relay must never stream an
  unbounded body into res.json()/res.text() or the SSE accumulator.
  8 MiB is far beyond a legitimate reply (max_tokens bounds the text;
  tool arguments and thought signatures are kilobytes), error detail
  only ever feeds a 300-char log line, and embeddings get headroom for
  a large batch of vectors.
*/
export const LLM_MAX_BYTES = 8 * 1024 * 1024;
const LLM_ERROR_MAX_BYTES = 256 * 1024;
const LLM_EMBED_MAX_BYTES = 16 * 1024 * 1024;

/*
  Body-phase stall guard. The request timeout used to stop at the
  response headers: a provider/relay that then went silent (or dripped
  a byte at a time) held the worker/call forever, and a caller abort
  mid-stream never reached the reader. Now sendOnce keeps its
  AbortController alive until the body is fully read: no bytes for
  streamIdleMs() aborts as stalled, and the whole body must finish
  within a total deadline (5x the idle window, at least the request
  timeout, at most 30 min) so a drip cannot outlive it either. The
  idle default follows AI_REQUEST_TIMEOUT_MS — silence longer than we
  would wait for headers is provider trouble, not deep reasoning —
  and junk config values clamp instead of aborting instantly.
*/
function clampMs(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
}
function requestTimeoutMs() {
  return clampMs(config.AI_REQUEST_TIMEOUT_MS, 120_000, 250, 30 * 60_000);
}
function streamIdleMs() {
  const configured = Number(config.AI_STREAM_IDLE_TIMEOUT_MS);
  return configured > 0
    ? clampMs(configured, requestTimeoutMs(), 250, 30 * 60_000)
    : requestTimeoutMs();
}
/** Error detail only feeds a log line: never wait long for it. */
function errorIdleMs() {
  return Math.min(10_000, streamIdleMs());
}

function providerError(message, status = null) {
  const e = errors.server(message);
  e.provider = true;
  if (status !== null) e.providerStatus = status;
  return e;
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

/**
 * Incremental SSE parser. Lines may end LF, CRLF or CR (all legal
 * SSE); a blank line dispatches the event; consecutive data: lines
 * join into one payload. end() flushes a trailing event the provider
 * closed without a final blank line — that tail is often the usage
 * chunk / finish_reason / last tool fragment, and dropping it loses
 * real content and the token counts.
 */
function createSseParser(onEvent) {
  let buffer = '';
  let dataLines = [];

  const dispatch = () => {
    if (!dataLines.length) return;
    const lines = dataLines;
    dataLines = [];
    const payload = lines.join('\n').trim();
    if (!payload || payload === '[DONE]') return;
    let event;
    try {
      event = JSON.parse(payload);
    } catch {
      // A sender that split the JSON mid-string: the spec's \n join
      // lands inside the string and breaks it, joining bare repairs.
      let repaired;
      try {
        repaired = JSON.parse(lines.join('').trim());
      } catch { /* fall through to per-line */ }
      if (repaired !== undefined) {
        onEvent(repaired);
        return;
      }
      // Not one joined payload: some providers send two complete
      // events in one block with no blank line between. Keep both
      // rather than dropping the block; unparseable lines are junk.
      for (const line of lines) {
        const single = line.trim();
        if (!single || single === '[DONE]') continue;
        let parsed;
        try {
          parsed = JSON.parse(single);
        } catch {
          continue;
        }
        onEvent(parsed);
      }
      return;
    }
    // Outside the parse catch: a throwing consumer (onDelta) must
    // propagate, not be swallowed as if the JSON were partial.
    onEvent(event);
  };

  const takeLine = (line) => {
    if (line === '') return dispatch();
    if (line.startsWith('data:')) {
      // SSE strips one leading space after the colon.
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
    // event:/id:/retry:/comment lines carry nothing we consume.
    return undefined;
  };

  return {
    push(text) {
      buffer += text;
      // Scan by offset and slice once: re-slicing the remainder per
      // line is quadratic when one read carries many events.
      let start = 0;
      for (;;) {
        const nl = buffer.indexOf('\n', start);
        const cr = buffer.indexOf('\r', start);
        const at = nl === -1 ? cr : cr === -1 ? nl : Math.min(nl, cr);
        if (at === -1) break;
        // A trailing CR may be half of a CRLF split across chunks:
        // wait for the next byte before deciding it ends the line.
        if (buffer[at] === '\r' && at === buffer.length - 1) break;
        const line = buffer.slice(start, at);
        start = at + (buffer[at] === '\r' && buffer[at + 1] === '\n' ? 2 : 1);
        takeLine(line);
      }
      buffer = buffer.slice(start);
    },
    end() {
      // Whatever is left is the final line (possibly CR-terminated),
      // then the pending event dispatches even without a blank line.
      if (buffer.endsWith('\r')) buffer = buffer.slice(0, -1);
      if (buffer) takeLine(buffer);
      buffer = '';
      dispatch();
    },
  };
}

/**
 * One chat completions call.
 * - `stream: true` + `onDelta(text)` streams tokens; the returned `content` is the full text.
 * - `tools` is an array of OpenAI-style function definitions.
 * Returns `{ content, toolCalls: [{id, name, arguments}], usage, model, finishReason }`.
 */
export async function chatCompletions({ messages, tools = null, model, stream = false, onDelta = null, signal = null, maxTokens = config.AI_MAX_OUTPUT_TOKENS, temperature = 0.2, useCache = false, meter = null, reasoningEffort = null }) {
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
  applyReasoningEffort(body, reasoningEffort);

  /*
    Providers (Gemini especially) sometimes answer 503 "high demand" or 5xx for a few
    seconds. Retry the same model with a short backoff, then fall back to the other
    configured model, so a hunt does not die on a temporary spike.
  */
  const candidates = [chosen, ...fallbackModels(chosen)];
  const TRANSIENT = new Set([500, 502, 503, 504]);
  let res;
  let guard = null; // body-phase stall guard for `res` (see sendOnce)
  let lastError;
  let route = 'direct';

  // 1) Laptop relay, when it's up. One try: if it hiccups, the direct path takes over.
  if ((await relayStatus()) === 'up') {
    try {
      const relayed = await sendOnce(`${relayBase()}/chat/completions`, body, signal, { 'x-relay-token': config.AI_RELAY_TOKEN });
      if (relayed.res.ok) {
        res = relayed.res;
        guard = relayed.guard;
        route = 'relay';
        relay.served += 1;
      } else {
        await relayed.res.body?.cancel?.().catch(() => {});
        relayed.guard.done();
        markRelayDown(`status ${relayed.res.status}`);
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
    applyReasoningEffort(body, reasoningEffort);
    if (isTrainingTierModel(candidate) && config.AI_ALLOW_TRAINING_TIER !== 'true') continue;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await sleep(800 * 2 ** (attempt - 1), signal);
      const attemptRes = await sendOnce(url, body, signal, directAuth);
      res = attemptRes.res;
      guard = attemptRes.guard;
      if (res.ok) {
        if (candidate !== chosen) logger.warn({ from: chosen, to: candidate }, 'AI fell back to another model');
        break outer;
      }
      if (!TRANSIENT.has(res.status)) break outer; // auth, bad request, rate limit: no point retrying
      // A stalled 5xx error body must not delay the retry: short idle cap.
      guard.touch(errorIdleMs());
      lastError = (await readBoundedText(res, LLM_ERROR_MAX_BYTES, { onChunk: () => guard.touch(errorIdleMs()) })) ?? '';
      guard.done();
      logger.warn({ status: res.status, model: candidate, attempt }, 'AI provider busy, retrying');
    }
  }

  let content = '';
  let toolCalls = [];
  let usage = null;
  let finishReason = null;
  let activeReader = null;

  // The guard stays armed until the body is fully read (or refused):
  // every exit below — error status, stall, caller abort, oversize,
  // a throwing onDelta — disarms it and closes the stream, so no
  // socket or timer outlives the call.
  try {
    if (!res.ok) {
      // Error detail only feeds a log line: a stalled error body must
      // not hold the status hostage — short idle cap, status kept.
      if (!res.bodyUsed) guard?.touch(errorIdleMs());
      const detail = res.bodyUsed ? lastError : ((await readBoundedText(res, LLM_ERROR_MAX_BYTES, { onChunk: () => guard?.touch(errorIdleMs()) })) ?? '');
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

    if (stream) {
      const reader = res.body.getReader();
      activeReader = reader;
      const decoder = new TextDecoder();
      let streamBytes = 0;
      const toolFragments = new Map(); // index -> { id, name, arguments }
      const parser = createSseParser((event) => {
        if (!event || typeof event !== 'object') return; // junk event, not a crash
        const choice = event.choices?.[0];
        // Usage arrives on the final chunk (with or without an empty choices array).
        if (event.usage) usage = event.usage;
        if (!choice) return;
        const delta = choice.delta ?? {};
        if (typeof delta.content === 'string' && delta.content) {
          content += delta.content;
          onDelta?.(delta.content);
        }
        for (const tc of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
          if (!tc || typeof tc !== 'object') continue;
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
      for (;;) {
        let readResult;
        try {
          readResult = await reader.read();
        } catch {
          // Stall guard, caller abort, or a dropped connection: the
          // caller gets a clean typed error, never a raw TypeError.
          // A relay that stalls/breaks mid-reply is marked down so the
          // next call goes direct instead of stalling again.
          if (signal?.aborted) throw errors.server('The AI request was cancelled');
          if (guard?.timedOut) {
            if (route === 'relay') markRelayDown('reply stalled');
            throw providerError('The AI provider stopped responding (timed out). Please try again.');
          }
          if (route === 'relay') markRelayDown('connection broke mid-reply');
          throw providerError('The AI provider connection broke mid-reply. Please try again.');
        }
        const { done, value } = readResult;
        if (done) {
          // Flush the decoder (a multi-byte character split at the
          // very end) and the parser (a final event closed without
          // a trailing blank line) instead of dropping both.
          parser.push(decoder.decode());
          parser.end();
          break;
        }
        guard?.touch(); // progress: re-arm the idle window
        streamBytes += value.length;
        if (streamBytes > LLM_MAX_BYTES) {
          await reader.cancel().catch(() => {});
          throw providerError('The AI provider sent an oversized reply. Please try again.');
        }
        parser.push(decoder.decode(value, { stream: true }));
      }
      toolCalls = [...toolFragments.values()]
        .filter((t) => t.name)
        .map((t) => ({ id: t.id || `call_${crypto.randomBytes(8).toString('hex')}`, name: t.name, arguments: t.arguments || '{}', ...(t.extra_content && { extra_content: t.extra_content }) }));
    } else {
      const data = await readBoundedJson(res, LLM_MAX_BYTES, { onChunk: () => guard?.touch() });
      if (!data || typeof data !== 'object') {
        if (signal?.aborted) throw errors.server('The AI request was cancelled');
        if (guard?.timedOut) {
          if (route === 'relay') markRelayDown('reply stalled');
          throw providerError('The AI provider stopped responding (timed out). Please try again.');
        }
        throw providerError('The AI provider sent an unreadable reply. Please try again.');
      }
      const choice = data.choices?.[0];
      content = choice?.message?.content ?? '';
      finishReason = choice?.finish_reason ?? null;
      usage = data.usage ?? null;
      toolCalls = (choice?.message?.tool_calls ?? []).map((tc) => ({ id: tc.id, name: tc.function?.name, arguments: tc.function?.arguments ?? '{}', ...(tc.extra_content && { extra_content: tc.extra_content }) }));
    }

  } finally {
    guard?.done();
    await activeReader?.cancel?.().catch(() => {});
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
    role: meterCtx?.role ?? null,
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
    signal: AbortSignal.timeout(30_000),
  }).catch(() => null);
  if (!res?.ok) {
    await res?.body?.cancel?.().catch(() => {});
    return null;
  }
  const data = await readBoundedJson(res, LLM_EMBED_MAX_BYTES);
  if (!Array.isArray(data?.data)) return null;
  return data.data.map((d) => d?.embedding);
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
function applyReasoningEffort(body, override = null) {
  // An explicit per-call effort wins: a voice turn must think minimally
  // even when the fast and strong models are the same model id (the
  // model-based rule below cannot tell those two calls apart, and a
  // 'low' voice turn spent its whole token budget reasoning and spoke
  // nothing — live, 2026-12-18).
  const effort = override || reasoningEffortFor(body.model);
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

/**
 * One HTTP attempt. The header wait gets AI_REQUEST_TIMEOUT_MS; the
 * returned guard then owns the body phase (idle + total deadlines,
 * caller abort) until the caller calls guard.done() after reading or
 * refusing the body. Network failures become typed errors.
 */
async function sendOnce(url, body, signal, auth) {
  if (signal?.aborted) throw errors.server('The AI request was cancelled');
  const controller = new AbortController();
  const idleMs = streamIdleMs();
  const totalMs = Math.min(Math.max(5 * idleMs, requestTimeoutMs()), 30 * 60_000);
  let timer = null;
  let timedOut = false;
  let finished = false;
  let bodyDeadline = Infinity;
  const arm = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => { timedOut = true; controller.abort(); }, ms);
    timer.unref?.(); // the socket keeps the process alive, not the guard
  };
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const guard = {
    get timedOut() { return timedOut; },
    /** Progress (or a shorter cap for error bodies): re-arm the idle window. */
    touch(capMs = idleMs) {
      if (finished) return;
      const remaining = bodyDeadline - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        controller.abort();
        return;
      }
      arm(Math.min(capMs, remaining));
    },
    done() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
  arm(requestTimeoutMs());
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    bodyDeadline = Date.now() + totalMs;
    guard.touch();
    return { res, guard };
  } catch (err) {
    guard.done();
    if (signal?.aborted) throw errors.server('The AI request was cancelled');
    if (timedOut || err.name === 'AbortError') throw errors.server('The AI request timed out');
    throw errors.server('The AI provider could not be reached');
  }
}
