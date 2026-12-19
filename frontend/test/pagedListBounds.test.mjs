// Paged-list bounds: usePagedList guarded loadMore with render state, so
// two calls before a re-render fetched the same cursor twice and appended
// duplicates; loadMore during a reload captured the reload's request id
// and could append the old cursor's page onto the fresh first page; a
// reload failing after interrupting loadMore left isLoadingMore true
// forever; a sync-throwing loader or malformed page left isLoading stuck
// (and crashed on page.items). The controller now owns these races.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPagedListController } from '../src/hooks/pagedList.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('double loadMore before settle fetches the cursor once, appends once', async () => {
  const calls = [];
  const gate = deferred();
  const list = createPagedListController();
  await list.start(({ cursor }) => {
    calls.push(cursor);
    return cursor === null ? Promise.resolve({ items: ['a'], nextCursor: 'c1' }) : gate.promise;
  });
  const first = list.loadMore();
  const second = list.loadMore();
  list.loadMore();
  assert.deepEqual(calls, [null, 'c1'], 'exactly one page fetch');
  gate.resolve({ items: ['b'], nextCursor: null });
  await Promise.all([first, second]);
  assert.deepEqual(list.getState().items, ['a', 'b']);
  assert.equal(list.getState().isLoadingMore, false);
});

test('loadMore during reload is dropped; stale page never appends to fresh list', async () => {
  const calls = [];
  const reloadGate = deferred();
  let first = true;
  const list = createPagedListController();
  await list.start(({ cursor }) => {
    calls.push(cursor);
    if (first) { first = false; return Promise.resolve({ items: ['old'], nextCursor: 'c1' }); }
    return reloadGate.promise;
  });
  const reloading = list.reload();
  await list.loadMore(); // must not fetch c1 against the reloading list
  assert.deepEqual(calls, [null, null]);
  reloadGate.resolve({ items: ['fresh'], nextCursor: 'c2' });
  await reloading;
  assert.deepEqual(list.getState().items, ['fresh']);
  assert.equal(list.getState().nextCursor, 'c2');
});

test('reload superseding loadMore: late page dropped, flags clear on reload failure', async () => {
  const moreGate = deferred();
  let phase = 0;
  const list = createPagedListController();
  await list.start(({ cursor }) => {
    phase += 1;
    if (phase === 1) return Promise.resolve({ items: ['a'], nextCursor: 'c1' });
    if (cursor === 'c1') return moreGate.promise;
    return Promise.reject(new Error('refresh down'));
  });
  const more = list.loadMore();
  assert.equal(list.getState().isLoadingMore, true);
  await list.reload();
  const state = list.getState();
  assert.equal(state.isLoading, false);
  assert.equal(state.isLoadingMore, false, 'not stuck loading more');
  assert.deepEqual(state.items, ['a'], 'same-loader refresh failure keeps the list');
  assert.equal(state.nextCursor, 'c1');
  assert.match(state.error.message, /refresh down/);
  moreGate.resolve({ items: ['stale'], nextCursor: null });
  await more;
  assert.deepEqual(list.getState().items, ['a'], 'superseded page never lands');
});

test('new loader never shows previous loader items, even while loading or on failure', async () => {
  const gate = deferred();
  const list = createPagedListController();
  await list.start(() => Promise.resolve({ items: ['query-a'], nextCursor: 'c1' }));
  const pending = list.start(() => gate.promise);
  assert.deepEqual(list.getState().items, []);
  assert.equal(list.getState().nextCursor, null);
  gate.reject(new Error('query-b down'));
  await pending;
  assert.deepEqual(list.getState().items, []);
  assert.equal(list.getState().isLoading, false);
});

test('sync-throwing loader and malformed pages land in error, flags clear', async () => {
  const list = createPagedListController();
  await list.start(() => { throw new Error('sync boom'); });
  assert.equal(list.getState().isLoading, false);
  assert.match(list.getState().error.message, /sync boom/);

  for (const bad of [null, 42, {}, { items: 'nope' }, { items: null, nextCursor: 'c' }]) {
    await list.start(() => Promise.resolve(bad));
    assert.equal(list.getState().isLoading, false, JSON.stringify(bad));
    assert.deepEqual(list.getState().items, []);
    assert.ok(list.getState().error instanceof TypeError);
  }
});

test('loadMore failure keeps items and cursor for retry; retry succeeds', async () => {
  let attempts = 0;
  const list = createPagedListController();
  await list.start(({ cursor }) => {
    if (cursor === null) return Promise.resolve({ items: ['a'], nextCursor: 'c1' });
    attempts += 1;
    return attempts === 1
      ? Promise.reject(new Error('page down'))
      : Promise.resolve({ items: ['b'], nextCursor: null });
  });
  await list.loadMore();
  assert.deepEqual(list.getState().items, ['a']);
  assert.equal(list.getState().nextCursor, 'c1');
  assert.equal(list.getState().isLoadingMore, false);
  await list.loadMore();
  assert.deepEqual(list.getState().items, ['a', 'b']);
  assert.equal(list.getState().error, null);
});

test('non-progress and malformed cursors end paging instead of looping', async () => {
  const list = createPagedListController();
  await list.start(({ cursor }) => Promise.resolve(
    cursor === null ? { items: ['a'], nextCursor: 'c1' } : { items: ['b'], nextCursor: 'c1' },
  ));
  await list.loadMore();
  assert.equal(list.getState().nextCursor, null, 'same cursor back = end of list');

  for (const cursor of [{}, [], '', 'x'.repeat(9000), Number.NaN]) {
    await list.start(() => Promise.resolve({ items: ['a'], nextCursor: cursor }));
    assert.equal(list.getState().nextCursor, null, String(cursor).slice(0, 20));
  }
  await list.start(() => Promise.resolve({ items: ['a'], nextCursor: 7 }));
  assert.equal(list.getState().nextCursor, '7', 'numeric cursor still pages');
});

test('setItems ignores non-array results; dispose drops late settles', async () => {
  const gate = deferred();
  const list = createPagedListController();
  const pending = list.start(() => gate.promise);
  list.setItems(['kept']);
  list.setItems(() => 'not-an-array');
  list.setItems(null);
  assert.deepEqual(list.getState().items, ['kept']);
  list.dispose();
  gate.resolve({ items: ['late'], nextCursor: null });
  await pending;
  assert.deepEqual(list.getState().items, ['kept'], 'no state change after dispose');
});

// Live mutations during a fetch: a chat_created/chat_deleted (or upload /
// delete) landing while reload/loadMore is in flight used to be undone
// when the page arrived — the fetch started before the mutation, so its
// page dropped the new row or resurrected the deleted one.
test('create + delete during reload survive the landing page, no duplicate', async () => {
  const gate = deferred();
  let phase = 0;
  const list = createPagedListController();
  await list.start(() => (phase++ === 0
    ? Promise.resolve({ items: [{ id: 'a' }, { id: 'b' }], nextCursor: null })
    : gate.promise));
  const reloading = list.reload();
  list.setItems((items) => [{ id: 'live', title: 'newest' }, ...items]);
  list.setItems((items) => items.filter((item) => item.id !== 'a'));
  assert.deepEqual(list.getState().items.map((i) => i.id), ['live', 'b']);
  // Server answered from before the delete but after the create.
  gate.resolve({ items: [{ id: 'a' }, { id: 'live', title: 'server copy' }, { id: 'b' }], nextCursor: null });
  await reloading;
  assert.deepEqual(list.getState().items.map((i) => i.id), ['live', 'b']);
  assert.equal(list.getState().items[0].title, 'newest', 'live copy wins over server copy');
});

test('delete + create during loadMore: page cannot resurrect or duplicate', async () => {
  const gate = deferred();
  const list = createPagedListController();
  await list.start(({ cursor }) => (cursor === null
    ? Promise.resolve({ items: [{ id: 'a' }], nextCursor: 'c1' })
    : gate.promise));
  const more = list.loadMore();
  list.setItems((items) => items.filter((item) => item.id !== 'gone'));
  list.setItems((items) => [{ id: 'live' }, ...items]);
  gate.resolve({ items: [{ id: 'gone' }, { id: 'live' }, { id: 'c' }], nextCursor: null });
  await more;
  assert.deepEqual(list.getState().items.map((i) => i.id), ['live', 'a', 'c']);
});

test('mutation during superseded loadMore replays onto reload; failure keeps it once', async () => {
  const moreGate = deferred();
  const reloadGate = deferred();
  let phase = 0;
  const list = createPagedListController();
  await list.start(({ cursor }) => {
    phase += 1;
    if (phase === 1) return Promise.resolve({ items: [{ id: 'a' }], nextCursor: 'c1' });
    if (cursor === 'c1') return moreGate.promise;
    return reloadGate.promise;
  });
  const more = list.loadMore();
  list.setItems((items) => [{ id: 'live' }, ...items]);
  const reloading = list.reload();
  reloadGate.resolve({ items: [{ id: 'a' }], nextCursor: null });
  await reloading;
  assert.deepEqual(list.getState().items.map((i) => i.id), ['live', 'a']);
  moreGate.resolve({ items: [{ id: 'stale' }], nextCursor: null });
  await more;
  assert.deepEqual(list.getState().items.map((i) => i.id), ['live', 'a'], 'superseded page still dropped');
});

test('failed reload keeps in-flight mutation and does not replay it later', async () => {
  let phase = 0;
  const list = createPagedListController();
  await list.start(() => {
    phase += 1;
    if (phase === 1) return Promise.resolve({ items: [{ id: 'a' }], nextCursor: null });
    if (phase === 2) return Promise.reject(new Error('down'));
    return Promise.resolve({ items: [{ id: 'a' }], nextCursor: null });
  });
  const reloading = list.reload();
  list.setItems((items) => [{ id: 'live' }, ...items]);
  await reloading;
  assert.deepEqual(list.getState().items.map((i) => i.id), ['live', 'a']);
  await list.reload(); // fresh fetch is authoritative now
  assert.deepEqual(list.getState().items.map((i) => i.id), ['a']);
});

test('loader change drops queued mutations; mutation during new load survives its failure', async () => {
  const oldGate = deferred();
  const list = createPagedListController();
  await list.start(() => Promise.resolve({ items: [{ id: 'a' }], nextCursor: null }));
  const oldReload = (() => { list.start(() => oldGate.promise); return null; })();
  list.setItems((items) => [{ id: 'old-query-live' }, ...items]);
  const newGate = deferred();
  const pending = list.start(() => newGate.promise);
  list.setItems((items) => [{ id: 'new-query-live' }, ...items]);
  newGate.reject(new Error('new query down'));
  await pending;
  assert.deepEqual(list.getState().items.map((i) => i.id), ['new-query-live']);
  oldGate.resolve({ items: [{ id: 'stale' }], nextCursor: null });
  await oldReload;
  assert.deepEqual(list.getState().items.map((i) => i.id), ['new-query-live']);
});

test('throwing or non-array replay mutation loses neither page nor other mutations', async () => {
  const gate = deferred();
  let phase = 0;
  const list = createPagedListController();
  await list.start(() => (phase++ === 0
    ? Promise.resolve({ items: [{ id: 'a' }], nextCursor: null })
    : gate.promise));
  const reloading = list.reload();
  list.setItems((items) => (items.some((i) => i.id === 'fresh') ? (() => { throw new Error('replay boom'); })() : [{ id: 'x' }, ...items]));
  list.setItems((items) => (items.some((i) => i.id === 'fresh') ? 'nope' : items));
  list.setItems((items) => [{ id: 'live' }, ...items]);
  gate.resolve({ items: [{ id: 'fresh' }, { id: 'a' }], nextCursor: null });
  await reloading;
  assert.deepEqual(list.getState().items.map((i) => i.id), ['live', 'fresh', 'a']);
  assert.equal(list.getState().error, null);
});

test('mutation flood during a hung reload stays bounded; newest replay, page lands', async () => {
  const gate = deferred();
  let phase = 0;
  const list = createPagedListController();
  await list.start(() => (phase++ === 0
    ? Promise.resolve({ items: [{ id: 'a' }], nextCursor: null })
    : gate.promise));
  const reloading = list.reload();
  for (let n = 0; n < 500; n += 1) {
    const id = `live-${n}`;
    list.setItems((items) => [{ id }, ...items.filter((i) => i.id !== id)]);
  }
  gate.resolve({ items: [{ id: 'a' }], nextCursor: null });
  await reloading;
  const ids = list.getState().items.map((i) => i.id);
  assert.equal(ids[0], 'live-499', 'newest mutation replayed on top');
  assert.ok(ids.includes('a'), 'fetched page present');
  assert.ok(ids.length <= 201, `replay bounded, got ${ids.length}`);
  assert.equal(new Set(ids).size, ids.length, 'no duplicates');
  assert.equal(list.getState().error, null);
});
