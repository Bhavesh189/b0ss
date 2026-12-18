/**
 * Procedural avatar generation (Bhavesh, 2026-12-18): description se
 * khud banaye, 3-4 options de — image deni na pade.
 *
 * No paid image provider is configured, so B0SS draws its own avatar
 * options locally: pure-JS raster drawing + PNG encoding (zlib only,
 * 1 GB VM safe, no native deps). Description keywords pick the
 * character (robot/demon/dragon/cat/king/hacker/ghost…), colours
 * (laal/red, neela/blue, sunehra/gold…) and accessories (sunglasses,
 * crown, horns, halo, headphones); the 4 variants differ in palette,
 * accessory, expression and backdrop so they are real choices, not
 * the same image handed back. The frontend animates the picked
 * avatar (idle/talking/listening), so options are marked animated.
 */
import zlib from 'node:zlib';

const SIZE = 512;

// ---- PNG encoder (RGB, filter 0) -------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
function encodePng(px) {
  const raw = Buffer.alloc(SIZE * (SIZE * 3 + 1));
  for (let y = 0; y < SIZE; y += 1) {
    raw[y * (SIZE * 3 + 1)] = 0;
    px.copy(raw, y * (SIZE * 3 + 1) + 1, y * SIZE * 3, (y + 1) * SIZE * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0); ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- tiny raster canvas ------------------------------------------------------
function canvas() {
  const px = Buffer.alloc(SIZE * SIZE * 3);
  const set = (x, y, [r, g, b]) => {
    if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
    const i = (y * SIZE + x) * 3;
    px[i] = r; px[i + 1] = g; px[i + 2] = b;
  };
  const blend = (x, y, [r, g, b], a) => {
    if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
    const i = (y * SIZE + x) * 3;
    px[i] = Math.round(px[i] * (1 - a) + r * a);
    px[i + 1] = Math.round(px[i + 1] * (1 - a) + g * a);
    px[i + 2] = Math.round(px[i + 2] * (1 - a) + b * a);
  };
  return {
    px, set, blend,
    gradient(top, bottom) {
      for (let y = 0; y < SIZE; y += 1) {
        const t = y / SIZE;
        const c = top.map((v, i) => Math.round(v + (bottom[i] - v) * t));
        for (let x = 0; x < SIZE; x += 1) set(x, y, c);
      }
    },
    circle(cx, cy, r, color, alpha = 1) {
      for (let y = Math.floor(cy - r); y <= cy + r; y += 1) {
        for (let x = Math.floor(cx - r); x <= cx + r; x += 1) {
          if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) (alpha < 1 ? blend : set)(x, y, color, alpha);
        }
      }
    },
    ellipse(cx, cy, rx, ry, color, alpha = 1) {
      for (let y = Math.floor(cy - ry); y <= cy + ry; y += 1) {
        for (let x = Math.floor(cx - rx); x <= cx + rx; x += 1) {
          if (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) (alpha < 1 ? blend : set)(x, y, color, alpha);
        }
      }
    },
    rect(x0, y0, w, h, color, alpha = 1) {
      for (let y = Math.floor(y0); y < y0 + h; y += 1) {
        for (let x = Math.floor(x0); x < x0 + w; x += 1) (alpha < 1 ? blend : set)(x, y, color, alpha);
      }
    },
    roundRect(x0, y0, w, h, r, color) {
      this.rect(x0 + r, y0, w - 2 * r, h, color);
      this.rect(x0, y0 + r, w, h - 2 * r, color);
      for (const [cx, cy] of [[x0 + r, y0 + r], [x0 + w - r, y0 + r], [x0 + r, y0 + h - r], [x0 + w - r, y0 + h - r]]) {
        this.circle(cx, cy, r, color);
      }
    },
    triangle(x1, y1, x2, y2, x3, y3, color) {
      const minX = Math.floor(Math.min(x1, x2, x3)); const maxX = Math.ceil(Math.max(x1, x2, x3));
      const minY = Math.floor(Math.min(y1, y2, y3)); const maxY = Math.ceil(Math.max(y1, y2, y3));
      const area = (x2 - x1) * (y3 - y1) - (x3 - x1) * (y2 - y1);
      for (let y = minY; y <= maxY; y += 1) {
        for (let x = minX; x <= maxX; x += 1) {
          const w1 = ((x2 - x) * (y3 - y) - (x3 - x) * (y2 - y)) / area;
          const w2 = ((x3 - x) * (y1 - y) - (x1 - x) * (y3 - y)) / area;
          const w3 = 1 - w1 - w2;
          if (w1 >= 0 && w2 >= 0 && w3 >= 0) set(x, y, color);
        }
      }
    },
    ring(cx, cy, r, width, color) {
      for (let y = Math.floor(cy - r - width); y <= cy + r + width; y += 1) {
        for (let x = Math.floor(cx - r - width); x <= cx + r + width; x += 1) {
          const d = Math.hypot(x - cx, y - cy);
          if (d <= r + width / 2 && d >= r - width / 2) set(x, y, color);
        }
      }
    },
  };
}

// ---- description -> character ------------------------------------------------
const COLOURS = [
  [/red|laal|lal|crimson/, [220, 48, 48]], [/blue|neela|nila/, [48, 110, 230]],
  [/green|hara|lime/, [70, 200, 90]], [/gold|golden|sunehra|sunehri|yellow|peela/, [235, 180, 40]],
  [/purple|baingani|violet/, [150, 70, 220]], [/pink|gulabi/, [240, 110, 180]],
  [/orange|narangi|kesari/, [245, 130, 30]], [/black|kala|dark/, [45, 45, 55]],
  [/white|safed/, [235, 238, 245]], [/grey|gray|silver/, [150, 158, 170]],
  [/fire|aag|flame/, [245, 90, 25]], [/ice|barf|cyan/, [60, 210, 230]],
];
const CHARACTERS = [
  [/demon|shaitan|devil|rakshas/, 'demon'], [/dragon/, 'dragon'],
  [/cat|billi|billa/, 'cat'], [/king|raja|royal|queen|rani/, 'king'],
  [/hacker|hood|hoodie/, 'hacker'], [/ghost|bhoot/, 'ghost'],
  [/ninja/, 'ninja'], [/robot|bot|machine/, 'robot'],
];
const ACCESSORIES = [
  [/sunglasses|chashma|shades|cool/, 'sunglasses'], [/crown|taj/, 'crown'],
  [/horn|seeng/, 'horns'], [/halo|angel|farishta/, 'halo'],
  [/headphone|headset/, 'headphones'], [/cap|topi|hat/, 'cap'],
];

export function parseAvatarDescription(description) {
  const text = String(description ?? '').toLowerCase();
  const colour = COLOURS.find(([re]) => re.test(text))?.[1] ?? [120, 200, 60];
  const character = CHARACTERS.find(([re]) => re.test(text))?.[1] ?? 'robot';
  const accessory = ACCESSORIES.find(([re]) => re.test(text))?.[1]
    ?? (character === 'demon' ? 'horns' : character === 'king' ? 'crown' : null);
  return { colour, character, accessory };
}

const shade = (c, f) => c.map((v) => Math.max(0, Math.min(255, Math.round(v * f))));
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

function drawVariant({ colour, character, accessory }, variant) {
  const c = canvas();
  // Four distinct backdrops/palettes around the asked colour.
  const palettes = [
    { bgTop: shade(colour, 0.25), bgBottom: [12, 14, 22], body: shade(colour, 0.55), face: [22, 26, 36], eye: colour },
    { bgTop: mix(colour, [255, 255, 255], 0.55), bgBottom: shade(colour, 0.8), body: [30, 34, 46], face: [16, 20, 30], eye: mix(colour, [255, 255, 255], 0.35) },
    { bgTop: [16, 18, 30], bgBottom: shade(colour, 0.45), body: mix(colour, [200, 205, 215], 0.45), face: [24, 28, 40], eye: [255, 220, 90] },
    { bgTop: shade(colour, 0.7), bgBottom: shade(colour, 0.2), body: [238, 240, 246], face: [26, 30, 42], eye: shade(colour, 0.9) },
  ];
  const p = palettes[variant % 4];
  c.gradient(p.bgTop, p.bgBottom);
  // Backdrop motif per variant: glow / rings / stars / rays.
  if (variant === 0) c.circle(256, 250, 190, p.eye, 0.18);
  if (variant === 1) { c.ring(256, 250, 185, 10, [255, 255, 255]); c.ring(256, 250, 150, 5, p.eye); }
  if (variant === 2) {
    let seed = 42;
    for (let i = 0; i < 90; i += 1) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      const x = seed % SIZE; const y = (seed >> 8) % SIZE;
      c.circle(x, y, 2 + (seed % 3), [255, 255, 255], 0.8);
    }
  }
  if (variant === 3) {
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * Math.PI * 2;
      c.triangle(256, 250, 256 + Math.cos(a) * 380, 250 + Math.sin(a) * 380, 256 + Math.cos(a + 0.16) * 380, 250 + Math.sin(a + 0.16) * 380, p.eye);
    }
    c.circle(256, 250, 175, p.bgBottom, 0.55);
  }

  const acc = variant === 2 && !accessory ? 'sunglasses' : accessory;
  // Body / hood
  if (character === 'ghost') {
    c.ellipse(256, 260, 130, 150, p.body);
    c.rect(126, 300, 260, 110, p.body);
    for (let i = 0; i < 4; i += 1) c.triangle(126 + i * 65, 410, 158 + i * 65, 455, 191 + i * 65, 410, p.bgBottom);
  } else if (character === 'cat' || character === 'dragon') {
    c.triangle(150, 190, 175, 70, 225, 160, p.body); // ears/horns
    c.triangle(362, 190, 337, 70, 287, 160, p.body);
    c.circle(256, 265, 140, p.body);
  } else {
    c.ellipse(256, 270, 150, 165, p.body); // hood/head
    c.ellipse(256, 440, 165, 90, shade(p.body, 0.8)); // shoulders
  }
  // Face
  c.ellipse(256, 275, 102, 108, p.face);
  if (character === 'ninja') c.rect(154, 235, 204, 52, mix(p.face, [255, 255, 255], 0.85));
  // Eyes (expression varies per variant)
  const eyeY = 262;
  if (acc === 'sunglasses') {
    c.roundRect(168, eyeY - 26, 78, 48, 16, [10, 10, 14]);
    c.roundRect(266, eyeY - 26, 78, 48, 16, [10, 10, 14]);
    c.rect(240, eyeY - 12, 32, 9, [10, 10, 14]);
    c.rect(168, eyeY - 18, 30, 8, [255, 255, 255]);
    c.rect(266, eyeY - 18, 30, 8, [255, 255, 255]);
  } else if (variant === 1) { // happy arc eyes
    c.ring(212, eyeY + 6, 20, 9, p.eye); c.ring(300, eyeY + 6, 20, 9, p.eye);
    c.rect(186, eyeY + 4, 52, 26, p.face); c.rect(274, eyeY + 4, 52, 26, p.face);
  } else if (variant === 3) { // wink
    c.circle(212, eyeY, 17, p.eye); c.circle(212, eyeY, 7, [255, 255, 255]);
    c.rect(278, eyeY - 5, 44, 10, p.eye);
  } else {
    c.circle(212, eyeY, 18, p.eye); c.circle(300, eyeY, 18, p.eye);
    c.circle(212, eyeY, 7, [255, 255, 255]); c.circle(300, eyeY, 7, [255, 255, 255]);
  }
  // Mouth / muzzle
  if (character === 'cat') {
    c.triangle(244, 318, 268, 318, 256, 332, [240, 130, 160]);
    c.rect(196, 322, 44, 4, [255, 255, 255]); c.rect(272, 322, 44, 4, [255, 255, 255]);
  } else if (variant === 0) {
    c.ring(256, 318, 34, 8, p.eye); c.rect(216, 282, 80, 38, p.face); // smile arc
  } else if (variant === 2) {
    c.roundRect(222, 322, 68, 14, 7, p.eye); // grin bar
  } else {
    c.ellipse(256, 330, 22, 13, p.eye); // open smile
  }
  // Accessories
  if (acc === 'crown' || character === 'king') {
    c.rect(186, 92, 140, 42, [245, 190, 45]);
    c.triangle(186, 92, 210, 44, 234, 92, [245, 190, 45]);
    c.triangle(232, 92, 256, 36, 280, 92, [245, 190, 45]);
    c.triangle(278, 92, 302, 44, 326, 92, [245, 190, 45]);
    c.circle(256, 112, 11, [220, 48, 48]);
  }
  if (acc === 'horns' || character === 'demon' || character === 'dragon') {
    c.triangle(168, 150, 120, 52, 214, 118, shade(colour, 0.85));
    c.triangle(344, 150, 392, 52, 298, 118, shade(colour, 0.85));
  }
  if (acc === 'halo') c.ellipse(256, 88, 78, 20, [255, 225, 120]);
  if (acc === 'headphones') {
    c.ring(256, 265, 138, 20, shade(colour, 0.9));
    c.rect(104, 250, 42, 92, shade(colour, 0.7));
    c.rect(366, 250, 42, 92, shade(colour, 0.7));
    c.rect(110, 380, 300, 130, p.bgBottom); // keep only the band over the head
    c.ellipse(256, 440, 165, 90, shade(p.body, 0.8));
    c.rect(104, 250, 42, 92, shade(colour, 0.7));
    c.rect(366, 250, 42, 92, shade(colour, 0.7));
  }
  if (acc === 'cap') {
    c.ellipse(256, 150, 118, 58, shade(colour, 0.9));
    c.ellipse(256, 178, 165, 26, shade(colour, 0.65));
  }
  if (character === 'hacker') { // circuit dots on the hood
    for (const [x, y] of [[150, 210], [362, 210], [170, 340], [342, 340], [256, 128]]) {
      c.circle(x, y, 7, p.eye);
    }
  }
  return encodePng(c.px);
}

/** 4 distinct PNG options from a description. Pure + deterministic. */
export function generateProceduralAvatars(description, count = 4) {
  const parsed = parseAvatarDescription(description);
  return Array.from({ length: count }, (_, i) => ({
    buffer: drawVariant(parsed, i),
    format: 'png', mime: 'image/png', width: SIZE, height: SIZE,
    animated: true, processed: 'procedural',
  }));
}
