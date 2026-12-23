/* export.js — PNG / SVG / .board serialisation, and the .board parser.
   Serialise and parse live side by side so the on-disk schema has one
   definition. `v` is bumped whenever that schema changes incompatibly. */

import { FONT, computeBBox, textMetrics } from './board.js';
import { strokeToSVG } from './stroke.js';
import { getAsset, putAsset, uid } from './store.js';

export const BOARD_FORMAT = 'inkspace.board';
export const BOARD_VERSION = 1;
const PAD = 32;          // world-units of margin around exported content
const MAX_PNG = 8000;    // guard against absurd bitmap sizes

/* ───────────────────────── helpers ───────────────────────── */

const n = (v) => Math.round(v * 100) / 100;

const esc = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

export function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(blob);
  });
}

export async function dataURLToBlob(url) {
  const res = await fetch(url);
  return res.blob();
}

export function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export const safeName = (s) =>
  (String(s).trim() || 'board').replace(/[\\/:*?"<>|]+/g, '-').slice(0, 80);

function bounds(items) {
  if (!items.length) return { x0: 0, y0: 0, x1: 800, y1: 600 };
  let b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const it of items) {
    const bb = it.bbox || computeBBox(it);
    b.x0 = Math.min(b.x0, bb.x0); b.y0 = Math.min(b.y0, bb.y0);
    b.x1 = Math.max(b.x1, bb.x1); b.y1 = Math.max(b.y1, bb.y1);
  }
  return { x0: b.x0 - PAD, y0: b.y0 - PAD, x1: b.x1 + PAD, y1: b.y1 + PAD };
}

/** Collect every image asset a set of items references, as data URLs. */
async function collectAssets(items) {
  const assets = {};
  for (const it of items) {
    if (!it.assetId || assets[it.assetId]) continue;
    const blob = await getAsset(it.assetId);
    if (blob) assets[it.assetId] = await blobToDataURL(blob);
  }
  return assets;
}

/* ───────────────────────── .board ───────────────────────── */

export async function toBoardFile(board, name) {
  const items = board.items.map(({ bbox, ...rest }) => rest);
  const doc = {
    format: BOARD_FORMAT,
    v: BOARD_VERSION,
    name,
    exported: new Date().toISOString(),
    bg: board.bg,
    view: board.view,
    items,
    assets: await collectAssets(board.items),
  };
  return new Blob([JSON.stringify(doc)], { type: 'application/json' });
}

/** Parse a .board document. Throws a human-readable Error if it is not one.
 *  Image assets are written into IndexedDB under fresh ids so two imports of
 *  the same file never collide. */
export async function parseBoardFile(text) {
  let doc;
  try { doc = JSON.parse(text); }
  catch { throw new Error('That file is not valid JSON.'); }

  if (!doc || doc.format !== BOARD_FORMAT)
    throw new Error('That is not an Inkspace .board file.');
  if (Number(doc.v) > BOARD_VERSION)
    throw new Error(`This file was made by a newer version (v${doc.v}). Update the app first.`);
  if (!Array.isArray(doc.items))
    throw new Error('That .board file has no items array.');

  const remap = new Map();
  for (const [oldId, url] of Object.entries(doc.assets || {})) {
    try {
      const fresh = uid();
      await putAsset(fresh, await dataURLToBlob(url));
      remap.set(oldId, fresh);
    } catch (err) {
      console.warn('could not restore asset', oldId, err);
    }
  }

  const items = doc.items
    .filter((it) => it && typeof it.type === 'string')
    .map((it) => {
      const copy = { ...it, id: it.id || uid() };
      if (copy.assetId && remap.has(copy.assetId)) copy.assetId = remap.get(copy.assetId);
      return copy;
    });

  return {
    name: typeof doc.name === 'string' && doc.name.trim() ? doc.name : 'Imported board',
    bg: doc.bg || 'grid',
    view: doc.view,
    items,
  };
}

/* ───────────────────────── PNG ───────────────────────── */

export async function toPNG(board, { scale = 2, transparent = false } = {}) {
  const b = bounds(board.items);
  let w = Math.max(Math.round((b.x1 - b.x0) * scale), 1);
  let h = Math.max(Math.round((b.y1 - b.y0) * scale), 1);
  if (w > MAX_PNG || h > MAX_PNG) {
    const k = MAX_PNG / Math.max(w, h);
    w = Math.round(w * k); h = Math.round(h * k);
    scale *= k;
  }

  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');

  if (!transparent) {
    const css = getComputedStyle(document.documentElement);
    ctx.fillStyle = css.getPropertyValue('--board').trim() || '#ffffff';
    ctx.fillRect(0, 0, w, h);

    // Reuse the live background painter by lending it an export-sized viewport,
    // so the exported grid lines up exactly with what is on screen.
    if (board.bg !== 'blank') {
      const keep = { view: board.view, w: board.w, h: board.h, dpr: board.dpr };
      board.view = { x: -b.x0 * scale, y: -b.y0 * scale, scale };
      board.w = w; board.h = h; board.dpr = 1;
      try { board.drawBackground(ctx); } finally { Object.assign(board, keep); }
    }
  }

  ctx.setTransform(scale, 0, 0, scale, -b.x0 * scale, -b.y0 * scale);
  for (const it of board.items) board.drawItem(ctx, it);

  return new Promise((resolve) => cv.toBlob(resolve, 'image/png'));
}

/* ───────────────────────── SVG ───────────────────────── */

function bgDefs(bg) {
  if (bg === 'blank') return { defs: '', rect: '' };
  const stroke = '#d9dee7';
  const body = bg === 'dots'
    ? `<circle cx="12" cy="12" r="1" fill="${stroke}"/>`
    : bg === 'ruled'
      ? `<path d="M0 24H24" stroke="${stroke}" stroke-width="1"/>`
      : `<path d="M24 0V24H0" stroke="${stroke}" stroke-width="1" fill="none"/>`;
  return {
    defs: `<pattern id="bg" width="24" height="24" patternUnits="userSpaceOnUse">${body}</pattern>`,
    rect: '<rect x="0" y="0" width="100%" height="100%" fill="url(#bg)"/>',
  };
}

export async function toSVG(board, { transparent = false } = {}) {
  const b = bounds(board.items);
  const w = n(b.x1 - b.x0), h = n(b.y1 - b.y0);
  const assets = await collectAssets(board.items);
  const css = getComputedStyle(document.documentElement);
  const paper = css.getPropertyValue('--board').trim() || '#ffffff';
  const { defs, rect } = transparent ? { defs: '', rect: '' } : bgDefs(board.bg);

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" `,
    `width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`,
    defs ? `<defs>${defs}</defs>` : '',
    transparent ? '' : `<rect x="0" y="0" width="100%" height="100%" fill="${paper}"/>${rect}`,
    `<g transform="translate(${n(-b.x0)} ${n(-b.y0)})">`,
  ];

  for (const it of board.items) parts.push(itemToSVG(it, assets));
  parts.push('</g></svg>');

  return new Blob([parts.join('')], { type: 'image/svg+xml' });
}

function itemToSVG(it, assets) {
  const hl = it.mode === 'highlighter';
  const op = hl ? 0.38 : 1;
  const blend = hl ? ' style="mix-blend-mode:multiply"' : '';
  const common = `stroke="${it.color}" stroke-width="${n(it.size || 1)}" fill="none" ` +
                 `stroke-linecap="round" stroke-linejoin="round" opacity="${op}"`;
  const fillAttr = it.fill ? `fill="${it.color}" fill-opacity="${n(0.22 * op)}"` : 'fill="none"';

  switch (it.type) {
    case 'stroke':
      return `<g${blend}>${strokeToSVG(it.pts, it.size, it.sens, it.smooth !== false, { color: it.color, opacity: op })}</g>`;

    case 'line':
      return `<line x1="${n(it.x0)}" y1="${n(it.y0)}" x2="${n(it.x1)}" y2="${n(it.y1)}" ${common}${blend}/>`;

    case 'arrow': {
      const a = Math.atan2(it.y1 - it.y0, it.x1 - it.x0);
      const len = Math.min(it.size * 4 + 6, Math.hypot(it.x1 - it.x0, it.y1 - it.y0));
      const p1 = `${n(it.x1 - len * Math.cos(a - 0.42))} ${n(it.y1 - len * Math.sin(a - 0.42))}`;
      const p2 = `${n(it.x1 - len * Math.cos(a + 0.42))} ${n(it.y1 - len * Math.sin(a + 0.42))}`;
      return `<g${blend}><line x1="${n(it.x0)}" y1="${n(it.y0)}" x2="${n(it.x1)}" y2="${n(it.y1)}" ${common}/>` +
             `<path d="M${p1}L${n(it.x1)} ${n(it.y1)}L${p2}" ${common}/></g>`;
    }

    case 'rect': {
      const x = Math.min(it.x0, it.x1), y = Math.min(it.y0, it.y1);
      const rw = Math.abs(it.x1 - it.x0), rh = Math.abs(it.y1 - it.y0);
      const r = Math.min(it.radius ?? 2, rw / 2, rh / 2);
      return `<rect x="${n(x)}" y="${n(y)}" width="${n(rw)}" height="${n(rh)}" rx="${n(r)}" ` +
             `stroke="${it.color}" stroke-width="${n(it.size)}" ${fillAttr} opacity="${op}"${blend}/>`;
    }

    case 'ellipse': {
      const cx = (it.x0 + it.x1) / 2, cy = (it.y0 + it.y1) / 2;
      const rx = Math.abs(it.x1 - it.x0) / 2, ry = Math.abs(it.y1 - it.y0) / 2;
      return `<ellipse cx="${n(cx)}" cy="${n(cy)}" rx="${n(rx)}" ry="${n(ry)}" ` +
             `stroke="${it.color}" stroke-width="${n(it.size)}" ${fillAttr} opacity="${op}"${blend}/>`;
    }

    case 'text': {
      const { lines } = textMetrics(it);
      const spans = lines.map((l, i) =>
        `<tspan x="${n(it.x)}" dy="${i === 0 ? n(it.size) : n(it.size * 1.3)}">${esc(l) || ' '}</tspan>`,
      ).join('');
      return `<text x="${n(it.x)}" y="${n(it.y)}" fill="${it.color}" ` +
             `font-family="${esc(FONT)}" font-size="${n(it.size)}" opacity="${op}">${spans}</text>`;
    }

    case 'image': {
      const href = assets[it.assetId];
      if (!href) return '';
      return `<image x="${n(it.x)}" y="${n(it.y)}" width="${n(it.w)}" height="${n(it.h)}" href="${href}"/>`;
    }

    default:
      return '';
  }
}
