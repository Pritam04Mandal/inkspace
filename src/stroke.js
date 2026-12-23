/* stroke.js — pressure curves, smoothing, variable-width stroke geometry.
   Points are stored as {x, y, p} where p is 0..1 normalised pressure.
   Width is derived at render time so a stroke can be restyled after the fact. */

export const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
export const lerp  = (a, b, t) => a + (b - a) * t;
export const dist  = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);

/** Width of a stroke at normalised pressure p.
 *  sens 0 → constant width; sens 1 → full range from a hairline to `size`. */
export function widthAt(size, p, sens) {
  return Math.max(0.2, size * lerp(1 - sens, 1, clamp(p, 0, 1)));
}

/** Shortest distance from point (px,py) to segment (ax,ay)-(bx,by). */
export function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len = dx * dx + dy * dy;
  if (len === 0) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / len;
  t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Axis-aligned bounds of a point list, grown by the widest possible half-stroke. */
export function strokeBBox(pts, size) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const q of pts) {
    if (q.x < x0) x0 = q.x; if (q.x > x1) x1 = q.x;
    if (q.y < y0) y0 = q.y; if (q.y > y1) y1 = q.y;
  }
  const pad = size / 2 + 1;
  return { x0: x0 - pad, y0: y0 - pad, x1: x1 + pad, y1: y1 + pad };
}

/* ───────────── live capture smoothing ─────────────
   A one-euro-ish exponential filter. Pen tablets jitter at the tip; the raw
   sample stream is faithful but visibly wobbly on slow, deliberate strokes.
   Smoothing is weaker while moving fast so quick strokes stay responsive. */
export class Smoother {
  constructor(enabled = true) { this.enabled = enabled; this.reset(); }
  reset() { this.x = null; this.y = null; this.p = null; }
  push(x, y, p) {
    if (!this.enabled || this.x === null) {
      this.x = x; this.y = y; this.p = p;
      return { x, y, p };
    }
    const speed = dist(this.x, this.y, x, y);
    // 0.35 when nearly still → 0.85 when sweeping fast
    const a = clamp(0.35 + speed / 26, 0.35, 0.85);
    this.x = lerp(this.x, x, a);
    this.y = lerp(this.y, y, a);
    this.p = lerp(this.p, p, 0.5);
    return { x: this.x, y: this.y, p: this.p };
  }
}

/** Synthetic pressure from stroke speed, for devices that report none.
 *  Fast strokes thin out, slow strokes sit heavy — the way a real nib behaves. */
export function velocityPressure(speed, prev = 0.5) {
  const target = clamp(1 - speed / 42, 0.28, 1);
  return lerp(prev, target, 0.22);
}

/* ───────────── rendering ───────────── */

/** Draw a stroke's point list with per-segment width onto a 2D context.
 *  Smooth mode threads a quadratic through consecutive midpoints, which removes
 *  the polyline faceting you otherwise get on fast arcs. */
export function renderStroke(ctx, pts, size, sens, smooth = true) {
  if (!pts.length) return;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (pts.length === 1) {
    const r = widthAt(size, pts[0].p, sens) / 2;
    ctx.beginPath();
    ctx.arc(pts[0].x, pts[0].y, Math.max(r, 0.35), 0, Math.PI * 2);
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fill();
    return;
  }

  let prev = pts[0];
  let prevMid = prev;
  const last = pts.length - 1;

  for (let i = 1; i <= last; i++) {
    const cur = pts[i];
    const mid = i === last
      ? cur
      : { x: (prev.x + cur.x) / 2, y: (prev.y + cur.y) / 2 };

    ctx.lineWidth = (widthAt(size, prev.p, sens) + widthAt(size, cur.p, sens)) / 2;
    ctx.beginPath();
    ctx.moveTo(prevMid.x, prevMid.y);
    if (smooth) ctx.quadraticCurveTo(prev.x, prev.y, mid.x, mid.y);
    else { ctx.lineTo(prev.x, prev.y); ctx.lineTo(mid.x, mid.y); }
    ctx.stroke();

    prevMid = mid;
    prev = cur;
  }
}

/** SVG equivalent of renderStroke. Variable width cannot live in one <path>, so
 *  segments are emitted in runs that share a quantised width. */
export function strokeToSVG(pts, size, sens, smooth, attrs) {
  const n = (v) => Math.round(v * 100) / 100;
  if (!pts.length) return '';

  if (pts.length === 1) {
    const r = n(Math.max(widthAt(size, pts[0].p, sens) / 2, 0.35));
    return `<circle cx="${n(pts[0].x)}" cy="${n(pts[0].y)}" r="${r}" fill="${attrs.color}" opacity="${attrs.opacity}"/>`;
  }

  const q = (w) => Math.round(w * 2) / 2; // 0.5px buckets
  const out = [];
  let run = null;
  let prev = pts[0], prevMid = prev;
  const last = pts.length - 1;

  const flush = () => {
    if (run) out.push(
      `<path d="${run.d}" stroke="${attrs.color}" stroke-width="${run.w}" fill="none" ` +
      `stroke-linecap="round" stroke-linejoin="round" opacity="${attrs.opacity}"/>`
    );
    run = null;
  };

  for (let i = 1; i <= last; i++) {
    const cur = pts[i];
    const mid = i === last
      ? cur
      : { x: (prev.x + cur.x) / 2, y: (prev.y + cur.y) / 2 };
    const w = q((widthAt(size, prev.p, sens) + widthAt(size, cur.p, sens)) / 2);
    const seg = smooth
      ? `Q${n(prev.x)} ${n(prev.y)} ${n(mid.x)} ${n(mid.y)}`
      : `L${n(prev.x)} ${n(prev.y)}L${n(mid.x)} ${n(mid.y)}`;

    if (run && run.w === w) run.d += seg;
    else { flush(); run = { w, d: `M${n(prevMid.x)} ${n(prevMid.y)}${seg}` }; }

    prevMid = mid;
    prev = cur;
  }
  flush();
  return out.join('');
}
