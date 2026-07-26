# Deferred Features

Things intentionally postponed from the first version of the **Claude Chat** note
feature, to keep v1 simple. Add to this list as new "later" ideas come up.

## Claude Chat — postponed

- **Model picker** — v1 hardcodes `claude-sonnet-4-6` (constant `CHAT_MODEL` in
  `main.js`). Later: a dropdown in the chat header to choose between models
  (e.g. Opus 4.8 / Sonnet 4.6 / Haiku 4.5) per conversation. Swapping the
  constant is the only change needed to change the single model today.
- **In-app API-key settings UI** — v1 reads the key from `claude-config.json`
  in the workspace folder (`{ "apiKey": "sk-ant-..." }`). Later: a settings
  field in the titlebar/modal to paste and persist the key without editing a
  file by hand.
- **Chat persistence to disk** — v1 keeps conversations in memory only, keyed by
  stackId; they're lost when the app closes. Later: persist each note's chat
  (history + frozen snapshot) to e.g. `<id>.chat.json` and reload on open.

## Done in v1 (for reference)

- Streaming responses (token-by-token) with a Stop button.
- Markdown rendering of replies (`marked` + `DOMPurify`).
- LaTeX math rendering in chat replies (`KaTeX` via `marked-katex-extension`):
  `$inline$` and `$$display$$`.
- Live-preview note editor (CodeMirror 6 + KaTeX) in the File-view left pane
  AND the right-sidebar block editor: math + `*italic*` / `**bold**` /
  `***bold italic***` + horizontal rules (`***` single, `===` double) render
  inline, reverting to raw markdown where the cursor sits. Vendored bundle
  `note-editor.bundle.js`, rebuilt with `npm run build:editor`.
- Adaptive-thinking toggle in the chat header.
- Per-note conversations; note "frozen" on first question after a Clear.

## Done in v2 — Note Project Distinction Update

- Second file type: **note files** (`<id>.note.json` + `<id>.md`), flat and
  separate from the project-stack hierarchy.
- Left sidebar split 50/50 into PROJECT STACKS + NOTES, each with a search box
  (project search matches root names; notes match note names) and create button.
- Note view = split File view with no flowchart; right-pane tabs **META DATA**
  (graph + tags + references + summary) and **CLAUDE CHAT**.
- References: autocomplete over notes + project stacks, `[N]` labels, ×-delete,
  drag-to-reorder, click-to-open (saves current file first). Static node-link
  graph of incoming/outgoing references.
- Tags as `#Tag` chips (inert for now).
- Bugfixes: right-pane header shows the active tab's name; auto-save the open
  file on window close; Ctrl+C/X/V/A fixed (flowchart no longer hijacks copy
  inside CodeMirror, plus a native Edit-menu accelerator).

## Done in v3 — Quality of Life

- **Right-click rename** for stacks and notes in the left sidebar. Renames the
  files on disk (new slug) and updates every referrer: child `parentId`s, the
  parent flowchart's block `stackId`/label + subprocess markers, note
  `references`, registries, navStack, and the in-memory chat key.
- **Backlinks** — auto-generated read-only "Referenced by" section in META DATA.
- **Secondary note body** — notes have Primary/Secondary top tabs backed by
  `<id>.md` + `<id>.detail.md`; shared right pane; chat locks the active body at
  conversation start and shows a focus banner.
- **Response-length slider** — 5 stops (Very concise … Very detailed); middle
  sends no instruction.
- Bugfixes: stale stack highlight cleared when opening a note; titlebar project
  pill removed; streaming now reveals smoothly with live markdown/LaTeX.

## Done in v4 — Note Flowchart V1

- **Freeform flowchart per note** — a third right-pane tab (META DATA ·
  CLAUDE CHAT · **FLOWCHART**) backed by a new `NoteFlowChart` engine
  (`note-flowchart.js`). The `<id>.flow.json` file isn't created until you click
  **Initialize flowchart**.
- **Text blocks** — double-click to edit, single-click select/drag, resize
  handles, auto-grow downward while typing. **Image blocks** — Ctrl+V pastes a
  system-clipboard image; resize via handles. Both copy/paste.
- **Bounded workspace** — numeric W×H in the toolbar (default 1000×700);
  shrinking auto-compacts out-of-bounds blocks inward.
- **Edges** — select a block, shift-click another → an edge between the two
  nearest sides, frozen at creation. Toolbar toggles for curved/straight and
  directional-arrow affect only the next edge.
- **Group select** (rubber-band + Ctrl+A), group move/cut/copy/paste, undo
  (Ctrl+Z) / redo (Ctrl+Y), and the same nav as project flowcharts
  (scroll / shift-scroll / ctrl-scroll-zoom-on-cursor).
- **Image storage is hybrid** — images ≤256KB embed as base64 inline in
  `flow.json`; larger ones spill to `<id>.<imgid>.png` sidecars (migrated on
  note rename, removed on note delete).

## Done in v5 — Bugfixes & layout

- **Tab-bar tools** — the right pane's tab bar now has three zones: tab name
  (left), the current tab's tools (centre third), tab buttons (right). The
  flowchart toolbar and the chat controls (Thinking / length / Clear) moved
  into the centre third instead of stacking a second bar above the content.
- **Flowchart toolbar trimmed** — image-paste button removed (Ctrl+V only),
  undo/redo buttons and the shortcut-hint text removed, **Text** → **+**. The
  edge toggles are icon-only and swap between two visual states (curved↔straight
  line icon, plain-line↔arrow icon) with no highlight or text label.
- **Edge geometry** — endpoints now use each block's *rendered* size, so they
  sit on the exact centre of the side (fixes the parent-gap / child-tuck).
- **Background click** now commits an open text edit and clears the selection;
  **Backspace** deletes the selected block(s)/image(s).
- **Boundary = view limit** — the workspace boundary also bounds panning and
  zoom-out (can't scroll past it or zoom out past fitting it). The out-of-bounds
  dotted backdrop is now the only background; the boundary is just a dashed
  outline over it.

## Done — Note session restore

- Closing the app now remembers the **open note** (vs stack) and restores it on
  next launch in its saved view: **body** (Primary/Secondary), **right-pane tab**
  (META/CHAT/FLOWCHART), and the **pane maximize** state. The flowchart's pan/zoom
  is saved to `flow.json` on close even when no blocks changed, so it restores too.
  `.session.json` gained `openType`, `currentNoteId`, `noteView {body,tab}`, `max`.

## Done in v5.1 — Flowchart patch

- **Edge alignment fix** — endpoints are now derived from each block's real
  on-screen rect (getBoundingClientRect) inverted through the scene transform,
  so they land exactly on the side centres regardless of border/box-sizing.
- **Zones** — translucent coloured background rectangles (colour swatch +
  □+ add-zone button). Behind the flow items; body is click-through, edges are
  draggable/selectable, handles resize, Delete removes. Stored in `flow.json`
  (`zones: [{id,x,y,w,h,color}]`) and included in undo/redo + compaction.

## Done in v5.2 — Table block + LaTeX in blocks

- **Table block** — new flow block type (table toolbar button). Starts as one
  one-line cell. Right-click a cell: *Add row below* / *Add column right* (grow
  the whole table) / *Split cell* (split that cell into two columns; recursive).
  All cell/row/column boundaries are drag-adjustable (Word-style). Cells never
  wrap and render LaTeX/markdown (raw while editing). Model:
  `block.table = { r:[rowWeights], c:[colWeights], cells:[[cellNode]] }`, where a
  cellNode is a leaf `{t}` or a column-split `{c:[weights], k:[cellNode]}`.
  Deep-cloned for undo; serialized in `flow.json`.
- **LaTeX in text blocks** — the regular text block now renders LaTeX/markdown
  when idle and shows raw source while editing (via the shared `renderText`).

## Done in v5.3 — Edge clipping fix + paste-at-cursor

- **Edges "missing" root cause** — the `<svg>` layer had no explicit size, so it
  defaulted to a 300×150 viewport and clipped any edge segment beyond it (an
  edge showed only as a short stub from the parent). Fixed in `_renderEdges` by
  pinning the SVG to the workspace each render: `viewBox="0 0 W H"` +
  width/height attributes + CSS width/height. Endpoint math now measures blocks
  directly against the SVG element's rect (`_blockSceneRect`).
- **Paste at cursor** — image paste and internal block paste now drop at the
  pointer position (tracked in scene coords) instead of a fixed offset / centre.
- **Edge endpoint gap** — switched endpoint measurement to the block's layout
  offsets (`offsetLeft/Top/Width/Height`), which map 1:1 to the SVG `viewBox`
  with no zoom/sub-pixel division, removing the small residual gap.
- **Table rows fixed** — table rows are now always equal fractions of the block
  height (row dividers removed); only columns and split sub-cells resize.

## Note-flowchart follow-ups (postponed)

- **Table cell merge / vertical split** — only column-splitting and whole-table
  row/column add are supported; merging cells and splitting a cell into *rows*
  were not requested and are deferred.

- **Zones in copy/paste & group select** — zones are *not* part of Ctrl+C/Ctrl+V
  or rubber-band group selection (only blocks are). Single-zone select/move/
  resize/delete is supported; multi-zone ops were deferred.

- **Orphaned image sidecars** — deleting an image *block* (vs the whole note)
  leaves its `.png` sidecar on disk so undo can restore it; these are only
  garbage-collected when the note itself is renamed/deleted. A sweep of
  unreferenced `<id>.*.png` files could be added later.
- **Image aspect ratio** — resize handles scale images freely (can distort);
  a shift-to-constrain or corner-only proportional resize was deferred.
- **Free-floating beyond the boundary** — blocks are hard-clamped inside the
  workspace; there's no "expand to fit" or infinite canvas mode.
- **Listener lifecycle** — each note's flow instance keeps its document
  keydown/paste listeners for the session (guarded by an `active` flag). Fine
  for normal use; a `destroy()` on workspace switch could tidy this.

## Note-feature follow-ups (still postponed)

- **Tag features** — tags are stored and editable but do nothing yet (no filter,
  no tag index, no click-to-search). Reserved for a future update.
- **Force-directed graph** — the META DATA graph is a static node-link diagram;
  a physics/draggable Obsidian-style graph was deferred.
- **Summary live-preview** — the summary is a plain textarea, not the
  CodeMirror live-preview editor.
- **Open/switch workspace after startup** — with the titlebar project dropdown
  removed, choosing a *different* workspace folder is only offered from the
  empty state (i.e. effectively at first launch). Add a small affordance later
  if switching workspaces mid-session is needed.

## Possible follow-ups noticed during build

- **Background-stream UX** — if you switch notes while a reply is streaming, the
  stream keeps running and its text lands in the stored conversation, but you
  won't see it live until you return to that note. Fine for v1; could add an
  indicator later.
- **Draft text on tab switch** — unsent input is preserved per note, but
  selection/scroll state in the message list is not. Low priority.
