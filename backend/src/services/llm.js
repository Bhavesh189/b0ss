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

export function llmConfigured() {
  return config.aiConfigured && Boolean(config.AI_API_KEY);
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
export async function chatCompletions({ messages, tools = null, model, stream = false, onDelta = null, signal = null, maxTokens = config.AI_MAX_OUTPUT_TOKENS, temperature = 0.2, useCache = false }) {
  requireLlm();
  const chosen = model || pickModel('strong');
  const url = `${config.AI_BASE_URL.replace(/\/$/, '')}/chat/completions`;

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
    ...(tools?.length ? { tools, tool_choice: 'auto' } : {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.AI_REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.AI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') throw errors.server('The AI request timed out');
    throw errors.server('The AI provider could not be reached');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    logger.warn({ status: res.status }, 'AI provider error');
    if (res.status === 401 || res.status === 403) throw errors.server('The AI provider rejected the API key');
    if (res.status === 429) throw errors.rateLimited(30);
    throw errors.server(`The AI provider answered ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
  }

  let content = '';
  let toolCalls = [];
  let usage = null;
  let finishReason = null;

  if (stream) {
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
        if (!choice) {
          if (event.usage) usage = event.usage;
          return;
        }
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
    const data = await res.json();
    const choice = data.choices?.[0];
    content = choice?.message?.content ?? '';
    finishReason = choice?.finish_reason ?? null;
    usage = data.usage ?? null;
    toolCalls = (choice?.message?.tool_calls ?? []).map((tc) => ({ id: tc.id, name: tc.function?.name, arguments: tc.function?.arguments ?? '{}', ...(tc.extra_content && { extra_content: tc.extra_content }) }));
  }

  const result = {
    content,
    toolCalls,
    usage: usage ?? { prompt_tokens: estimateTokens(JSON.stringify(messages)), completion_tokens: estimateTokens(content) },
    model: chosen,
    finishReason,
  };
  if (useCache && !stream) cacheSet(cacheKey(chosen, messages, tools), result);
  return result;
}

/** Embeddings for memory search; falls back to the local hash embedder (memory.js) when none is configured. */
export async function embedTexts(texts) {
  requireLlm();
  if (!config.AI_EMBEDDING_MODEL) return null;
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
