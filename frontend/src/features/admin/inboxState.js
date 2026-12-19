// IDs belong to separate collections. Never update another type's row.
export const inboxKey = (item) => `${item.type}:${item.id}`;

export function accessDenied(error) {
  return [401, 403].includes(error?.status) || ['unauthorized', 'forbidden'].includes(error?.code);
}

export function appendPage(state, page) {
  const rows = new Map(state.items.map((item) => [inboxKey(item), item]));
  for (const item of page.items) rows.set(inboxKey(item), item);
  return {
    items: [...rows.values()],
    nextCursor: page.nextCursor ?? null,
    counts: page.counts ?? state.counts,
    loading: false,
    error: null,
  };
}

// PATCH returns a complete item. Keep the loaded pages and their cursor.
export function applyStatus(state, saved) {
  const index = state.items.findIndex((item) => inboxKey(item) === inboxKey(saved));
  if (index === -1) return state;
  const previous = state.items[index].status;
  const items = [...state.items];
  items[index] = saved;
  let counts = state.counts;
  if (counts && previous !== saved.status) {
    counts = {
      ...counts,
      [previous]: Math.max(0, (counts[previous] ?? 0) - 1),
      [saved.status]: (counts[saved.status] ?? 0) + 1,
    };
  }
  return { ...state, items, counts };
}

export function matchesMessage(item, query) {
  const text = query.trim().toLowerCase();
  if (!text) return true;
  return [item.user?.name, item.user?.email, item.title, item.message, item.id]
    .some((value) => value != null && String(value).toLowerCase().includes(text));
}
