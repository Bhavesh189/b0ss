/*
  Thin WebSocket wrapper for the voice call.
  JSON messages go through send(); raw audio goes through sendBinary().

    const socket = openSocket(url, { onMessage, onClose });
    socket.send({ type: 'mute', muted: true });
    socket.close();

  Anything sent while CONNECTING is queued and flushed on open — auth is
  sent that way, so the queue must never lose it. But the queue is bounded:
  the recorder produces an audio chunk every 250 ms, so a socket stuck
  connecting (dead server, captive portal) used to buffer audio without
  limit, then replay minutes-old speech into the call the moment it finally
  opened — B0SS answering words from long ago. Audio overflow drops the
  incoming chunk (the queued prefix stays contiguous, header first, so what
  does go out still decodes), and audio older than the TTL at flush time is
  dropped as one stale utterance rather than replayed. JSON control frames
  have their own cap and are never evicted by audio; the first queued frame
  (auth) is never dropped.
*/
const MAX_QUEUED_BINARY = 80; // 80 x 250 ms chunks = 20 s of speech
const MAX_QUEUED_BINARY_BYTES = 4 * 1024 * 1024;
const MAX_QUEUED_JSON = 128;
const QUEUED_BINARY_TTL_MS = 20_000;
// Open but stalled (network wedged mid-call): the browser would buffer
// recorder chunks without bound, growing memory and delaying control
// frames behind stale audio. Past this, new audio is dropped; JSON
// (barge_in, end, mute) always goes through.
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

function payloadBytes(payload) {
  if (typeof payload === 'string') return payload.length;
  if (typeof Blob !== 'undefined' && payload instanceof Blob) return payload.size;
  if (payload instanceof ArrayBuffer) return payload.byteLength;
  if (ArrayBuffer.isView(payload)) return payload.byteLength;
  return 0;
}

export function openSocket(url, { onOpen, onMessage, onClose, onError } = {}) {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  let queue = []; // { payload, binary, bytes, at }
  let queuedBinary = 0;
  let queuedBinaryBytes = 0;
  let queuedJson = 0;
  let closedByUs = false;

  const clearQueue = () => {
    queue = [];
    queuedBinary = 0;
    queuedBinaryBytes = 0;
    queuedJson = 0;
  };

  socket.addEventListener('open', () => {
    // Anything sent before the connection opened goes out now — except
    // stale audio: if any queued chunk waited past the TTL the whole
    // queued utterance is old speech, and sending its tail without the
    // header chunk would not decode anyway. Drop it all; JSON (auth
    // first) still goes out in order.
    const now = Date.now();
    const staleAudio = queue.some(
      (entry) => entry.binary && now - entry.at > QUEUED_BINARY_TTL_MS,
    );
    const pending = queue;
    clearQueue();
    if (!closedByUs) {
      for (const entry of pending) {
        if (entry.binary && staleAudio) continue;
        try {
          socket.send(entry.payload);
        } catch {
          // One bad frame must not lose the rest of the queue or onOpen.
        }
      }
    }
    onOpen?.();
  });

  socket.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') {
      onMessage?.({ type: 'binary', data: event.data });
      return;
    }
    try {
      const parsed = JSON.parse(event.data);
      // Only a plain object is a call frame. "null", "42" or "[...]" used
      // to reach the caller as-is and crash on message.type; treat any
      // non-object JSON like the plain text it effectively is.
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        onMessage?.(parsed);
      } else {
        onMessage?.({ type: 'text', text: event.data });
      }
    } catch {
      onMessage?.({ type: 'text', text: event.data });
    }
  });

  socket.addEventListener('close', (event) => {
    clearQueue();
    onClose?.(event);
  });
  socket.addEventListener('error', (event) => {
    clearQueue();
    onError?.(event);
  });

  const enqueue = (payload, binary) => {
    const bytes = payloadBytes(payload);
    if (binary) {
      if (queuedBinary >= MAX_QUEUED_BINARY) return;
      if (queuedBinaryBytes + bytes > MAX_QUEUED_BINARY_BYTES) return;
      queuedBinary += 1;
      queuedBinaryBytes += bytes;
    } else {
      if (queuedJson >= MAX_QUEUED_JSON) {
        // Drop the oldest JSON frame — but never the first queued frame
        // overall, which is auth; losing it would kill the call silently.
        const dropAt = queue.findIndex((entry, index) => !entry.binary && index > 0);
        if (dropAt === -1) return;
        queue.splice(dropAt, 1);
        queuedJson -= 1;
      }
      queuedJson += 1;
    }
    queue.push({ payload, binary, bytes, at: Date.now() });
  };

  const transmit = (payload, binary) => {
    if (closedByUs) return;
    if (socket.readyState === WebSocket.OPEN) {
      if (binary && socket.bufferedAmount > MAX_BUFFERED_BYTES) return;
      socket.send(payload);
    } else if (socket.readyState === WebSocket.CONNECTING) {
      enqueue(payload, binary);
    }
    // CLOSING/CLOSED: dropped, as before — the call is ending either way.
  };

  return {
    send: (message) => transmit(JSON.stringify(message), false),
    sendBinary: (data) => transmit(data, true),
    close: () => {
      closedByUs = true;
      clearQueue();
      socket.close(1000, 'client closed');
    },
    get isOpen() {
      return socket.readyState === WebSocket.OPEN;
    },
  };
}
