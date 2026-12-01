/*
  terminalCanvas.js
  ---------------------------------------------------------------------------
  Paints the holographic terminal that appears while the assistant works.
  The lines are generated, code-shaped "glyph rhythm": they look like a
  shell session scrolling by but make no claims about real targets or
  findings (the real results live in the chat, not in the avatar).
*/

const KEYWORDS = ['const', 'await', 'fn', 'map', 'pipe', 'for', 'if', 'return', 'emit', 'match', 'yield', 'let'];
const NAMES = ['scope', 'host', 'node', 'req', 'res', 'path', 'token', 'chunk', 'queue', 'entry', 'graph', 'trace'];
const OPS = ['=>', '->', '|', '=', '::', '>>', '&&', '?.'];

/** Commands shown in the header for each working state. */
const HEADERS = {
  thinking: 'b0ss://reason',
  searching: 'b0ss://search',
  scanning: 'b0ss://scan',
  recon: 'b0ss://recon',
  writing: 'b0ss://report',
};

/** Small seeded PRNG so lines are stable per index (no flicker on redraw). */
function rand(seed) {
  const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

function pick(list, seed) {
  return list[Math.floor(rand(seed) * list.length) % list.length];
}

/** Build one pseudo-code line as coloured tokens. */
function makeLine(index) {
  const indent = Math.floor(rand(index * 3.1) * 3);
  const parts = [{ text: '  '.repeat(indent), kind: 'plain' }];
  const count = 2 + Math.floor(rand(index * 5.7) * 4);
  for (let i = 0; i < count; i += 1) {
    const seed = index * 17 + i * 3.3;
    const r = rand(seed);
    if (i === 0 && r < 0.55) parts.push({ text: `${pick(KEYWORDS, seed)} `, kind: 'key' });
    else if (r < 0.25) parts.push({ text: `${pick(OPS, seed)} `, kind: 'op' });
    else if (r < 0.35) parts.push({ text: `0x${Math.floor(rand(seed + 1) * 65535).toString(16)} `, kind: 'num' });
    else parts.push({ text: `${pick(NAMES, seed)}${r > 0.8 ? '()' : ''} `, kind: 'name' });
  }
  return parts;
}

/**
 * Create a painter bound to a canvas.
 * @returns {(opts: { time: number, state: string, glow: string, text: string }) => void}
 */
export function createTerminalPainter(canvas) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  const LINE_H = 22;
  const HEADER_H = 34;
  const VISIBLE = Math.floor((H - HEADER_H - 14) / LINE_H);
  const cache = new Map();
  const lineAt = (i) => {
    if (!cache.has(i)) {
      cache.set(i, makeLine(i));
      if (cache.size > 64) cache.delete(cache.keys().next().value);
    }
    return cache.get(i);
  };

  return function paint({ time, state, glow, text }) {
    if (!ctx) return;
    ctx.clearRect(0, 0, W, H);

    // Glass panel.
    ctx.fillStyle = 'rgba(6, 8, 10, 0.78)';
    roundRect(ctx, 2, 2, W - 4, H - 4, 14);
    ctx.fill();
    ctx.strokeStyle = glow;
    ctx.globalAlpha = 0.85;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.globalAlpha = 1;

    // Header: three status dots + command.
    ctx.fillStyle = glow;
    ctx.globalAlpha = 0.14;
    ctx.fillRect(4, 4, W - 8, HEADER_H - 6);
    ctx.globalAlpha = 1;
    [0, 1, 2].forEach((i) => {
      ctx.beginPath();
      ctx.arc(20 + i * 16, HEADER_H / 2 + 1, 4, 0, Math.PI * 2);
      ctx.globalAlpha = i === 0 ? 1 : 0.4;
      ctx.fill();
    });
    ctx.globalAlpha = 1;
    ctx.font = '600 17px ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'middle';
    ctx.fillText(HEADERS[state] || HEADERS.thinking, 76, HEADER_H / 2 + 1);

    // Activity spinner on the right of the header.
    const spin = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
    ctx.fillText(spin[Math.floor(time * 12) % spin.length], W - 30, HEADER_H / 2 + 1);

    // Scrolling body. One new line roughly every 0.35 s, the newest one types out.
    ctx.font = '15px ui-monospace, Menlo, monospace';
    const speed = state === 'writing' ? 4 : 2.8;
    const progress = time * speed;
    const newest = Math.floor(progress);
    const typed = progress - newest; // 0..1 typing progress on the newest line

    for (let row = 0; row < VISIBLE; row += 1) {
      const index = newest - (VISIBLE - 1 - row);
      if (index < 0) continue;
      const y = HEADER_H + 16 + row * LINE_H;
      const parts = lineAt(index);
      const isNewest = row === VISIBLE - 1;
      const full = parts.map((p) => p.text).join('');
      let budget = isNewest ? Math.floor(full.length * Math.min(1, typed * 1.6)) : full.length;
      let x = 16;

      ctx.globalAlpha = 0.35 + 0.65 * (row / (VISIBLE - 1));
      ctx.fillStyle = glow;
      ctx.fillText('›', x, y);
      x += 16;

      for (const part of parts) {
        if (budget <= 0) break;
        const chunk = part.text.slice(0, budget);
        budget -= chunk.length;
        ctx.fillStyle = part.kind === 'name' || part.kind === 'plain' ? text : glow;
        if (part.kind === 'op' || part.kind === 'num') ctx.globalAlpha *= 0.75;
        ctx.fillText(chunk, x, y);
        if (part.kind === 'op' || part.kind === 'num') ctx.globalAlpha /= 0.75;
        x += ctx.measureText(chunk).width;
      }

      // Blinking block cursor at the end of the line being typed.
      if (isNewest && Math.floor(time * 3) % 2 === 0) {
        ctx.fillStyle = glow;
        ctx.globalAlpha = 1;
        ctx.fillRect(x + 2, y - 8, 9, 16);
      }
    }
    ctx.globalAlpha = 1;
  };
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
