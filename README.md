# Inkspace

A pressure-sensitive infinite whiteboard for pen tablets, built to run as a
static site on GitHub Pages. No build step, no dependencies, no server.

Your work is saved automatically in the browser and can be exported to a
`.board` file you can reopen on any machine.

---

## Deploy to GitHub Pages

```bash
cd /Users/pritam04mandal/Documents/whiteboard
git init -b main
git add -A
git commit -m "Inkspace whiteboard"
git remote add origin git@github.com:<you>/<repo>.git
git push -u origin main
```

Then in the repo: **Settings → Pages → Build and deployment → Source: GitHub
Actions**. The included workflow (`.github/workflows/deploy.yml`) publishes the
repository as-is on every push to `main`.

The site lives at `https://<you>.github.io/<repo>/`. Every path in the project
is relative, so it works from a repo subpath without configuration.

## Run it locally

```bash
python3 -m http.server 8000
# → http://localhost:8000
```

A plain `file://` open will not work — ES modules and the service worker both
need a real origin.

---

## Using a pen tablet

Plug the tablet in and draw. The status readout in the top bar switches to
`pen · pressure` the first time it sees a stylus, and then shows live pressure
while you hover.

| Behaviour | How it works |
|---|---|
| **Pressure → width** | Harder press, thicker line. The **Pressure** slider sets how much of the width range pressure controls — 0% is a constant-width pen, 100% swings from a hairline to the full size. |
| **Palm rejection** | On by default (the hand icon in the top bar). Once a stylus has been seen, fingers pan and zoom instead of drawing, so you can rest your hand on the tablet. |
| **Stylus eraser end** | Flip the pen over to erase; it reverts to your previous tool when you lift. The barrel button does the same while held. |
| **Full sample rate** | Tablets report far faster than the browser fires events. Inkspace reads the coalesced sample stream, so fast arcs come out smooth rather than faceted. |
| **Mouse and trackpad** | No pressure hardware, so width is derived from stroke speed instead — fast strokes thin out, slow ones sit heavy. |

Smoothing is adaptive: strong when you move slowly (killing nib jitter), weak
when you sweep fast (keeping the line responsive). Turn it off in the properties
panel for a raw, exact trace.

## Tools

Pen · highlighter · eraser · select & move · line · arrow · rectangle · ellipse ·
text · image · pan.

Everything is stored as vectors, so strokes stay sharp at any zoom, the eraser
removes whole strokes cleanly, and the SVG export is genuinely editable in
Illustrator, Figma, or Inkscape.

Press <kbd>?</kbd> for the full shortcut list.

| | |
|---|---|
| Tools | <kbd>P</kbd> <kbd>H</kbd> <kbd>E</kbd> <kbd>V</kbd> <kbd>L</kbd> <kbd>A</kbd> <kbd>R</kbd> <kbd>O</kbd> <kbd>T</kbd> <kbd>I</kbd> |
| Pan | Hold <kbd>Space</kbd>, middle-drag, right-drag, or two fingers |
| Zoom | <kbd>⌘</kbd>+scroll, pinch, or <kbd>+</kbd> <kbd>−</kbd> <kbd>0</kbd>; <kbd>⇧1</kbd> fits everything |
| Undo / redo | <kbd>⌘Z</kbd> / <kbd>⇧⌘Z</kbd> |
| Save a file | <kbd>⌘S</kbd> downloads a `.board`; <kbd>⌘O</kbd> opens one |
| Size | <kbd>[</kbd> <kbd>]</kbd> |

## Saving and resuming

Three layers, deliberately:

1. **Autosave** — every change is written to IndexedDB in this browser about a
   second after you stop drawing. Close the tab and reopen it and you are back
   where you left off, viewport included. The **Boards** drawer (<kbd>M</kbd>)
   holds as many boards as you like.
2. **Export** — <kbd>⌘E</kbd> gives you a `.board` file (complete and editable),
   a PNG at 2× (with or without background), or an SVG.
3. **Import** — drop a `.board` file anywhere on the canvas, or use **Open
   file**. It lands in your local library fully editable, images included.

Autosave is per-browser, so treat the `.board` export as the thing you keep:
it is the only copy that moves between machines, survives clearing site data,
and can go into Drive, Dropbox, or a git repo.

Images can be pasted from the clipboard, dropped on the canvas, or placed with
the image tool; they travel inside the `.board` file.

## Offline

The service worker caches the app shell, so once loaded it opens with no
network and can be installed as a standalone app. Your boards were never on a
server to begin with — everything stays in your browser.

---

## Project layout

```
index.html        app shell
styles.css        tokens, light/dark themes, layout
src/board.js      scene model, renderer, viewport, undo history
src/stroke.js     pressure curves, smoothing, variable-width geometry
src/tools.js      tool behaviours + the pointer/gesture controller
src/store.js      IndexedDB boards and image assets, autosave
src/export.js     PNG / SVG / .board serialisation and parsing
src/ui.js         wiring: toolbar, panels, shortcuts, file I/O
sw.js             offline cache
```

Bump `CACHE` in `sw.js` when you deploy changes, or returning visitors will
keep the old cached assets.

## Not included yet

Direct **Google Drive** upload. A static site has no server to hold an OAuth
secret, so Drive would need a Google Cloud OAuth client ID that you create once
and the app stores in your browser. The groundwork is in place — `export.js`
already produces exactly the blobs an upload would send — but for now, saving
means exporting a `.board` file.
