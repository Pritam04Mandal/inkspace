/* tools.js — per-tool pointer behaviour plus the input controller that feeds it.
   The controller owns everything device-specific: coalesced pen samples, palm
   rejection, stylus barrel/eraser buttons, two-finger gestures, and wheel zoom. */

import { Smoother, velocityPressure, clamp, dist } from './stroke.js';
import { uid } from './store.js';

const MIN_STEP = 0.7;   // screen px between retained samples
const DRAG_SLOP = 3;    // screen px before a shape or marquee counts as a drag

/* ───────────────────────── freehand ───────────────────────── */

function inkTool(mode) {
  return {
    cursor: 'crosshair',
    down(c) {
      this.smoother = new Smoother(c.s.smooth);
      this.vp = 0.6;
      // Highlighter ink multiplies, so a re-drawn segment would darken; it
      // repaints the live layer instead of appending to it.
      this.append = mode !== 'highlighter';
      const it = {
        id: uid(), type: 'stroke', mode,
        color: c.s.color,
        size: mode === 'highlighter' ? c.s.size * 2.2 : c.s.size,
        sens: mode === 'highlighter' ? 0 : c.s.sens,
        smooth: c.s.smooth,
        pts: [],
      };
      c.board.live = it;
      c.board.clearLive();
      this.sample(c, true);
    },
    move(c) { this.sample(c, false); },

    sample(c, first) {
      const it = c.board.live;
      if (!it) return;
      const last = it.pts[it.pts.length - 1];

      // pressure: real from the stylus, synthesised from speed otherwise
      let p;
      if (c.hasPressure) {
        p = c.ev.pressure > 0 ? c.ev.pressure : (last ? last.p : 0.5);
      } else {
        const speed = last ? dist(last.x, last.y, c.x, c.y) * c.board.view.scale : 0;
        p = this.vp = velocityPressure(speed, this.vp);
      }

      const sm = this.smoother.push(c.x, c.y, p);
      if (!first && last) {
        const d = dist(last.x, last.y, sm.x, sm.y) * c.board.view.scale;
        if (d < MIN_STEP) return;
      }
      it.pts.push({ x: sm.x, y: sm.y, p: Math.round(sm.p * 100) / 100 });
      if (this.append) c.board.appendLive();
      else c.board.invalidate();
    },

    up(c) {
      const it = c.board.live;
      c.board.live = null;
      // No clearLive() here: the next frame repaints static then live together,
      // so the wet ink never blinks out before the committed stroke appears.
      if (it && it.pts.length) c.board.add(it);
      else c.board.invalidate(true);
    },
    cancel(c) { c.board.live = null; c.board.invalidate(true); },
  };
}

/* ───────────────────────── eraser ───────────────────────── */

/* Removes whole items. Each pass collects {index, item} so the entire drag can
   be undone as one step, with items restored to their original z-order. */
const eraserTool = {
  cursor: 'none',
  down(c) { this.removed = []; this.erase(c); },
  move(c) { this.erase(c); },

  erase(c) {
    const b = c.board;
    const r = Math.max(c.s.size * 1.1, 4) / 2;
    const hits = b.pickAll(c.x, c.y, r);
    if (!hits.length) return;
    for (const it of hits) {
      const i = b.items.indexOf(it);
      if (i < 0) continue;
      b.items.splice(i, 1);
      this.removed.push({ i, it });
      b.selection.delete(it.id);
    }
    b.invalidate(true);
    b.onChange();
  },

  up(c) {
    const removed = this.removed;
    this.removed = [];
    if (!removed.length) return;
    const b = c.board;
    const ids = new Set(removed.map((r) => r.it.id));
    b.history.push({
      undo: () => {
        for (let k = removed.length - 1; k >= 0; k--)
          b.items.splice(Math.min(removed[k].i, b.items.length), 0, removed[k].it);
      },
      redo: () => { b.items = b.items.filter((it) => !ids.has(it.id)); },
    });
    if (b.history.length > 200) b.history.shift();
    b.future.length = 0;
    b.onHistoryChange();
    b.onChange();
  },
  cancel(c) { this.up(c); },
};

/* ───────────────────────── shapes ───────────────────────── */

function shapeTool(type) {
  return {
    cursor: 'crosshair',
    down(c) {
      c.board.selection.clear();
      c.board.live = {
        id: uid(), type,
        color: c.s.color, size: c.s.size,
        fill: (type === 'rect' || type === 'ellipse') ? c.s.fill : false,
        x0: c.x, y0: c.y, x1: c.x, y1: c.y,
      };
      c.board.invalidate(true);
    },

    move(c) {
      const it = c.board.live;
      if (!it) return;
      let { x, y } = c;
      if (c.ev.shiftKey) {
        if (type === 'line' || type === 'arrow') {
          // snap to the nearest 45°
          const a = Math.round(Math.atan2(y - it.y0, x - it.x0) / (Math.PI / 4)) * (Math.PI / 4);
          const len = dist(it.x0, it.y0, x, y);
          x = it.x0 + Math.cos(a) * len;
          y = it.y0 + Math.sin(a) * len;
        } else {
          const s = Math.max(Math.abs(x - it.x0), Math.abs(y - it.y0));
          x = it.x0 + Math.sign(x - it.x0 || 1) * s;
          y = it.y0 + Math.sign(y - it.y0 || 1) * s;
        }
      }
      it.x1 = x; it.y1 = y;
      c.board.invalidate();
    },

    up(c) {
      const it = c.board.live;
      c.board.live = null;
      if (!it) { c.board.invalidate(true); return; }
      const px = dist(it.x0, it.y0, it.x1, it.y1) * c.board.view.scale;
      if (px < DRAG_SLOP) { c.board.invalidate(true); return; }
      c.board.add(it);
    },
    cancel(c) { c.board.live = null; c.board.invalidate(true); },
  };
}

/* ───────────────────────── select ───────────────────────── */

const selectTool = {
  cursor: 'default',
  down(c) {
    const b = c.board;
    const tol = 5 / b.view.scale;
    const sb = b.selectionBounds();
    const inSel = sb && c.x >= sb.x0 - tol && c.x <= sb.x1 + tol
                     && c.y >= sb.y0 - tol && c.y <= sb.y1 + tol;

    if (inSel && !c.ev.shiftKey) {
      this.mode = 'move';
    } else {
      const hit = b.pick(c.x, c.y, tol);
      if (hit) {
        if (c.ev.shiftKey) {
          b.selection.has(hit.id) ? b.selection.delete(hit.id) : b.selection.add(hit.id);
        } else {
          b.selection.clear(); b.selection.add(hit.id);
        }
        this.mode = 'move';
      } else {
        if (!c.ev.shiftKey) b.selection.clear();
        this.mode = 'marquee';
      }
    }

    this.ox = c.x; this.oy = c.y;
    this.lx = c.x; this.ly = c.y;
    this.moved = false;

    if (this.mode === 'marquee') {
      const start = b.toScreen(c.x, c.y);
      b.overlay = (ctx) => {
        const cur = b.toScreen(this.lx, this.ly);
        const css = getComputedStyle(document.documentElement);
        ctx.strokeStyle = css.getPropertyValue('--accent').trim() || '#3b63f6';
        ctx.fillStyle = ctx.strokeStyle;
        ctx.globalAlpha = 0.1;
        ctx.fillRect(start.x, start.y, cur.x - start.x, cur.y - start.y);
        ctx.globalAlpha = 1;
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(start.x, start.y, cur.x - start.x, cur.y - start.y);
        ctx.setLineDash([]);
      };
    }
    b.invalidate();
  },

  move(c) {
    const b = c.board;
    if (dist(this.ox, this.oy, c.x, c.y) * b.view.scale > DRAG_SLOP) this.moved = true;

    if (this.mode === 'move') {
      if (!b.selection.size) return;
      b.translate([...b.selection], c.x - this.lx, c.y - this.ly);
    }
    this.lx = c.x; this.ly = c.y;
    b.invalidate();
  },

  up(c) {
    const b = c.board;
    if (this.mode === 'marquee') {
      b.overlay = null;
      if (this.moved) {
        const box = {
          x0: Math.min(this.ox, this.lx), y0: Math.min(this.oy, this.ly),
          x1: Math.max(this.ox, this.lx), y1: Math.max(this.oy, this.ly),
        };
        for (const it of b.pickInBox(box)) b.selection.add(it.id);
      }
    } else if (this.mode === 'move' && this.moved) {
      const ids = [...b.selection];
      const dx = this.lx - this.ox, dy = this.ly - this.oy;
      b.history.push({
        undo: () => { b.translate(ids, -dx, -dy); b.invalidate(true); },
        redo: () => { b.translate(ids, dx, dy); b.invalidate(true); },
      });
      if (b.history.length > 200) b.history.shift();
      b.future.length = 0;
      b.onHistoryChange();
      b.onChange();
    }
    b.invalidate(true);
  },
  cancel(c) { c.board.overlay = null; c.board.invalidate(true); },
};

/* ───────────────────────── pan ───────────────────────── */

const panTool = {
  cursor: 'grab',
  down(c) { this.sx = c.cx; this.sy = c.cy; },
  move(c) {
    c.board.panBy(c.cx - this.sx, c.cy - this.sy);
    this.sx = c.cx; this.sy = c.cy;
  },
  up() {},
  cancel() {},
};

/* Tools that only need a click position; the UI opens the real editor. */
const requestTool = (event) => ({
  cursor: 'crosshair',
  down(c) { c.request(event, c.x, c.y); },
  move() {}, up() {}, cancel() {},
});

export const TOOLS = {
  pen: inkTool('pen'),
  highlighter: inkTool('highlighter'),
  eraser: eraserTool,
  select: selectTool,
  line: shapeTool('line'),
  arrow: shapeTool('arrow'),
  rect: shapeTool('rect'),
  ellipse: shapeTool('ellipse'),
  text: requestTool('text'),
  image: requestTool('image'),
  pan: panTool,
};

/* ───────────────────────── input controller ───────────────────────── */

export class Input {
  /** @param settings  live object: {tool,color,size,sens,fill,smooth,penOnly}
   *  @param hooks     {onDevice(type), onRequest(kind,x,y), onHover(ev|null)} */
  constructor(board, settings, hooks = {}) {
    this.board = board;
    this.s = settings;
    this.hooks = hooks;

    this.sawPen = false;
    this.spaceDown = false;
    this.activeId = null;
    this.activeTool = null;
    this.override = null;        // tool name forced by a stylus button
    this.touches = new Map();    // pointerId → {x,y} for gestures
    this.gesture = null;

    const el = board.stage;
    el.addEventListener('pointerdown', this.onDown, { passive: false });
    el.addEventListener('pointermove', this.onMove, { passive: false });
    el.addEventListener('pointerup', this.onUp);
    el.addEventListener('pointercancel', this.onUp);
    el.addEventListener('pointerleave', this.onLeave);
    el.addEventListener('wheel', this.onWheel, { passive: false });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  get toolName() { return this.override || (this.spaceDown ? 'pan' : this.s.tool); }
  get tool() { return TOOLS[this.toolName] || TOOLS.pen; }

  /** Build the per-sample context handed to tool callbacks. */
  ctx(ev, cx = ev.clientX, cy = ev.clientY) {
    const r = this.board.cs.getBoundingClientRect();
    const sx = cx - r.left, sy = cy - r.top;
    const w = this.board.toWorld(sx, sy);
    return {
      board: this.board, s: this.s, ev,
      x: w.x, y: w.y, cx, cy, sx, sy,
      hasPressure: this.hasPressure,
      request: (kind, x, y) => this.hooks.onRequest && this.hooks.onRequest(kind, x, y),
    };
  }

  onDown = (ev) => {
    if (ev.pointerType === 'pen' && !this.sawPen) {
      this.sawPen = true;
      this.hooks.onDevice && this.hooks.onDevice('pen');
    } else if (!this.sawPen && this.hooks.onDevice) {
      this.hooks.onDevice(ev.pointerType);
    }

    if (ev.pointerType === 'touch') {
      this.touches.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (this.touches.size >= 2) { this.endActive(ev, true); this.startGesture(); return; }
      // palm rejection: once a stylus has been seen, fingers only navigate
      if (this.s.penOnly && this.sawPen) { this.startGesture(); return; }
    }

    if (this.activeId !== null) return;            // one drawing pointer at a time
    if (ev.button === 1 || ev.button === 2) {      // middle / right drag pans
      ev.preventDefault();
      this.override = 'pan';
    } else if (ev.pointerType === 'pen') {
      // Wacom-style: eraser tip reports bit 5, barrel button bit 1
      if (ev.buttons & 32 || ev.button === 5) this.override = 'eraser';
      else if (ev.buttons & 2) this.override = 'eraser';
    }

    ev.preventDefault();
    this.hasPressure = ev.pointerType === 'pen';
    this.activeId = ev.pointerId;
    this.activeTool = this.tool;
    try { this.board.stage.setPointerCapture(ev.pointerId); } catch {}
    this.board.stage.classList.toggle('dragging', this.toolName === 'pan');
    this.activeTool.down(this.ctx(ev));
  };

  onMove = (ev) => {
    if (ev.pointerType === 'touch' && this.touches.has(ev.pointerId))
      this.touches.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

    if (this.gesture) { this.updateGesture(); return; }

    if (this.activeId === null) {
      this.hooks.onHover && this.hooks.onHover(ev);
      return;
    }
    if (ev.pointerId !== this.activeId) return;
    ev.preventDefault();

    /* A tablet samples far faster than the browser fires pointermove. Coalesced
       events recover every sample from the frame, which is the single biggest
       factor in how smooth a fast stroke looks. */
    const batch = ev.getCoalescedEvents ? ev.getCoalescedEvents() : null;
    if (batch && batch.length > 1) {
      for (const e of batch) this.activeTool.move(this.ctx(e, e.clientX, e.clientY));
    } else {
      this.activeTool.move(this.ctx(ev));
    }
    this.hooks.onHover && this.hooks.onHover(ev);
  };

  onUp = (ev) => {
    if (ev.pointerType === 'touch') {
      this.touches.delete(ev.pointerId);
      if (this.touches.size < 2) this.gesture = null;
    }
    if (ev.pointerId !== this.activeId) return;
    this.endActive(ev, ev.type === 'pointercancel');
  };

  onLeave = (ev) => { if (this.activeId === null) this.hooks.onHover && this.hooks.onHover(null); };

  endActive(ev, cancelled) {
    if (this.activeId === null) return;
    const tool = this.activeTool;
    try { this.board.stage.releasePointerCapture(this.activeId); } catch {}
    this.activeId = null;
    this.activeTool = null;
    this.board.stage.classList.remove('dragging');
    const c = this.ctx(ev);
    cancelled ? tool.cancel(c) : tool.up(c);
    this.override = null;
  }

  /* ── two-finger pan + pinch zoom ── */

  startGesture() {
    const pts = [...this.touches.values()];
    if (pts.length < 2) { this.gesture = null; return; }
    this.gesture = this.gestureState(pts);
  }

  gestureState(pts) {
    return {
      cx: (pts[0].x + pts[1].x) / 2,
      cy: (pts[0].y + pts[1].y) / 2,
      d: Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1,
    };
  }

  updateGesture() {
    const pts = [...this.touches.values()];
    if (pts.length < 2) return;
    const now = this.gestureState(pts);
    const g = this.gesture;
    this.board.panBy(now.cx - g.cx, now.cy - g.cy);
    const r = this.board.cs.getBoundingClientRect();
    this.board.zoomAt(now.cx - r.left, now.cy - r.top, now.d / g.d);
    this.gesture = now;
  }

  /* ── wheel: ctrl/⌘ or pinch-zoom gesture scales, plain wheel pans ── */

  onWheel = (ev) => {
    ev.preventDefault();
    const r = this.board.cs.getBoundingClientRect();
    if (ev.ctrlKey || ev.metaKey) {
      this.board.zoomAt(ev.clientX - r.left, ev.clientY - r.top, Math.exp(-ev.deltaY * 0.01));
    } else if (ev.shiftKey && ev.deltaX === 0) {
      this.board.panBy(-ev.deltaY, 0);
    } else {
      this.board.panBy(-ev.deltaX, -ev.deltaY);
    }
  };
}
