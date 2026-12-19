/**
 * Bounded reads of outbound HTTP response bodies.
 *
 * The VM has 1 GB of RAM: a slow or misbehaving third-party endpoint must
 * never balloon memory inside a fetch timeout by streaming an unbounded
 * body into res.text()/res.json()/res.arrayBuffer(). These helpers check
 * the declared content-length first, then stream with a hard byte cap and
 * cancel the reader the moment the cap is crossed, so peak memory stays
 * near the cap instead of the sender's chosen size.
 *
 * Over-cap (or unreadable) bodies return null — callers treat that exactly
 * like a bad/unreachable reply, never as partial data.
 */

export async function readBoundedBuffer(res, maxBytes, opts = null) {
  if (!res || !Number.isFinite(maxBytes) || maxBytes <= 0) return null;
  // Optional progress hook (llm.js re-arms its stall guard per chunk).
  // A throwing hook must never break the read itself.
  const onChunk = typeof opts?.onChunk === 'function' ? opts.onChunk : null;
  const declared = Number(res.headers?.get?.('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel?.().catch(() => {});
    return null;
  }
  if (res.body?.getReader) {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        try { onChunk?.(value.length); } catch { /* progress hook only */ }
        chunks.push(Buffer.from(value));
      }
    } catch {
      return null;
    }
    return Buffer.concat(chunks);
  }
  // Stub/minimal responses without a stream: still refuse oversized text.
  try {
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > maxBytes ? null : buf;
  } catch {
    return null;
  }
}

export async function readBoundedText(res, maxBytes, opts = null) {
  const buf = await readBoundedBuffer(res, maxBytes, opts);
  return buf === null ? null : buf.toString('utf8');
}

export async function readBoundedJson(res, maxBytes, opts = null) {
  const text = await readBoundedText(res, maxBytes, opts);
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
}
