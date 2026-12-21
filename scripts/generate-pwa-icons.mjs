#!/usr/bin/env node
/**
 * Generate the PWA icon set without external image dependencies.
 *
 * The icon is drawn procedurally (dark rounded tile + amber terminal prompt)
 * and rasterized with 3x supersampling, then encoded as PNG using Node's zlib.
 * Re-run after changing the artwork:
 *
 *   node scripts/generate-pwa-icons.mjs
 */
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OUT_DIR = join(import.meta.dirname, "..", "static", "icons");
const SS = 3; // supersampling factor per axis

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : clamp01(((px - ax) * dx + (py - ay) * dy) / len2);
  const cx = ax + dx * t;
  const cy = ay + dy * t;
  return Math.hypot(px - cx, py - cy);
}

/** Signed distance to a rounded rectangle centered at (cx, cy). */
function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
  );
}

/**
 * Color of one sample at normalized coords (u, v) in [0, 1].
 * Returns [r, g, b, a] in 0..255.
 */
function sample(u, v, { fullBleed, glyphScale, template = false, artScale = 1 }) {
  // Scale the whole tile inside the canvas. macOS Big Sur+ app icons occupy
  // an 824x824 rounded square inside a 1024x1024 canvas so they line up with
  // the Dock/Finder grid; PWA icons keep artScale=1 (full bleed).
  const au = (u - 0.5) / artScale + 0.5;
  const av = (v - 0.5) / artScale + 0.5;

  // Glyph is laid out in a 0..1 box, then scaled around the center.
  const gu = (au - 0.5) / glyphScale + 0.5;
  const gv = (av - 0.5) / glyphScale + 0.5;

  // Chevron ">" built from two round-capped strokes.
  const stroke = 0.088;
  const chevron = Math.min(
    distToSegment(gu, gv, 0.29, 0.275, 0.535, 0.5),
    distToSegment(gu, gv, 0.535, 0.5, 0.29, 0.725),
  ) - stroke / 2;

  // Underscore cursor "_"
  const cursor = sdRoundRect(gu, gv, 0.67, 0.702, 0.105, 0.041, 0.041);
  const glyphDist = Math.min(chevron, cursor);

  // macOS menu-bar template icon: alpha mask only.
  if (template) {
    return glyphDist <= 0 ? [0, 0, 0, 255] : [0, 0, 0, 0];
  }

  // Tile background
  let bgInside;
  if (fullBleed) {
    bgInside = true;
  } else {
    bgInside = sdRoundRect(au, av, 0.5, 0.5, 0.5, 0.5, 0.225) <= 0;
  }
  if (!bgInside) return [0, 0, 0, 0];

  const t = clamp01(av);
  let r = Math.round(lerp(25, 11, t));
  let g = Math.round(lerp(25, 11, t));
  let b = Math.round(lerp(27, 12, t));
  const a = 255;

  if (glyphDist <= 0) {
    // Amber gradient, slightly brighter at the top.
    const gt = clamp01((gv - 0.25) / 0.5);
    r = Math.round(lerp(255, 232, gt));
    g = Math.round(lerp(211, 160, gt));
    b = Math.round(lerp(138, 62, gt));
  } else {
    // Soft glow just outside the glyph.
    const glow = Math.max(0, 1 - glyphDist / 0.16);
    if (glow > 0) {
      const amount = glow * glow * 0.16;
      r = Math.round(lerp(r, 240, amount));
      g = Math.round(lerp(g, 180, amount));
      b = Math.round(lerp(b, 90, amount));
    }
  }

  return [r, g, b, a];
}

function renderIcon(size, options) {
  const out = Buffer.alloc(size * size * 4);
  const inv = 1 / (size * SS);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const u = (x * SS + sx + 0.5) * inv;
          const v = (y * SS + sy + 0.5) * inv;
          const [cr, cg, cb, ca] = sample(u, v, options);
          const alpha = ca / 255;
          r += cr * alpha;
          g += cg * alpha;
          b += cb * alpha;
          a += ca;
        }
      }
      const n = SS * SS;
      const alphaSum = a / n / 255;
      const idx = (y * size + x) * 4;
      out[idx] = alphaSum > 0 ? Math.round(r / n / alphaSum) : 0;
      out[idx + 1] = alphaSum > 0 ? Math.round(g / n / alphaSum) : 0;
      out[idx + 2] = alphaSum > 0 ? Math.round(b / n / alphaSum) : 0;
      out[idx + 3] = Math.round(a / n);
    }
  }
  return encodePng(size, size, out);
}

mkdirSync(OUT_DIR, { recursive: true });

const targets = [
  { file: "icon-192.png", size: 192, opts: { fullBleed: false, glyphScale: 1 } },
  { file: "icon-512.png", size: 512, opts: { fullBleed: false, glyphScale: 1 } },
  // Maskable icons need an opaque background; keep the glyph inside the safe zone.
  { file: "icon-maskable-512.png", size: 512, opts: { fullBleed: true, glyphScale: 0.82 } },
  { file: "apple-touch-icon.png", size: 180, opts: { fullBleed: true, glyphScale: 0.86 } },
  // 1024px source for the macOS .icns (512x512@2x). Uses the rounded tile
  // from icon-512.png with transparent corners, scaled to Apple's 824/1024
  // icon-body grid so the Dock/Finder icon matches the size of other apps.
  {
    file: "icon-1024.png",
    size: 1024,
    opts: { fullBleed: false, glyphScale: 1, artScale: 824 / 1024 },
  },
  // macOS menu-bar template icon (glyph-only alpha mask).
  { file: "tray-template.png", size: 64, opts: { fullBleed: false, glyphScale: 1.05, template: true } },
];

for (const target of targets) {
  const png = renderIcon(target.size, target.opts);
  writeFileSync(join(OUT_DIR, target.file), png);
  console.log(`wrote static/icons/${target.file} (${target.size}x${target.size}, ${png.length} bytes)`);
}
