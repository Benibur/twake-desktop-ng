// Tray / window icons drawn in code (no binary assets): Twake-blue rounded square with a white
// cloud, plus a state dot (mockup: sync blue, offline/pause grey, pending orange, conflict/error red).
import zlib from 'node:zlib';
import type { ViewKind } from '../shared/present';

type RGB = [number, number, number];
const BRAND: RGB = [41, 126, 242];
const DOT: Partial<Record<ViewKind, RGB>> = {
  sync: [41, 126, 242], offline: [123, 132, 148], paused: [123, 132, 148], stopped: [123, 132, 148],
  conflict: [214, 69, 65], error: [214, 69, 65], starting: [240, 160, 32],
};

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

/** RGBA pixels of the icon, `size` px, 4x4 supersampling. */
export function drawIcon(size: number, kind: ViewKind = 'ok'): Buffer {
  const out = Buffer.alloc(size * size * 4);
  const dot = DOT[kind];
  const S = 4;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const u = (x + (sx + 0.5) / S) / size, v = (y + (sy + 0.5) / S) / size; // 0..1
      let col: RGB | null = null;
      // Rounded square.
      const rr = 0.22, cx = Math.min(Math.max(u, rr), 1 - rr), cy = Math.min(Math.max(v, rr), 1 - rr);
      if ((u - cx) ** 2 + (v - cy) ** 2 <= rr * rr) col = BRAND;
      // Cloud: three circles over a flat base.
      const inC = (px: number, py: number, pr: number) => (u - px) ** 2 + (v - py) ** 2 <= pr * pr;
      if (col && (inC(0.36, 0.56, 0.14) || inC(0.52, 0.45, 0.18) || inC(0.68, 0.57, 0.13) || (u > 0.36 && u < 0.68 && v > 0.5 && v < 0.7))) col = [255, 255, 255];
      // State dot with a white ring, bottom-right.
      if (dot) {
        const d2 = (u - 0.78) ** 2 + (v - 0.78) ** 2;
        if (d2 <= 0.25 * 0.25) col = d2 <= 0.19 * 0.19 ? dot : [255, 255, 255];
      }
      if (col) { r += col[0]; g += col[1]; b += col[2]; a += 255; }
    }
    const n = S * S, i = (y * size + x) * 4, cov = a / 255;
    out[i] = cov ? r / cov : 0; out[i + 1] = cov ? g / cov : 0; out[i + 2] = cov ? b / cov : 0; out[i + 3] = a / n;
  }
  return out;
}

export function iconPng(size: number, kind: ViewKind = 'ok'): Buffer {
  return encodePng(drawIcon(size, kind), size, size);
}
