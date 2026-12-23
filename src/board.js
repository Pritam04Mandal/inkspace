/* board.js — scene model, renderer, viewport and pointer plumbing.
   Rendering is split across two stacked canvases:
     #c-static  committed items, redrawn only when the scene or view changes
     #c-live    the in-progress stroke and selection overlay
   so a pen sampling at 300 Hz never forces a full-scene repaint. */

import { clamp, renderStroke, strokeBBox, segDist, widthAt } from './stroke.js';

export const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, "Helvetica Neue", Arial, sans-serif';
const MAX_HISTORY = 200;
const MIN_SCALE = 0.05, MAX_SCALE = 32;

/* measuring context, used for text metrics outside of any render pass */
const measure = document.createElement('canvas').getContext('2d');

/* ───────────────────────── geometry ───────────────────────── */

export function computeBBox(it) {
  switch (it.type) {
    case 'stroke':
      return strokeBBox(it.pts, it.size);
    case 'rect': case 'ellipse': case 'line': case 'arrow': {
      const pad = it.size / 2 + (it.type === 'arrow' ? it.size * 2 : 0) + 1;
      return {
        x0: Math.min(it.x0, it.x1) - pad, y0: Math.min(it.y0, it.y1) - pad,
        x1: Math.max(it.x0, it.x1) + pad, y1: Math.max(it.y0, it.y1) + pad,
      };
    }
    case 'text': {
      const m = textMetrics(it);
      return { x0: it.x - 2, y0: it.y - 2, x1: it.x + m.w + 2, y1: it.y + m.h + 2 };
    }
    case 'image':
      return { x0: it.x, y0: it.y, x1: it.x + it.w, y1: it.y + it.h };
    default:
      return { x0: 0, y0: 0, x1: 0, y1: 0 };
  }
}

export function textMetrics(it) {
  measure.font = `${it.size}px ${FONT}`;
  const lines = String(it.text ?? '').split('\n');
  let w = 0;
  for (const l of lines) w = Math.max(w, measure.measureText(l).width);
  return { w, h: lines.length * it.size * 1.3, lines };
}

const hitsBox = (b, x, y, m = 0) =>
  x >= b.x0 - m && x <= b.x1 + m && y >= b.y0 - m && y <= b.y1 + m;

const boxesOverlap = (a, b) =>
  a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0;

/** True when a circle of radius r at (x,y) touches the item's ink. */
export function hitItem(it, x, y, r) {
  if (!hitsBox(it.bbox, x, y, r)) return false;

  switch (it.type) {
    case 'stroke': {
      const pts = it.pts;
      if (pts.length === 1) return Math.hypot(pts[0].x - x, pts[0].y - y) <= r + it.size / 2;
      for (let i = 1; i < pts.length; i++) {
        const w = (widthAt(it.size, pts[i - 1].p, it.sens) + widthAt(it.size, pts[i].p, it.sens)) / 2;
        if (segDist(x, y, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y) <= r + w / 2) return true;
      }
      return false;
    }
    case 'line': case 'arrow':
      return segDist(x, y, it.x0, it.y0, it.x1, it.y1) <= r + it.size / 2;
    case 'rect': {
      const [l, t, rt, b] = [Math.min(it.x0, it.x1), Math.min(it.y0, it.y1), Math.max(it.x0, it.x1), Math.max(it.y0, it.y1)];
      if (it.fill) return x >= l - r && x <= rt + r && y >= t - r && y <= b + r;
      const edge = Math.min(
        segDist(x, y, l, t, rt, t), segDist(x, y, rt, t, rt, b),
        segDist(x, y, rt, b, l, b), segDist(x, y, l, b, l, t),
      );
      return edge <= r + it.size / 2;
    }
    case 'ellipse': {
      const cx = (it.x0 + it.x1) / 2, cy = (it.y0 + it.y1) / 2;
      const rx = Math.abs(it.x1 - it.x0) / 2 || 0.01, ry = Math.abs(it.y1 - it.y0) / 2 || 0.01;
      const d = Math.hypot((x - cx) / rx, (y - cy) / ry);
      if (it.fill) return d <= 1 + r / Math.min(rx, ry);
      return Math.abs(d - 1) <= (r + it.size / 2) / Math.min(rx, ry);
    }
    default:
      return true; // text and images hit on their box
  }
}

/* ───────────────────────── board ───────────────────────── */

export class Board {
  constructor({ stageEl, staticEl, liveEl }) {
    this.stage = stageEl;
    this.cs = staticEl; this.ctxS = staticEl.getContext('2d');
    this.cl = liveEl;   this.ctxL = liveEl.getContext('2d');

    this.items = [];
    this.view = { x: 0, y: 0, scale: 1 };
    this.bg = 'grid';
    this.selection = new Set();

    this.live = null;        // in-progress item
    this.liveDrawn = 0;      // samples already painted (append mode)
    this.overlay = null;     // extra overlay painter, e.g. marquee

    this.history = []; this.future = [];
    this.images = new Map(); // assetId → {bitmap} | 'loading'

    this.dpr = 1; this.w = 0; this.h = 0;
    this.theme = {};
    this._staticDirty = true; this._liveDirty = true; this._raf = 0;

    this.onChange = () => {};
    this.onViewChange = () => {};
    this.onHistoryChange = () => {};

    this.refreshTheme();
    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(stageEl);
    this.resize();
  }

  /** Cache the themed colours the renderer needs. getComputedStyle is far too
   *  expensive to call inside a frame that repaints while panning. */
  refreshTheme() {
    const css = getComputedStyle(document.documentElement);
    const pick = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
    this.theme = {
      grid: pick('--grid', '#e5e5e5'),
      rule: pick('--rule', '#cdd8ee'),
      accent: pick('--accent', '#3b63f6'),
      paper: pick('--board', '#ffffff'),
    };
  }

  /* ─────────── viewport ─────────── */

  resize() {
    const r = this.stage.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    if (!r.width || !r.height) return;
    this.w = r.width; this.h = r.height; this.dpr = dpr;
    for (const c of [this.cs, this.cl]) {
      c.width = Math.round(r.width * dpr);
      c.height = Math.round(r.height * dpr);
    }
    this.invalidate(true);
  }

  toWorld(sx, sy) {
    return { x: (sx - this.view.x) / this.view.scale, y: (sy - this.view.y) / this.view.scale };
  }
  toScreen(wx, wy) {
    return { x: wx * this.view.scale + this.view.x, y: wy * this.view.scale + this.view.y };
  }
  /** Client coordinates (from any pointer event) → world coordinates. */
  fromClient(cx, cy) {
    const r = this.cs.getBoundingClientRect();
    return this.toWorld(cx - r.left, cy - r.top);
  }

  panBy(dx, dy) {
    this.view.x += dx; this.view.y += dy;
    this.invalidate(true); this.onViewChange();
  }

  zoomAt(sx, sy, factor) {
    const s = clamp(this.view.scale * factor, MIN_SCALE, MAX_SCALE);
    if (s === this.view.scale) return;
    const w = this.toWorld(sx, sy);
    this.view.scale = s;
    this.view.x = sx - w.x * s;
    this.view.y = sy - w.y * s;
    this.invalidate(true); this.onViewChange();
  }

  setZoom(scale) { this.zoomAt(this.w / 2, this.h / 2, scale / this.view.scale); }

  contentBounds() {
    if (!this.items.length) return null;
    let b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    for (const it of this.items) {
      b.x0 = Math.min(b.x0, it.bbox.x0); b.y0 = Math.min(b.y0, it.bbox.y0);
      b.x1 = Math.max(b.x1, it.bbox.x1); b.y1 = Math.max(b.y1, it.bbox.y1);
    }
    return b;
  }

  fit(pad = 60) {
    const b = this.contentBounds();
    if (!b) { this.view = { x: 0, y: 0, scale: 1 }; this.invalidate(true); this.onViewChange(); return; }
    const bw = Math.max(b.x1 - b.x0, 1), bh = Math.max(b.y1 - b.y0, 1);
    const s = clamp(Math.min((this.w - pad * 2) / bw, (this.h - pad * 2) / bh), MIN_SCALE, 4);
    this.view.scale = s;
    this.view.x = this.w / 2 - ((b.x0 + b.x1) / 2) * s;
    this.view.y = this.h / 2 - ((b.y0 + b.y1) / 2) * s;
    this.invalidate(true); this.onViewChange();
  }

  /* ─────────── scene mutation + history ─────────── */

  _record(entry) {
    this.history.push(entry);
    if (this.history.length > MAX_HISTORY) this.history.shift();
    this.future.length = 0;
    this.onHistoryChange();
  }

  add(items, { record = true } = {}) {
    const list = Array.isArray(items) ? items : [items];
    for (const it of list) { it.bbox = computeBBox(it); this.items.push(it); }
    if (record) {
      const ids = list.map((i) => i.id);
      this._record({
        undo: () => { this.items = this.items.filter((i) => !ids.includes(i.id)); this.selection.clear(); },
        redo: () => { for (const it of list) this.items.push(it); },
      });
    }
    this.invalidate(true); this.onChange();
    return list;
  }

  remove(ids, { record = true } = {}) {
    const set = new Set(ids);
    const removed = [];
    this.items.forEach((it, i) => { if (set.has(it.id)) removed.push({ i, it }); });
    if (!removed.length) return;
    this.items = this.items.filter((it) => !set.has(it.id));
    for (const id of set) this.selection.delete(id);
    if (record) {
      this._record({
        undo: () => { for (const { i, it } of removed) this.items.splice(i, 0, it); },
        redo: () => { this.items = this.items.filter((it) => !set.has(it.id)); this.selection.clear(); },
      });
    }
    this.invalidate(true); this.onChange();
  }

  /** changes: [{ id, before:{...}, after:{...} }] — shallow property patches. */
  update(changes, { record = true } = {}) {
    const byId = new Map(this.items.map((i) => [i.id, i]));
    const apply = (which) => {
      for (const c of changes) {
        const it = byId.get(c.id);
        if (!it) continue;
        Object.assign(it, c[which]);
        it.bbox = computeBBox(it);
      }
      this.invalidate(true); this.onChange();
    };
    apply('after');
    if (record) this._record({ undo: () => apply('before'), redo: () => apply('after') });
  }

  /** Translate items without rebuilding them — used by the select tool's drag. */
  translate(ids, dx, dy) {
    const set = new Set(ids);
    for (const it of this.items) {
      if (!set.has(it.id)) continue;
      if (it.type === 'stroke') for (const p of it.pts) { p.x += dx; p.y += dy; }
      else if (it.type === 'text' || it.type === 'image') { it.x += dx; it.y += dy; }
      else { it.x0 += dx; it.x1 += dx; it.y0 += dy; it.y1 += dy; }
      it.bbox = computeBBox(it);
    }
    this.invalidate(true);
  }

  undo() {
    const e = this.history.pop();
    if (!e) return false;
    e.undo(); this.future.push(e);
    this.invalidate(true); this.onChange(); this.onHistoryChange();
    return true;
  }

  redo() {
    const e = this.future.pop();
    if (!e) return false;
    e.redo(); this.history.push(e);
    this.invalidate(true); this.onChange(); this.onHistoryChange();
    return true;
  }

  clear() {
    if (!this.items.length) return;
    const prev = this.items;
    this.items = []; this.selection.clear();
    this._record({ undo: () => { this.items = prev; }, redo: () => { this.items = []; } });
    this.invalidate(true); this.onChange();
  }

  /* ─────────── hit testing ─────────── */

  /** Topmost item under a world point, within tolerance r. */
  pick(x, y, r = 4) {
    for (let i = this.items.length - 1; i >= 0; i--)
      if (hitItem(this.items[i], x, y, r)) return this.items[i];
    return null;
  }

  /** Every item whose ink is inside the eraser disc. */
  pickAll(x, y, r) {
    return this.items.filter((it) => hitItem(it, x, y, r));
  }

  /** Items whose bounds fall inside a world-space rectangle. */
  pickInBox(box) {
    return this.items.filter((it) => boxesOverlap(it.bbox, box));
  }

  selectionBounds() {
    if (!this.selection.size) return null;
    let b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    for (const it of this.items) {
      if (!this.selection.has(it.id)) continue;
      b.x0 = Math.min(b.x0, it.bbox.x0); b.y0 = Math.min(b.y0, it.bbox.y0);
      b.x1 = Math.max(b.x1, it.bbox.x1); b.y1 = Math.max(b.y1, it.bbox.y1);
    }
    return b.x0 === Infinity ? null : b;
  }

  /* ─────────── image assets ─────────── */

  /** Register a decoded bitmap for an asset id and repaint once it lands. */
  async loadImage(assetId, blob) {
    if (this.images.has(assetId)) return;
    this.images.set(assetId, 'loading');
    try {
      const bmp = await createImageBitmap(blob);
      this.images.set(assetId, bmp);
      this.invalidate(true);
    } catch (err) {
      console.error('image decode failed', assetId, err);
      this.images.delete(assetId);
    }
  }

  /* ─────────── render scheduling ─────────── */

  invalidate(staticToo = false) {
    if (staticToo) this._staticDirty = true;
    this._liveDirty = true;
    if (!this._raf) this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      if (this._staticDirty) { this._staticDirty = false; this.renderStatic(); }
      if (this._liveDirty) { this._liveDirty = false; this.renderLive(); }
    });
  }

  _setTransform(ctx) {
    const { dpr, view } = this;
    ctx.setTransform(dpr * view.scale, 0, 0, dpr * view.scale, dpr * view.x, dpr * view.y);
  }

  viewportWorld(margin = 0) {
    const a = this.toWorld(-margin, -margin);
    const b = this.toWorld(this.w + margin, this.h + margin);
    return { x0: a.x, y0: a.y, x1: b.x, y1: b.y };
  }

  renderStatic() {
    const ctx = this.ctxS;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.cs.width, this.cs.height);
    this.drawBackground(ctx);

    this._setTransform(ctx);
    const vp = this.viewportWorld(40);
    for (const it of this.items) {
      if (!boxesOverlap(it.bbox, vp)) continue;
      this.drawItem(ctx, it);
    }
  }

  renderLive() {
    const ctx = this.ctxL;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.cl.width, this.cl.height);

    if (this.live) {
      this._setTransform(ctx);
      this.drawItem(ctx, this.live);
      this.liveDrawn = this.live.pts ? this.live.pts.length : 0;
    }
    if (this.overlay) {
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this.overlay(ctx);
    }
    this.drawSelection(ctx);
  }

  /** Append-only live painting: draws just the samples added since last call.
   *  Called synchronously from pointermove so ink lands in the same frame. */
  appendLive() {
    const it = this.live;
    if (!it || !it.pts) return;
    // Step back one extra sample so the appended run starts from the same
    // midpoint a full repaint would, leaving no kink at the seam.
    const from = Math.max(this.liveDrawn - 2, 0);
    if (it.pts.length - from < 2) return;
    const ctx = this.ctxL;
    this._setTransform(ctx);
    ctx.save();
    this.applyStyle(ctx, it);
    renderStroke(ctx, it.pts.slice(from), it.size, it.sens, it.smooth);
    ctx.restore();
    this.liveDrawn = it.pts.length;
  }

  clearLive() {
    const ctx = this.ctxL;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.cl.width, this.cl.height);
    this.liveDrawn = 0;
  }

  /* ─────────── drawing ─────────── */

  drawBackground(ctx) {
    if (this.bg === 'blank') return;
    const { grid, rule } = this.theme;
    const { dpr, view } = this;

    // Keep the pattern readable at any zoom by doubling the step until it is
    // at least 7 screen pixels apart.
    let step = 24 * view.scale;
    while (step < 7) step *= 4;
    while (step > 160) step /= 2;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineWidth = 1 / dpr;

    if (this.bg === 'dots') {
      const r = clamp(step / 22, 0.6, 1.8);
      ctx.fillStyle = grid;
      const ox = ((view.x % step) + step) % step;
      const oy = ((view.y % step) + step) % step;
      for (let x = ox; x < this.w + step; x += step)
        for (let y = oy; y < this.h + step; y += step) {
          ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
        }
      return;
    }

    ctx.strokeStyle = this.bg === 'ruled' ? rule : grid;
    ctx.beginPath();
    const oy = ((view.y % step) + step) % step;
    for (let y = oy; y < this.h + 1; y += step) {
      ctx.moveTo(0, Math.round(y) + 0.5); ctx.lineTo(this.w, Math.round(y) + 0.5);
    }
    if (this.bg === 'grid') {
      const ox = ((view.x % step) + step) % step;
      for (let x = ox; x < this.w + 1; x += step) {
        ctx.moveTo(Math.round(x) + 0.5, 0); ctx.lineTo(Math.round(x) + 0.5, this.h);
      }
    }
    ctx.stroke();

    if (this.bg === 'ruled') { // margin line, like paper
      const mx = this.toScreen(0, 0).x;
      if (mx > 0 && mx < this.w) {
        ctx.strokeStyle = 'rgba(220,90,90,.45)';
        ctx.beginPath(); ctx.moveTo(mx + 0.5, 0); ctx.lineTo(mx + 0.5, this.h); ctx.stroke();
      }
    }
  }

  applyStyle(ctx, it) {
    ctx.strokeStyle = it.color;
    ctx.fillStyle = it.color;
    if (it.mode === 'highlighter') {
      ctx.globalAlpha = 0.38;
      ctx.globalCompositeOperation = 'multiply';
    } else {
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    }
  }

  drawItem(ctx, it) {
    ctx.save();
    this.applyStyle(ctx, it);

    switch (it.type) {
      case 'stroke':
        renderStroke(ctx, it.pts, it.size, it.sens, it.smooth);
        break;

      case 'line':
        ctx.lineWidth = it.size; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(it.x0, it.y0); ctx.lineTo(it.x1, it.y1); ctx.stroke();
        break;

      case 'arrow': {
        ctx.lineWidth = it.size; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        ctx.beginPath(); ctx.moveTo(it.x0, it.y0); ctx.lineTo(it.x1, it.y1); ctx.stroke();
        const a = Math.atan2(it.y1 - it.y0, it.x1 - it.x0);
        const len = Math.min(it.size * 4 + 6, Math.hypot(it.x1 - it.x0, it.y1 - it.y0));
        ctx.beginPath();
        ctx.moveTo(it.x1 - len * Math.cos(a - 0.42), it.y1 - len * Math.sin(a - 0.42));
        ctx.lineTo(it.x1, it.y1);
        ctx.lineTo(it.x1 - len * Math.cos(a + 0.42), it.y1 - len * Math.sin(a + 0.42));
        ctx.stroke();
        break;
      }

      case 'rect': {
        const x = Math.min(it.x0, it.x1), y = Math.min(it.y0, it.y1);
        const w = Math.abs(it.x1 - it.x0), h = Math.abs(it.y1 - it.y0);
        const r = Math.min(it.radius ?? 2, w / 2, h / 2);
        ctx.lineWidth = it.size; ctx.lineJoin = 'round';
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h);
        if (it.fill) { ctx.globalAlpha *= 0.22; ctx.fill(); ctx.globalAlpha = it.mode === 'highlighter' ? 0.38 : 1; }
        ctx.stroke();
        break;
      }

      case 'ellipse': {
        const cx = (it.x0 + it.x1) / 2, cy = (it.y0 + it.y1) / 2;
        const rx = Math.abs(it.x1 - it.x0) / 2, ry = Math.abs(it.y1 - it.y0) / 2;
        ctx.lineWidth = it.size;
        ctx.beginPath(); ctx.ellipse(cx, cy, Math.max(rx, 0.01), Math.max(ry, 0.01), 0, 0, Math.PI * 2);
        if (it.fill) { ctx.globalAlpha *= 0.22; ctx.fill(); ctx.globalAlpha = it.mode === 'highlighter' ? 0.38 : 1; }
        ctx.stroke();
        break;
      }

      case 'text': {
        const { lines } = textMetrics(it);
        ctx.font = `${it.size}px ${FONT}`;
        ctx.textBaseline = 'top';
        lines.forEach((l, i) => ctx.fillText(l, it.x, it.y + i * it.size * 1.3));
        break;
      }

      case 'image': {
        const bmp = this.images.get(it.assetId);
        if (bmp && bmp !== 'loading') {
          ctx.drawImage(bmp, it.x, it.y, it.w, it.h);
        } else {
          ctx.strokeStyle = 'rgba(128,128,128,.5)';
          ctx.lineWidth = 1 / this.view.scale;
          ctx.strokeRect(it.x, it.y, it.w, it.h);
        }
        break;
      }
    }
    ctx.restore();
  }

  drawSelection(ctx) {
    const ids = this.selection;
    if (!ids.size) return;
    const accent = this.theme.accent;

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.strokeStyle = accent;
    ctx.globalAlpha = 0.9;

    // per-item outlines, faint
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    for (const it of this.items) {
      if (!ids.has(it.id)) continue;
      const a = this.toScreen(it.bbox.x0, it.bbox.y0);
      const b = this.toScreen(it.bbox.x1, it.bbox.y1);
      ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
    }

    // combined bounds, solid
    const sb = this.selectionBounds();
    if (sb) {
      const a = this.toScreen(sb.x0, sb.y0), b = this.toScreen(sb.x1, sb.y1);
      ctx.setLineDash([]);
      ctx.lineWidth = 1.5;
      ctx.strokeRect(a.x - 4, a.y - 4, b.x - a.x + 8, b.y - a.y + 8);
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  /* ─────────── serialisation ─────────── */

  toJSON() {
    return { items: this.items, view: { ...this.view }, bg: this.bg };
  }

  load({ items = [], view, bg = 'grid' }) {
    this.items = items.map((it) => ({ ...it, bbox: computeBBox(it) }));
    this.view = view ? { ...view } : { x: 0, y: 0, scale: 1 };
    this.bg = bg;
    this.selection.clear();
    this.history.length = 0; this.future.length = 0;
    this.live = null; this.overlay = null;
    this.clearLive();
    this.invalidate(true);
    this.onHistoryChange(); this.onViewChange();
  }
}
