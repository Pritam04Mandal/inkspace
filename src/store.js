/* store.js — IndexedDB persistence.
   Two object stores:
     boards  { id, name, items, view, bg, updated, created }
     assets  { id, blob }          image bytes, referenced by item.assetId
   Images live as Blobs rather than data URLs so the database stays small;
   they are only inlined as base64 at export time. */

const DB_NAME = 'inkspace';
const DB_VERSION = 1;
const LAST_KEY = 'inkspace.lastBoard';

let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('boards')) {
        db.createObjectStore('boards', { keyPath: 'id' }).createIndex('updated', 'updated');
      }
      if (!db.objectStoreNames.contains('assets')) {
        db.createObjectStore('assets', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.onerror = () => reject(t.error);
    t.oncomplete = () => resolve(req && req.result);
  });
}

export const uid = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/* ───────────── boards ───────────── */

export const getBoard  = (id)    => tx('boards', 'readonly',  (s) => s.get(id));
export const putBoard  = (board) => tx('boards', 'readwrite', (s) => s.put(board));
export const delBoard  = (id)    => tx('boards', 'readwrite', (s) => s.delete(id));

export async function listBoards() {
  const all = await tx('boards', 'readonly', (s) => s.getAll());
  return (all || [])
    .map(({ id, name, updated, created, items }) => ({
      id, name, updated, created, count: items ? items.length : 0,
    }))
    .sort((a, b) => b.updated - a.updated);
}

export function newBoard(name = 'Untitled board') {
  const now = Date.now();
  return {
    id: uid(), name, items: [], bg: 'grid',
    view: { x: 0, y: 0, scale: 1 },
    created: now, updated: now,
  };
}

export const lastBoardId = ()   => localStorage.getItem(LAST_KEY);
export const setLastBoardId = (id) => localStorage.setItem(LAST_KEY, id);

/* ───────────── image assets ───────────── */

export const putAsset = (id, blob) => tx('assets', 'readwrite', (s) => s.put({ id, blob }));
export const delAsset = (id)       => tx('assets', 'readwrite', (s) => s.delete(id));

export async function getAsset(id) {
  const rec = await tx('assets', 'readonly', (s) => s.get(id));
  return rec && rec.blob;
}

/** Drop asset blobs no board references any more. */
export async function pruneAssets() {
  const boards = await tx('boards', 'readonly', (s) => s.getAll());
  const live = new Set();
  for (const b of boards || [])
    for (const it of b.items || [])
      if (it.assetId) live.add(it.assetId);

  const keys = await tx('assets', 'readonly', (s) => s.getAllKeys());
  for (const k of keys || []) if (!live.has(k)) await delAsset(k);
}

/* ───────────── autosave ───────────── */

/** Debounced writer. `onState` reports 'saving' | 'saved' | 'error' for the UI. */
export function createAutosave(onState, delay = 800) {
  let timer = null;
  let pending = null;
  let inflight = false;

  const flush = async () => {
    if (!pending || inflight) return;
    const board = pending;
    pending = null;
    inflight = true;
    onState('saving');
    try {
      await putBoard(board);
      onState('saved', board.updated);
    } catch (err) {
      console.error('autosave failed', err);
      onState('error');
    } finally {
      inflight = false;
      if (pending) flush();
    }
  };

  return {
    queue(board) {
      pending = { ...board, updated: Date.now() };
      clearTimeout(timer);
      timer = setTimeout(flush, delay);
    },
    async now(board) {
      if (board) pending = { ...board, updated: Date.now() };
      clearTimeout(timer);
      await flush();
    },
    get dirty() { return pending !== null; },
  };
}
