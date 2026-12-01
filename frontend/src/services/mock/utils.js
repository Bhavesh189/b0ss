// Small helpers shared by the mock adapter. Nothing here is used in real mode.

export const MOCK_LATENCY_MS = 250;

export function delay(ms = MOCK_LATENCY_MS, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true },
    );
  });
}

export function mockId(prefix) {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

// Fixtures use times relative to "now" so local data never looks stale
export function minutesAgo(minutes) {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

export const daysAgo = (days) => minutesAgo(days * 24 * 60);
export const daysFromNow = (days) => minutesAgo(-days * 24 * 60);

// Cursor pagination over an in-memory array, same shape as the real API
export function paginate(items, { cursor, limit = 20 } = {}) {
  const start = cursor ? Number(cursor) : 0;
  const page = items.slice(start, start + limit);
  const next = start + limit;
  return { items: page, nextCursor: next < items.length ? String(next) : null };
}

export const clone = (value) => structuredClone(value);
