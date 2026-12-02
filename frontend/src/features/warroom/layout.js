/*
  Layered left-to-right layout for the War Room attack graph.
  No physics, no library: the same data always draws the same picture.

    column 0  root assets (nothing points at them)
    column n  whatever hangs off column n-1 (hosts, endpoints, tech, findings)

  Chain/lead edges ("chains_with", "leads_to") are drawn but don't decide the
  columns, so a chain never drags a finding away from the asset it sits on.
  Rows inside a column follow their parent's row (barycentre), which keeps
  most edges short and uncrossed.
*/
const COL_W = 236;
const ROW_H = 58;
const PAD_X = 28;
const PAD_Y = 34;
const LABEL_ROOM = 200; // text to the right of the last column
const STRUCTURAL = new Set(['hosts', 'exposes', 'uses', 'affects']);

export function layoutGraph(nodes, edges) {
  const ids = new Set(nodes.map((n) => n.id));
  const parents = new Map();
  const children = new Map();
  for (const e of edges) {
    if (!STRUCTURAL.has(e.relation) || !ids.has(e.from) || !ids.has(e.to)) continue;
    if (!children.has(e.from)) children.set(e.from, []);
    children.get(e.from).push(e.to);
    if (!parents.has(e.to)) parents.set(e.to, []);
    parents.get(e.to).push(e.from);
  }

  // Depth by BFS from the roots; nodes in a cycle with no root start at 0.
  const depth = new Map();
  const typeRank = { asset: 0, tech: 1, endpoint: 1, finding: 2 };
  const roots = nodes.filter((n) => !parents.has(n.id)).sort((a, b) => typeRank[a.type] - typeRank[b.type]);
  const queue = roots.map((n) => n.id);
  for (const id of queue) depth.set(id, 0);
  while (queue.length) {
    const id = queue.shift();
    for (const c of children.get(id) ?? []) {
      if (depth.has(c)) continue;
      depth.set(c, Math.min(depth.get(id) + 1, 12));
      queue.push(c);
    }
  }
  for (const n of nodes) if (!depth.has(n.id)) depth.set(n.id, 0);

  // Loose findings without a parent sit one column right of the assets.
  for (const n of nodes) if (n.type === 'finding' && !parents.has(n.id) && depth.get(n.id) === 0 && nodes.length > 1) depth.set(n.id, 1);

  const columns = [];
  for (const n of nodes) {
    const d = depth.get(n.id);
    (columns[d] ??= []).push(n);
  }

  const row = new Map();
  columns.forEach((col = [], d) => {
    if (d === 0) {
      col.sort((a, b) => typeRank[a.type] - typeRank[b.type] || a.label.localeCompare(b.label));
    } else {
      const bary = (n) => {
        const ps = (parents.get(n.id) ?? []).filter((p) => row.has(p));
        return ps.length ? ps.reduce((s, p) => s + row.get(p), 0) / ps.length : Number.MAX_SAFE_INTEGER;
      };
      col.sort((a, b) => bary(a) - bary(b) || typeRank[a.type] - typeRank[b.type] || a.label.localeCompare(b.label));
    }
    col.forEach((n, i) => row.set(n.id, i));
  });

  const tallest = Math.max(1, ...columns.map((c) => c?.length ?? 0));
  const height = PAD_Y * 2 + (tallest - 1) * ROW_H;
  const placed = [];
  columns.forEach((col = [], d) => {
    const offset = ((tallest - col.length) * ROW_H) / 2; // centre short columns
    col.forEach((n, i) => placed.push({ ...n, x: PAD_X + d * COL_W, y: PAD_Y + offset + i * ROW_H }));
  });
  const width = PAD_X * 2 + Math.max(0, columns.length - 1) * COL_W + LABEL_ROOM;
  return { nodes: placed, width: Math.max(width, 320), height: Math.max(height, 120) };
}
