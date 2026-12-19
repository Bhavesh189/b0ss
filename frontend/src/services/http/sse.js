/*
  Reads a Server-Sent Events stream from a fetch Response and calls
  onEvent({ type, ...data }) for every event.

  Expected wire format (see docs/API_CONTRACT.md):
    event: delta
    data: {"text":"Hello"}

  One event is capped (MAX_EVENT_CHARS): a stream that never sends the
  blank-line separator — a wedged proxy, a malformed upstream — must not
  grow the tab's memory without bound on a phone during a long hunt.
  The cap is far above any real event (a full reply / tool step is
  kilobytes), and complete events are drained as they arrive, so a long
  stream of normal events never trips it. On any failure — oversize,
  a throwing onEvent, a dropped body — the reader is cancelled so the
  connection actually closes instead of downloading in the background
  while the caller believes the stream already failed.

  Silence is bounded too (idleTimeoutMs): both backend streams send a
  comment ping every 15 s, so no bytes at all for three ping intervals
  means the connection is wedged (NAT/proxy drop, frozen server) rather
  than merely quiet. Without the clock such a stream never errors —
  live sync never reconnects and a chat reply spins until a manual
  refresh. Any chunk (ping included) restarts the clock, so a long but
  live stream is never cut. idleTimeoutMs: 0 disables it.
*/
export const MAX_EVENT_CHARS = 4_000_000;
export const STREAM_IDLE_TIMEOUT_MS = 45_000;

export async function readEventStream(response, onEvent, { maxEventChars = MAX_EVENT_CHARS, idleTimeoutMs = STREAM_IDLE_TIMEOUT_MS } = {}) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;

  const readChunk = () => {
    if (!(idleTimeoutMs > 0)) return reader.read();
    let timer;
    const idle = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(Object.assign(new Error('Event stream went silent'), { code: 'timeout' }));
      }, idleTimeoutMs);
    });
    // Promise.race keeps handlers on the losing read, so its eventual
    // settle after cancel() is never an unhandled rejection.
    return Promise.race([reader.read(), idle]).finally(() => clearTimeout(timer));
  };

  try {
    for (;;) {
      const { value, done } = await readChunk();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // Events are separated by a blank line
      let boundary;
      while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const rawEvent = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '');
        if (rawEvent.length > maxEventChars) {
          throw Object.assign(new Error('Event stream sent an oversized event'), { code: 'stream_event_too_large' });
        }
        const event = parseEvent(rawEvent);
        if (event) onEvent(event);
      }

      if (buffer.length > maxEventChars) {
        throw Object.assign(new Error('Event stream sent an oversized event'), { code: 'stream_event_too_large' });
      }
    }

    // Flush any multi-byte character split across the final chunks
    buffer += decoder.decode();
    if (buffer.length > maxEventChars) {
      throw Object.assign(new Error('Event stream sent an oversized event'), { code: 'stream_event_too_large' });
    }
    const last = parseEvent(buffer);
    if (last) onEvent(last);
    finished = true;
  } finally {
    if (!finished) {
      // Best effort: tell the server/proxy we are gone. A cancel that
      // itself fails must never mask the original error.
      try {
        await reader.cancel();
      } catch {
        // already closed / errored
      }
    }
    reader.releaseLock?.();
  }
}

function parseEvent(rawEvent) {
  let type = 'message';
  const dataLines = [];

  for (const line of rawEvent.split(/\r?\n/)) {
    if (line.startsWith('event:')) type = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return null;

  const rawData = dataLines.join('\n');
  try {
    const data = JSON.parse(rawData);
    // Only a plain object carries event fields. A JSON string/number/
    // array/null is malformed here — spreading it would sprinkle index
    // keys (or a non-string `type`) into what consumers switch on.
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { type, text: rawData };
    return { ...data, type: typeof data.type === 'string' && data.type ? data.type : type };
  } catch {
    return { type, text: rawData };
  }
}
