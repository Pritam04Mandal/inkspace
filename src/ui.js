/* ui.js — application wiring: toolbar, panels, shortcuts, persistence, file I/O. */

import { Board, computeBBox, FONT } from './board.js';
import { Input, TOOLS } from './tools.js';
import { clamp } from './stroke.js';
import * as store from './store.js';
import {
  toBoardFile, parseBoardFile, toPNG, toSVG, download, safeName,
} from './export.js';
import { toast } from './toast.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

const PALETTE = [
  '#111418', '#e03131', '#f08c00', '#f5c518',
  '#2f9e44', '#1c7ed6', '#7048e8', '#e8590c',
  '#0ca678', '#d6336c', '#868e96', '#ffffff',
];

/* Per-tool sizes, so switching from a 4px pen to a 24px eraser and back does
   not make you reset the slider every time. */
const SIZES = {
  pen: 4, highlighter: 12, eraser: 24, text: 24,
  line: 3, arrow: 3, rect: 3, ellipse: 3, select: 4, image: 4, pan: 4,
};

const settings = {
  tool: 'pen',
  color: PALETTE[0],
  size: SIZES.pen,
  sens: 0.7,
  fill: false,
  smooth: true,
  penOnly: true,
};

/* ───────────────────────── boot ───────────────────────── */

const board = new Board({
  stageEl: $('#stage'),
  staticEl: $('#c-static'),
  liveEl: $('#c-live'),
});

let meta = store.newBoard();          // current board's metadata record
const autosave = store.createAutosave(onSaveState);

const input = new Input(board, settings, {
  onDevice: setDevice,
  onRequest: onToolRequest,
  onHover: onHover,
});

board.onChange = () => queueSave();
board.onViewChange = () => { updateZoom(); queueSave(); };
board.onHistoryChange = updateHistoryButtons;

function doc() {
  return { ...meta, items: board.items, view: board.view, bg: board.bg };
}
function queueSave() { autosave.queue(doc()); }

/* ───────────────────────── status ───────────────────────── */

const relTime = (t) => {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(t).toLocaleDateString();
};

function onSaveState(state, at) {
  const el = $('#savestate');
  if (state === 'saving') el.textContent = 'saving…';
  else if (state === 'saved') { meta.updated = at; el.textContent = `saved ${relTime(at)}`; }
  else { el.textContent = 'save failed'; el.classList.add('warn'); }
}
setInterval(() => {
  if (!autosave.dirty && meta.updated) $('#savestate').textContent = `saved ${relTime(meta.updated)}`;
}, 30_000);

function setDevice(type) {
  const el = $('#pen-status');
  if (type === 'pen') { el.textContent = 'pen · pressure'; el.classList.add('warn'); }
  else if (!input.sawPen) el.textContent = type === 'touch' ? 'touch' : 'mouse · simulated pressure';
}

/* ───────────────────────── cursor ring ───────────────────────── */

const ring = $('#cursor-ring');

function onHover(ev) {
  if (!ev) { ring.hidden = true; return; }
  const t = input.toolName;
  const showRing = t === 'pen' || t === 'highlighter' || t === 'eraser';
  if (!showRing) { ring.hidden = true; return; }

  const r = board.cs.getBoundingClientRect();
  const base = t === 'eraser' ? Math.max(settings.size * 1.1, 4)
             : t === 'highlighter' ? settings.size * 2.2
             : settings.size;
  const d = clamp(base * board.view.scale, 4, 400);
  ring.hidden = false;
  ring.style.width = ring.style.height = `${d}px`;
  ring.style.left = `${ev.clientX - r.left}px`;
  ring.style.top = `${ev.clientY - r.top}px`;

  if (ev.pointerType === 'pen' && ev.pressure > 0)
    $('#pen-status').textContent = `pen · ${Math.round(ev.pressure * 100)}%`;
}

/* ───────────────────────── tools ───────────────────────── */

function setTool(name) {
  if (!TOOLS[name]) return;
  if (name !== 'select' && board.selection.size) { board.selection.clear(); board.invalidate(true); }
  settings.tool = name;
  settings.size = SIZES[name];

  $$('#rail .tool').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === name)));

  const stage = $('#stage');
  stage.className = '';
  const cursor = TOOLS[name].cursor;
  if (cursor === 'crosshair') stage.classList.add('crosshair');
  else if (cursor === 'grab') stage.classList.add('pan');
  else if (cursor === 'none') stage.classList.add('hide-cursor');

  // Properties relevant to this tool only
  $('#field-pressure').classList.toggle('off', name !== 'pen');
  $('#field-smooth').classList.toggle('off', name !== 'pen' && name !== 'highlighter');
  $('#field-fill').classList.toggle('off', name !== 'rect' && name !== 'ellipse');
  $('#size').max = name === 'text' ? 160 : name === 'eraser' ? 140 : 72;
  syncSize();
  ring.hidden = true;
}

$$('#rail .tool').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));

/* ───────────────────────── properties ───────────────────────── */

function buildSwatches() {
  const host = $('#swatches');
  host.innerHTML = '';
  for (const c of PALETTE) {
    const b = document.createElement('button');
    b.className = 'swatch';
    b.style.background = c;
    b.dataset.color = c;
    b.title = c;
    b.setAttribute('aria-pressed', String(c === settings.color));
    b.addEventListener('click', () => setColor(c));
    host.append(b);
  }

  const custom = document.createElement('button');
  custom.className = 'swatch custom';
  custom.title = 'Custom colour';
  custom.innerHTML =
    '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>' +
    `<input type="color" value="${settings.color}" aria-label="Custom colour">`;
  const picker = custom.querySelector('input');
  picker.addEventListener('input', () => setColor(picker.value));
  host.append(custom);
}

function setColor(c) {
  settings.color = c;
  $$('#swatches .swatch').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.color === c)));

  // Recolour a live selection instead of only affecting the next stroke
  if (board.selection.size) {
    const changes = board.items
      .filter((it) => board.selection.has(it.id))
      .map((it) => ({ id: it.id, before: { color: it.color }, after: { color: c } }));
    if (changes.length) board.update(changes);
  }
}

function syncSize() {
  $('#size').value = settings.size;
  $('#size-out').textContent = settings.size;
}

$('#size').addEventListener('input', (e) => {
  settings.size = SIZES[settings.tool] = Number(e.target.value);
  $('#size-out').textContent = settings.size;
  if (board.selection.size) {
    const changes = board.items
      .filter((it) => board.selection.has(it.id))
      .map((it) => ({ id: it.id, before: { size: it.size }, after: { size: settings.size } }));
    if (changes.length) board.update(changes);
  }
});

$('#pressure').addEventListener('input', (e) => {
  settings.sens = Number(e.target.value) / 100;
  $('#pressure-out').textContent = `${e.target.value}%`;
});

$('#opt-fill').addEventListener('change', (e) => { settings.fill = e.target.checked; });
$('#opt-smooth').addEventListener('change', (e) => { settings.smooth = e.target.checked; });

$('#btn-pen-only').addEventListener('click', (e) => {
  settings.penOnly = !settings.penOnly;
  e.currentTarget.setAttribute('aria-pressed', String(settings.penOnly));
  toast(settings.penOnly
    ? 'Palm rejection on — fingers pan and zoom'
    : 'Palm rejection off — fingers draw');
});

/* ───────────────────────── view controls ───────────────────────── */

function updateZoom() { $('#zoom-val').textContent = `${Math.round(board.view.scale * 100)}%`; }

$('#btn-zoom-in').addEventListener('click', () => board.zoomAt(board.w / 2, board.h / 2, 1.25));
$('#btn-zoom-out').addEventListener('click', () => board.zoomAt(board.w / 2, board.h / 2, 0.8));
$('#zoom-val').addEventListener('click', () => board.setZoom(1));
$('#btn-fit').addEventListener('click', () => board.fit());

$$('#bg-picker button').forEach((b) => b.addEventListener('click', () => setBG(b.dataset.bg)));

function setBG(bg) {
  board.bg = bg;
  $$('#bg-picker button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.bg === bg)));
  board.invalidate(true);
  queueSave();
}

/* ───────────────────────── history ───────────────────────── */

function updateHistoryButtons() {
  $('#btn-undo').disabled = board.history.length === 0;
  $('#btn-redo').disabled = board.future.length === 0;
}
$('#btn-undo').addEventListener('click', () => board.undo());
$('#btn-redo').addEventListener('click', () => board.redo());

/* ───────────────────────── theme ───────────────────────── */

function setTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem('inkspace.theme', t);
  // Default ink follows the paper so a fresh board is never invisible
  const dark = t === 'dark';
  if (settings.color === '#111418' && dark) setColor('#ffffff');
  else if (settings.color === '#ffffff' && !dark) setColor('#111418');
  board.refreshTheme();
  board.invalidate(true);
}
$('#btn-theme').addEventListener('click', () =>
  setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));

/* ───────────────────────── panels ───────────────────────── */

let openPanel = null;

function showPanel(id) {
  closePanel();
  openPanel = $(id);
  openPanel.hidden = false;
  $('#scrim').hidden = false;
  if (id === '#drawer') renderBoardList();
}

function closePanel() {
  if (openPanel) openPanel.hidden = true;
  openPanel = null;
  $('#scrim').hidden = true;
}

$('#scrim').addEventListener('click', closePanel);
$$('[data-close]').forEach((b) => b.addEventListener('click', closePanel));
$('#btn-menu').addEventListener('click', () => showPanel('#drawer'));
$('#btn-export').addEventListener('click', () => showPanel('#export-sheet'));

/* ───────────────────────── board library ───────────────────────── */

$('#board-name').addEventListener('change', (e) => {
  meta.name = e.target.value.trim() || 'Untitled board';
  e.target.value = meta.name;
  queueSave();
});

async function renderBoardList() {
  const list = $('#board-list');
  const boards = await store.listBoards();
  list.innerHTML = '';

  if (!boards.length) {
    list.innerHTML = '<li style="color:var(--text-3);cursor:default">No saved boards yet.</li>';
    return;
  }

  for (const b of boards) {
    const li = document.createElement('li');
    li.setAttribute('aria-current', String(b.id === meta.id));
    li.innerHTML =
      `<div class="bi"><div class="bn"></div><div class="bm">${b.count} item${b.count === 1 ? '' : 's'} · ${relTime(b.updated)}</div></div>` +
      '<button class="icon-btn sm del" title="Delete board"><svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></button>';
    li.querySelector('.bn').textContent = b.name;

    li.addEventListener('click', async (e) => {
      if (e.target.closest('.del')) return;
      if (b.id === meta.id) { closePanel(); return; }
      await openBoard(b.id);
      closePanel();
    });

    li.querySelector('.del').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete “${b.name}”? This cannot be undone.`)) return;
      await store.delBoard(b.id);
      await store.pruneAssets();
      if (b.id === meta.id) await newBoard();
      renderBoardList();
      toast('Board deleted');
    });

    list.append(li);
  }
}

async function loadMeta(record) {
  meta = { ...record };
  board.load({ items: record.items || [], view: record.view, bg: record.bg });
  $('#board-name').value = meta.name;
  setBG(board.bg);
  updateZoom();
  updateHistoryButtons();
  store.setLastBoardId(meta.id);
  await hydrateImages();
}

/** Decode every image asset the loaded board references. */
async function hydrateImages() {
  board.images.clear();
  const ids = new Set(board.items.filter((i) => i.assetId).map((i) => i.assetId));
  for (const id of ids) {
    const blob = await store.getAsset(id);
    if (blob) await board.loadImage(id, blob);
    else console.warn('missing asset', id);
  }
}

async function openBoard(id) {
  await autosave.now(doc());
  const rec = await store.getBoard(id);
  if (!rec) { toast('That board is gone'); return; }
  await loadMeta(rec);
}

async function newBoard(name) {
  await autosave.now(doc());
  const rec = store.newBoard(name);
  await store.putBoard(rec);
  await loadMeta(rec);
}

$('#btn-new').addEventListener('click', async () => {
  await newBoard();
  closePanel();
  toast('New board');
});

$('#btn-clear').addEventListener('click', () => {
  if (!board.items.length) { toast('Board is already empty'); return; }
  if (!confirm('Clear every item on this board? You can still undo.')) return;
  board.clear();
  closePanel();
  toast('Board cleared — ⌘Z to undo');
});

/* ───────────────────────── export ───────────────────────── */

$$('#export-sheet .row').forEach((row) =>
  row.addEventListener('click', () => doExport(row.dataset.export)));

async function doExport(kind) {
  closePanel();
  if (!board.items.length && kind !== 'board') { toast('Nothing to export yet'); return; }
  const base = safeName(meta.name);
  try {
    if (kind === 'board') {
      await autosave.now(doc());
      download(await toBoardFile(board, meta.name), `${base}.board`);
      toast('Saved .board file — drop it back in to resume');
    } else if (kind === 'png' || kind === 'png-transparent') {
      const blob = await toPNG(board, { scale: 2, transparent: kind.endsWith('transparent') });
      download(blob, `${base}.png`);
      toast('PNG exported');
    } else if (kind === 'svg') {
      download(await toSVG(board), `${base}.svg`);
      toast('SVG exported');
    }
  } catch (err) {
    console.error(err);
    toast(`Export failed: ${err.message}`);
  }
}

/* ───────────────────────── import ───────────────────────── */

$('#btn-open').addEventListener('click', () => $('#file-input').click());
$('#btn-import').addEventListener('click', () => { closePanel(); $('#file-input').click(); });

$('#file-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) await importBoardFile(file);
});

async function importBoardFile(file) {
  try {
    const parsed = await parseBoardFile(await file.text());
    await autosave.now(doc());
    const rec = {
      ...store.newBoard(parsed.name),
      items: parsed.items, bg: parsed.bg, view: parsed.view,
    };
    await store.putBoard(rec);
    await loadMeta(rec);
    toast(`Opened “${parsed.name}” · ${parsed.items.length} items`);
  } catch (err) {
    console.error(err);
    toast(err.message || 'Could not open that file');
  }
}

/* ───────────────────────── images ───────────────────────── */

$('#image-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) await placeImage(file);
});

/** Place an image centred on a world point, scaled to sit inside the viewport. */
async function placeImage(file, at) {
  if (!file.type.startsWith('image/')) { toast('That is not an image file'); return; }
  try {
    const assetId = store.uid();
    await store.putAsset(assetId, file);
    const bmp = await createImageBitmap(file);
    board.images.set(assetId, bmp);

    const maxW = (board.w * 0.6) / board.view.scale;
    const maxH = (board.h * 0.6) / board.view.scale;
    const k = Math.min(maxW / bmp.width, maxH / bmp.height, 1);
    const w = bmp.width * k, h = bmp.height * k;
    const c = at || board.toWorld(board.w / 2, board.h / 2);

    board.add({
      id: store.uid(), type: 'image', assetId,
      x: c.x - w / 2, y: c.y - h / 2, w, h,
    });
    toast('Image placed — switch to Select to move it');
  } catch (err) {
    console.error(err);
    toast('Could not read that image');
  }
}

window.addEventListener('paste', async (e) => {
  if (e.target.isContentEditable || /INPUT|TEXTAREA/.test(e.target.tagName)) return;
  const file = [...(e.clipboardData?.files || [])][0];
  if (file && file.type.startsWith('image/')) { e.preventDefault(); await placeImage(file); }
});

/* ───────────────────────── drag and drop ───────────────────────── */

const hint = $('#drop-hint');
let dragDepth = 0;

window.addEventListener('dragenter', (e) => {
  if (![...e.dataTransfer.types].includes('Files')) return;
  dragDepth++; hint.classList.add('on');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; hint.classList.remove('on'); } });

window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0; hint.classList.remove('on');
  const file = e.dataTransfer.files[0];
  if (!file) return;
  if (/\.board$/i.test(file.name) || file.type === 'application/json') await importBoardFile(file);
  else await placeImage(file, board.fromClient(e.clientX, e.clientY));
});

/* ───────────────────────── text editing ───────────────────────── */

let editor = null;

function onToolRequest(kind, x, y) {
  if (kind === 'text') openTextEditor({ x, y });
  else if (kind === 'image') $('#image-input').click();
}

function openTextEditor({ x, y, item = null }) {
  commitText();
  const size = item ? item.size : settings.size;
  const color = item ? item.color : settings.color;
  const s = board.toScreen(x, y);

  const el = document.createElement('div');
  el.className = 'text-edit';
  el.contentEditable = 'plaintext-only';
  if (el.contentEditable !== 'plaintext-only') el.contentEditable = 'true';
  el.spellcheck = false;
  el.style.left = `${s.x}px`;
  el.style.top = `${s.y}px`;
  el.style.font = `${size * board.view.scale}px/1.3 ${FONT}`;
  el.style.color = color;
  el.textContent = item ? item.text : '';

  el.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Escape') { ev.preventDefault(); cancelText(); }
    if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); commitText(); }
  });
  el.addEventListener('paste', (ev) => {
    ev.preventDefault();
    const plain = (ev.clipboardData || window.clipboardData).getData('text');
    document.execCommand('insertText', false, plain.replace(/\r/g, ''));
  });
  el.addEventListener('blur', () => commitText());

  $('#text-layer').append(el);
  editor = { el, x, y, size, color, item };

  // contenteditable needs a frame before focus takes reliably
  requestAnimationFrame(() => {
    el.focus();
    const r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(false);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  });

  if (item) board.remove([item.id], { record: false });
}

function commitText() {
  if (!editor) return;
  const { el, x, y, size, color, item } = editor;
  editor = null;
  const text = el.textContent.replace(/ /g, ' ').replace(/\s+$/, '');
  el.remove();

  if (!text) {
    if (item) board.add({ ...item }, { record: false }); // restore an emptied edit
    return;
  }
  if (item) {
    const next = { ...item, text, bbox: null };
    next.bbox = computeBBox(next);
    board.items.push(next);
    const ref = next;
    board.history.push({
      undo: () => { board.items = board.items.filter((i) => i !== ref); board.items.push(item); },
      redo: () => { board.items = board.items.filter((i) => i !== item); board.items.push(ref); },
    });
    board.future.length = 0;
    board.onHistoryChange();
    board.invalidate(true);
    board.onChange();
  } else {
    board.add({ id: store.uid(), type: 'text', text, x, y, size, color });
  }
}

function cancelText() {
  if (!editor) return;
  const { el, item } = editor;
  editor = null;
  el.remove();
  if (item) board.add({ ...item }, { record: false });
}

$('#stage').addEventListener('pointerdown', (e) => {
  if (editor && !editor.el.contains(e.target)) commitText();
  // The controller calls preventDefault on pointerdown, which suppresses the
  // blur that would normally commit a rename or release a slider.
  const focused = document.activeElement;
  if (focused && focused !== document.body && !$('#stage').contains(focused)) focused.blur();
}, true);

$('#stage').addEventListener('dblclick', (e) => {
  const w = board.fromClient(e.clientX, e.clientY);
  const hit = board.pick(w.x, w.y, 5 / board.view.scale);
  if (hit && hit.type === 'text') {
    setTool('text');
    openTextEditor({ x: hit.x, y: hit.y, item: hit });
  }
});

/* Keep an open editor glued to its world position while the view moves. */
const _onViewChange = board.onViewChange;
board.onViewChange = () => {
  _onViewChange();
  if (editor) {
    const s = board.toScreen(editor.x, editor.y);
    editor.el.style.left = `${s.x}px`;
    editor.el.style.top = `${s.y}px`;
    editor.el.style.font = `${editor.size * board.view.scale}px/1.3 ${FONT}`;
  }
};

/* ───────────────────────── selection actions ───────────────────────── */

function deleteSelection() {
  if (!board.selection.size) return;
  const n = board.selection.size;
  board.remove([...board.selection]);
  toast(`Deleted ${n} item${n === 1 ? '' : 's'}`);
}

function nudgeSelection(dx, dy) {
  if (!board.selection.size) return;
  const ids = [...board.selection];
  board.translate(ids, dx, dy);
  board.history.push({
    undo: () => { board.translate(ids, -dx, -dy); board.invalidate(true); },
    redo: () => { board.translate(ids, dx, dy); board.invalidate(true); },
  });
  if (board.history.length > 200) board.history.shift();
  board.future.length = 0;
  board.onHistoryChange();
  board.invalidate(true);
  board.onChange();
}

function duplicateSelection() {
  if (!board.selection.size) return;
  const off = 16 / board.view.scale;
  const copies = board.items
    .filter((it) => board.selection.has(it.id))
    .map((it) => {
      const c = structuredClone({ ...it, bbox: undefined });
      c.id = store.uid();
      if (c.type === 'stroke') c.pts = c.pts.map((p) => ({ ...p, x: p.x + off, y: p.y + off }));
      else if (c.type === 'text' || c.type === 'image') { c.x += off; c.y += off; }
      else { c.x0 += off; c.x1 += off; c.y0 += off; c.y1 += off; }
      return c;
    });
  board.add(copies);
  board.selection = new Set(copies.map((c) => c.id));
  board.invalidate(true);
}

/* ───────────────────────── keyboard ───────────────────────── */

const TOOL_KEYS = {
  p: 'pen', h: 'highlighter', e: 'eraser', v: 'select',
  l: 'line', a: 'arrow', r: 'rect', o: 'ellipse', t: 'text', i: 'image',
};

window.addEventListener('keydown', (e) => {
  const typing = e.target.isContentEditable || /INPUT|TEXTAREA/.test(e.target.tagName);
  const mod = isMac ? e.metaKey : e.ctrlKey;

  if (e.key === 'Escape') {
    if (editor) return;
    if (openPanel) { closePanel(); return; }
    if (board.selection.size) { board.selection.clear(); board.invalidate(true); }
    return;
  }
  if (typing) return;

  if (mod) {
    switch (e.key.toLowerCase()) {
      case 'z': e.preventDefault(); e.shiftKey ? board.redo() : board.undo(); return;
      case 'y': e.preventDefault(); board.redo(); return;
      case 's': e.preventDefault(); doExport('board'); return;
      case 'e': e.preventDefault(); showPanel('#export-sheet'); return;
      case 'o': e.preventDefault(); $('#file-input').click(); return;
      case 'd': e.preventDefault(); duplicateSelection(); return;
      case 'a':
        e.preventDefault();
        setTool('select');
        board.selection = new Set(board.items.map((i) => i.id));
        board.invalidate(true);
        return;
      default: return;
    }
  }

  if (e.key === ' ' && !input.spaceDown) {
    input.spaceDown = true;
    $('#stage').classList.add('force-pan');
    e.preventDefault();
    return;
  }
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelection(); return; }

  const NUDGE = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  if (NUDGE[e.key]) {
    if (!board.selection.size) return;
    e.preventDefault();
    const step = (e.shiftKey ? 10 : 1) / board.view.scale;
    nudgeSelection(NUDGE[e.key][0] * step, NUDGE[e.key][1] * step);
    return;
  }
  if (e.key === '?') { showPanel('#help-sheet'); return; }
  if (e.key === 'm') { showPanel('#drawer'); return; }
  if (e.key === '+' || e.key === '=') { board.zoomAt(board.w / 2, board.h / 2, 1.25); return; }
  if (e.key === '-' || e.key === '_') { board.zoomAt(board.w / 2, board.h / 2, 0.8); return; }
  if (e.key === '0') { board.setZoom(1); return; }
  if (e.key === '!' || (e.shiftKey && e.key === '1')) { board.fit(); return; }
  if (e.key === '[' || e.key === ']') {
    const next = clamp(settings.size + (e.key === ']' ? 1 : -1), 1, Number($('#size').max));
    settings.size = SIZES[settings.tool] = next;
    syncSize();
    return;
  }

  const t = TOOL_KEYS[e.key.toLowerCase()];
  if (t) setTool(t);
});

window.addEventListener('keyup', (e) => {
  if (e.key === ' ') {
    input.spaceDown = false;
    $('#stage').classList.remove('force-pan');
  }
});

/* ───────────────────────── help ───────────────────────── */

const K = (s) => `<kbd>${s.replace(/⌘/g, isMac ? '⌘' : 'Ctrl')}</kbd>`;
$('#keys').innerHTML = `
<dl>
  <dt>Tools</dt>
  ${[['P', 'Pen'], ['H', 'Highlighter'], ['E', 'Eraser'], ['V', 'Select &amp; move'],
     ['L', 'Line'], ['A', 'Arrow'], ['R', 'Rectangle'], ['O', 'Ellipse'],
     ['T', 'Text'], ['I', 'Place image']].map(([k, d]) => `<dd>${K(k)}</dd><dd class="d">${d}</dd>`).join('')}
  <dt>Canvas</dt>
  <dd>${K('Space')}</dd><dd class="d">Hold to pan — middle or right drag also pans</dd>
  <dd>${K('⌘')} + scroll</dd><dd class="d">Zoom at the cursor; plain scroll or two fingers pans</dd>
  <dd>${K('+')} ${K('−')} ${K('0')}</dd><dd class="d">Zoom in, out, reset to 100%</dd>
  <dd>${K('⇧1')}</dd><dd class="d">Fit everything on screen</dd>
  <dd>${K('[')} ${K(']')}</dd><dd class="d">Smaller / larger tool size</dd>
  <dt>Edit</dt>
  <dd>${K('⌘Z')} ${K('⇧⌘Z')}</dd><dd class="d">Undo, redo</dd>
  <dd>${K('⌘A')} ${K('⌘D')}</dd><dd class="d">Select all, duplicate selection</dd>
  <dd>${K('Delete')}</dd><dd class="d">Delete selection</dd>
  <dd>${K('←')} ${K('→')} ${K('↑')} ${K('↓')}</dd><dd class="d">Nudge selection — hold ${K('⇧')} for 10px steps</dd>
  <dd>${K('Esc')}</dd><dd class="d">Deselect, or close a panel</dd>
  <dt>Files</dt>
  <dd>${K('⌘S')}</dd><dd class="d">Download a .board file you can reopen anywhere</dd>
  <dd>${K('⌘E')}</dd><dd class="d">Export sheet — PNG, SVG, .board</dd>
  <dd>${K('⌘O')}</dd><dd class="d">Open a .board file — or just drop one on the canvas</dd>
  <dt>Pen tablet</dt>
  <dd class="d" style="grid-column:1/-1">
    Pressure drives stroke width; tune the response with the Pressure slider.
    Flipping the stylus or holding its barrel button erases while held.
    With palm rejection on, fingers pan and zoom instead of drawing.
  </dd>
</dl>`;

/* ───────────────────────── startup ───────────────────────── */

async function start() {
  setTheme(localStorage.getItem('inkspace.theme')
    || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));

  buildSwatches();
  setTool('pen');
  $('#pressure-out').textContent = '70%';

  let rec = null;
  const last = store.lastBoardId();
  if (last) rec = await store.getBoard(last);
  if (!rec) {
    const all = await store.listBoards();
    if (all.length) rec = await store.getBoard(all[0].id);
  }
  if (!rec) { rec = store.newBoard(); await store.putBoard(rec); }

  await loadMeta(rec);
  onSaveState('saved', rec.updated);

  // Flush pending work before the tab goes away
  addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') autosave.now(doc());
  });
  addEventListener('pagehide', () => autosave.now(doc()));

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    try { await navigator.serviceWorker.register('sw.js'); }
    catch (err) { console.warn('service worker not registered', err); }
  }
}

start().catch((err) => {
  console.error(err);
  toast('Could not start: ' + err.message, 6000);
});

// handy for debugging from the console
window.inkspace = { board, settings, store, get meta() { return meta; } };
