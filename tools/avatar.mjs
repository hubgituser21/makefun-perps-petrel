// Draws the agent's profile picture: a storm petrel over a rough sea, flat colours, 512 x 512 PNG.
// Node only: a small path filler with 4 x 4 supersampling and a PNG writer.
//
//   node tools/avatar.mjs avatar.png

import { writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';

const SIZE = 512;
const SS = 4;
const W = SIZE * SS;
const canvas = new Uint8Array(W * W * 3);

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** Flattens an SVG-like path of absolute M, L, C and Z commands into points. */
function flatten(path) {
  const tokens = path.match(/[MLCZ]|-?[\d.]+/g);
  const points = [];
  let i = 0;
  let command = 'M';
  let x = 0;
  let y = 0;
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/[MLCZ]/.test(tokens[i])) command = tokens[i++];
    if (command === 'Z') continue;
    if (command === 'C') {
      const [x1, y1, x2, y2, x3, y3] = [num(), num(), num(), num(), num(), num()];
      for (let k = 1; k <= 32; k++) {
        const t = k / 32;
        const u = 1 - t;
        points.push([
          u ** 3 * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t ** 3 * x3,
          u ** 3 * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t ** 3 * y3,
        ]);
      }
      [x, y] = [x3, y3];
    } else {
      [x, y] = [num(), num()];
      points.push([x, y]);
    }
  }
  return points;
}

function fill(path, hex) {
  const color = rgb(hex);
  const pts = (typeof path === 'string' ? flatten(path) : path).map(([x, y]) => [x * SS, y * SS]);
  for (let row = 0; row < W; row++) {
    const y = row + 0.5;
    const cuts = [];
    for (let i = 0; i < pts.length; i++) {
      const [x0, y0] = pts[i];
      const [x1, y1] = pts[(i + 1) % pts.length];
      if (y0 <= y !== y1 <= y) cuts.push(x0 + ((y - y0) / (y1 - y0)) * (x1 - x0));
    }
    cuts.sort((a, b) => a - b);
    for (let k = 0; k + 1 < cuts.length; k += 2) {
      for (let col = Math.max(0, Math.ceil(cuts[k] - 0.5)); col < Math.min(W, cuts[k + 1] - 0.5); col++) canvas.set(color, (row * W + col) * 3);
    }
  }
}

const circle = (cx, cy, r) => Array.from({ length: 180 }, (_, i) => [cx + r * Math.cos((i * Math.PI) / 90), cy + r * Math.sin((i * Math.PI) / 90)]);

/** A sea layer: crests that lean to the left, one every `step` pixels. */
function sea(base, height, step, shift, color, foam) {
  let d = `M -80 ${base}`;
  let caps = [];
  for (let x = -80 + shift; x < SIZE + step; x += step) {
    const top = base - height;
    d += ` L ${x} ${base} C ${x + step * 0.1} ${base - height * 0.5} ${x + step * 0.12} ${top} ${x + step * 0.36} ${top} C ${x + step * 0.3} ${top + height * 0.45} ${x + step * 0.62} ${base + 2} ${x + step} ${base}`;
    caps.push(`M ${x + step * 0.36} ${top} C ${x + step * 0.17} ${top - 3} ${x + step * 0.11} ${top + height * 0.4} ${x + step * 0.075} ${base - height * 0.36} C ${x + step * 0.15} ${top + height * 0.42} ${x + step * 0.2} ${top + height * 0.2} ${x + step * 0.325} ${top + height * 0.2} Z`);
  }
  fill(`${d} L 620 620 L -80 620 Z`, color);
  if (foam) for (const cap of caps) fill(cap, foam);
}

fill('M 0 0 L 512 0 L 512 512 L 0 512 Z', '#22344c');
fill(circle(322, 188, 172), '#2b4160');
fill(circle(322, 188, 138), '#38537a');
fill(circle(322, 188, 104), '#f0b95a');
// Storm clouds.
fill('M -20 74 C 40 40 92 52 122 70 C 160 50 214 60 232 84 C 210 100 60 104 -20 100 Z', '#17253a');
fill('M 306 70 C 340 34 380 40 402 48 C 430 22 486 26 540 46 L 540 86 C 470 92 380 92 306 70 Z', '#17253a');
// Rain.
for (const [x, y] of [[52, 128], [104, 158], [40, 214], [452, 118], [476, 190], [430, 246], [86, 262]]) fill(`M ${x} ${y} L ${x + 4} ${y} L ${x - 10} ${y + 34} L ${x - 14} ${y + 34} Z`, '#5a7aa3');

sea(396, 44, 150, 20, '#2f6d85', '#8fc3cf');
sea(436, 54, 190, -50, '#215469', '#cfe8ea');

// The petrel, flying left: far wing, body, tail, white rump, near wing with its pale bar, bill, legs.
fill('M 236 262 C 214 204 164 146 74 122 C 88 154 110 176 130 186 C 134 202 152 214 168 218 C 178 236 196 256 212 272 Z', '#2c3542');
fill('M 262 306 L 268 304 L 250 356 L 258 362 L 243 362 Z', '#0c1016');
fill('M 282 308 L 288 306 L 276 352 L 285 357 L 270 358 Z', '#0c1016');
fill('M 158 270 C 160 248 182 238 204 242 C 246 246 300 262 340 276 L 412 270 L 390 290 L 414 312 L 336 302 C 296 318 238 316 204 302 C 178 298 160 288 158 270 Z', '#151b25');
fill('M 318 268 C 334 268 350 272 362 276 C 360 290 356 300 348 305 C 334 306 320 308 308 310 C 312 296 314 282 318 268 Z', '#f6f4ec');
fill('M 224 268 C 250 200 326 126 446 94 C 432 130 412 152 392 162 C 390 180 368 194 350 200 C 340 226 322 262 304 290 C 274 300 236 294 224 268 Z', '#1d2430');
fill('M 262 262 C 288 214 334 176 384 158 C 352 188 326 226 304 274 C 290 280 270 276 262 262 Z', '#55647a');
fill('M 162 262 C 148 260 134 264 124 272 C 122 280 126 286 130 288 C 131 281 136 279 142 279 L 162 280 Z', '#0c1016');
fill(circle(186, 262, 6.5), '#f6f4ec');
fill(circle(185, 262, 3.6), '#0c1016');

sea(484, 58, 230, -120, '#153a4c', '#e6f3f2');

const raw = Buffer.alloc(SIZE * (SIZE * 3 + 1));
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (let j = 0; j < SS; j++) for (let i = 0; i < SS; i++) sum += canvas[((y * SS + j) * W + x * SS + i) * 3 + c];
      raw[y * (SIZE * 3 + 1) + 1 + x * 3 + c] = Math.round(sum / (SS * SS));
    }
  }
}
const chunk = (type, body) => {
  const data = Buffer.concat([Buffer.from(type), body]);
  const out = Buffer.alloc(data.length + 8);
  out.writeUInt32BE(body.length, 0);
  data.copy(out, 4);
  out.writeUInt32BE(crc32(data), data.length + 4);
  return out;
};
const head = Buffer.alloc(13);
head.writeUInt32BE(SIZE, 0);
head.writeUInt32BE(SIZE, 4);
head.set([8, 2, 0, 0, 0], 8);
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
writeFileSync(process.argv[2] ?? 'avatar.png', png);
console.log(`${png.length} bytes`);
