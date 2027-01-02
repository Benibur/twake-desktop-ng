// Tray / window / package icons drawn in code (no binary asset in the repo): the official Twake mark
// (src/shared/twakeMark.ts) rasterised from its vector paths, plus a state badge at the bottom right
// (sync blue, offline/pause grey, pending orange, conflict/error red). Small scanline rasteriser: SVG path
// subset M/L/H/V/C/Z (absolute and relative), non-zero fill, linear gradients, 4x4 supersampling.
import zlib from 'node:zlib';
import type { ViewKind } from '../shared/present';
import { BADGE_COLORS, MARK_GRADIENTS, MARK_SHAPES, MARK_SQUARE, MARK_VIEWBOX } from '../shared/twakeMark';
import type { LinearGradient } from '../shared/twakeMark';

type RGB = [number, number, number];
type Pt = [number, number];

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}

export function encodePng(rgba: Buffer, w: number, h: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4); }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------- paths
/** Flattens an SVG path (M L H V C Z, absolute or relative) into closed polygons. */
export function flattenPath(d: string, steps = 16): Pt[][] {
  const tokens = d.match(/[MLHVCZmlhvcz]|-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?/g) ?? [];
  const polys: Pt[][] = [];
  let cur: Pt[] = [], x = 0, y = 0, cmd = '', i = 0;
  const num = () => parseFloat(tokens[i++]);
  while (i < tokens.length) {
    if (/[A-Za-z]/.test(tokens[i])) cmd = tokens[i++];
    const rel = cmd === cmd.toLowerCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    switch (cmd.toUpperCase()) {
      case 'M': if (cur.length) polys.push(cur); x = ox + num(); y = oy + num(); cur = [[x, y]]; cmd = rel ? 'l' : 'L'; break;
      case 'L': x = ox + num(); y = oy + num(); cur.push([x, y]); break;
      case 'H': x = (rel ? x : 0) + num(); cur.push([x, y]); break;
      case 'V': y = (rel ? y : 0) + num(); cur.push([x, y]); break;
      case 'C': {
        const x1 = ox + num(), y1 = oy + num(), x2 = ox + num(), y2 = oy + num(), x3 = ox + num(), y3 = oy + num();
        for (let s = 1; s <= steps; s++) {
          const t = s / steps, u = 1 - t;
          cur.push([u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]);
        }
        x = x3; y = y3; break;
      }
      case 'Z': if (cur.length) { polys.push(cur); x = cur[0][0]; y = cur[0][1]; } cur = []; break;
      default: i++; // unsupported token: skip
    }
  }
  if (cur.length) polys.push(cur);
  return polys;
}

interface Edge { x0: number; y0: number; x1: number; y1: number; dir: number }
function edgesOf(polys: Pt[][], scale: number, ox = 0, oy = 0): Edge[] {
  const out: Edge[] = [];
  for (const p of polys) for (let k = 0; k < p.length; k++) {
    const a = p[k], b = p[(k + 1) % p.length];
    if (a[1] === b[1]) continue;
    const [lo, hi, dir] = a[1] < b[1] ? [a, b, 1] : [b, a, -1];
    out.push({ x0: ox + lo[0] * scale, y0: oy + lo[1] * scale, x1: ox + hi[0] * scale, y1: oy + hi[1] * scale, dir });
  }
  return out;
}

/** Non-zero spans [xStart, xEnd) of a shape on the horizontal line `y`. */
function spans(edges: Edge[], y: number): number[] {
  const xs: [number, number][] = [];
  for (const e of edges) if (y >= e.y0 && y < e.y1) xs.push([e.x0 + ((y - e.y0) / (e.y1 - e.y0)) * (e.x1 - e.x0), e.dir]);
  xs.sort((a, b) => a[0] - b[0]);
  const out: number[] = [];
  let w = 0;
  for (const [x, dir] of xs) {
    const was = w !== 0; w += dir;
    if (!was && w !== 0) out.push(x); else if (was && w === 0) out.push(x);
  }
  return out;
}

const hex = (c: string): RGB => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];

/** Colour and opacity of a linear gradient at (x, y), in the mark's coordinates (pad spread). */
function gradientAt(g: LinearGradient, x: number, y: number): [RGB, number] {
  const dx = g.x2 - g.x1, dy = g.y2 - g.y1;
  const t = Math.min(1, Math.max(0, ((x - g.x1) * dx + (y - g.y1) * dy) / (dx * dx + dy * dy)));
  const s = g.stops;
  if (t <= s[0].offset) return [hex(s[0].color), s[0].opacity ?? 1];
  for (let k = 1; k < s.length; k++) {
    if (t <= s[k].offset) {
      const f = (t - s[k - 1].offset) / (s[k].offset - s[k - 1].offset);
      const a = hex(s[k - 1].color), b = hex(s[k].color);
      return [[a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f], (s[k - 1].opacity ?? 1) + ((s[k].opacity ?? 1) - (s[k - 1].opacity ?? 1)) * f];
    }
  }
  const last = s[s.length - 1];
  return [hex(last.color), last.opacity ?? 1];
}

// ---------------------------------------------------------------- icon
interface Layer { edges: Edge[]; paint: (x: number, y: number) => [RGB, number] }

const markPolys = { square: flattenPath(MARK_SQUARE), shapes: MARK_SHAPES.map(d => flattenPath(d)) };

function circle(cx: number, cy: number, r: number, n = 48): Pt[][] {
  return [Array.from({ length: n }, (_, k) => [cx + r * Math.cos((2 * Math.PI * k) / n), cy + r * Math.sin((2 * Math.PI * k) / n)] as Pt)];
}

/** RGBA pixels of the icon, `size` px. `kind` adds the state badge (none for 'ok'). */
export function drawIcon(size: number, kind: ViewKind = 'ok'): Buffer {
  const S = 4, N = size * S;
  // The mark fills the icon, keeping its aspect ratio (it is almost square).
  const scale = N / Math.max(MARK_VIEWBOX.width, MARK_VIEWBOX.height);
  const toMark = (px: number) => px / scale;
  const white: RGB = [255, 255, 255];
  const layers: Layer[] = [
    { edges: edgesOf(markPolys.square, scale), paint: () => [white, 1] },
    ...MARK_GRADIENTS.map(g => ({ edges: edgesOf(markPolys.square, scale), paint: (x: number, y: number) => gradientAt(g, toMark(x), toMark(y)) })),
    ...markPolys.shapes.map(p => ({ edges: edgesOf(p, scale), paint: () => [white, 1] as [RGB, number] })),
  ];
  const badge = (BADGE_COLORS as Partial<Record<ViewKind, string>>)[kind];
  if (badge) {
    layers.push({ edges: edgesOf(circle(0.78 * N, 0.78 * N, 0.25 * N), 1), paint: () => [white, 1] });
    layers.push({ edges: edgesOf(circle(0.78 * N, 0.78 * N, 0.19 * N), 1), paint: () => [hex(badge), 1] });
  }
  const acc = new Float64Array(size * size * 4); // premultiplied sums per output pixel
  const row = new Float64Array(N * 4);
  for (let sy = 0; sy < N; sy++) {
    row.fill(0);
    const y = sy + 0.5;
    for (const L of layers) {
      const sp = spans(L.edges, y);
      for (let k = 0; k + 1 < sp.length; k += 2) {
        const from = Math.max(0, Math.ceil(sp[k] - 0.5)), to = Math.min(N - 1, Math.ceil(sp[k + 1] - 0.5) - 1);
        for (let sx = from; sx <= to; sx++) {
          const [c, a] = L.paint(sx + 0.5, y);
          if (a <= 0) continue;
          const i = sx * 4, keep = 1 - a;
          row[i] = c[0] * a + row[i] * keep; row[i + 1] = c[1] * a + row[i + 1] * keep; row[i + 2] = c[2] * a + row[i + 2] * keep; row[i + 3] = a + row[i + 3] * keep;
        }
      }
    }
    const py = Math.floor(sy / S);
    for (let sx = 0; sx < N; sx++) {
      const o = (py * size + Math.floor(sx / S)) * 4, i = sx * 4;
      acc[o] += row[i]; acc[o + 1] += row[i + 1]; acc[o + 2] += row[i + 2]; acc[o + 3] += row[i + 3];
    }
  }
  const out = Buffer.alloc(size * size * 4);
  for (let p = 0; p < size * size; p++) {
    const a = acc[p * 4 + 3];
    if (a <= 0) continue;
    out[p * 4] = Math.round(acc[p * 4] / a); out[p * 4 + 1] = Math.round(acc[p * 4 + 1] / a); out[p * 4 + 2] = Math.round(acc[p * 4 + 2] / a);
    out[p * 4 + 3] = Math.round((a / (S * S)) * 255);
  }
  return out;
}

/** PNG of the application icon on macOS: the mark inside the margin of Apple's icon grid (824 px out of 1024). */
export function macIconPng(size: number): Buffer {
  const margin = Math.floor((size * 100) / 1024), inner = size - 2 * margin;
  const mark = drawIcon(inner), out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < inner; y++) mark.copy(out, ((y + margin) * size + margin) * 4, y * inner * 4, (y + 1) * inner * 4);
  return encodePng(out, size, size);
}

const cache = new Map<string, Buffer>();
export function iconPng(size: number, kind: ViewKind = 'ok'): Buffer {
  const key = `${size}:${kind}`;
  let png = cache.get(key);
  if (!png) { png = encodePng(drawIcon(size, kind), size, size); cache.set(key, png); }
  return png;
}

/** Windows .ico made of PNG-compressed entries (supported since Vista), one per size (at most 256 px). */
export function encodeIco(entries: { size: number; png: Buffer }[]): Buffer {
  const header = Buffer.alloc(6 + 16 * entries.length);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(entries.length, 4);
  let offset = header.length;
  entries.forEach(({ size, png }, i) => {
    const e = 6 + 16 * i, s = size >= 256 ? 0 : size;
    header.writeUInt8(s, e); header.writeUInt8(s, e + 1); header.writeUInt8(0, e + 2); header.writeUInt8(0, e + 3);
    header.writeUInt16LE(1, e + 4); header.writeUInt16LE(32, e + 6);
    header.writeUInt32LE(png.length, e + 8); header.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...entries.map(x => x.png)]);
}
