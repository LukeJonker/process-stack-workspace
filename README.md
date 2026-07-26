# Process Stack Workspace

A modular project development workspace built with Electron.

## Setup

```bash
npm install
npm start
```

## Launching without a terminal (Windows)

You don't need to open a terminal each time:

- **`Launch Process Stack.vbs`** — double-click to start the app with no console
  window (it runs the bundled Electron directly). You can make a shortcut to
  this and pin it.
- **`Add to Taskbar.cmd`** — run this **once**. It generates an app icon
  (`app-icon.ico`) and puts a **Process Stack Workspace** shortcut on your
  Desktop, then opens Explorer with it selected. Drag that shortcut onto the
  taskbar (or right-click → *Show more options* → *Pin to taskbar*). From then
  on, click the taskbar icon to launch the app.

(The shortcut targets `wscript.exe` running the `.vbs`, which is why it can be
pinned and stays windowless. Both rely on `npm install` having been run.)

## Files

| File | Purpose |
|------|---------|
| `main.js` | Electron main process — window, file I/O IPC |
| `index.html` | App shell — titlebar, sidebars, canvas area |
| `flowchart.js` | Project-stack canvas engine — drag, connect, zoom, rubber-band select |
| `note-flowchart.js` | Note flowchart engine — freeform text/image blocks, bounded workspace |
| `app.js` | Orchestrator — workspace, stack registry, editor, navigation |
| `style.css` | All styling |

## Concepts

### Process Stack File Pair
Every node in the hierarchy is a **Process Stack** — a pair of files:
- `<id>.stack.json` — canvas data (blocks, connections, metadata)
- `<id>.md` — the human-readable file with editable sections + read-only subprocess embeds

### Block Types
- **Process Stack block** — drills into its own child stack. Double-click or use the → button.
- **Basic block** — atomic step (read file, update variable, etc.). Selecting it shows the parent stack's editor.

### Navigation
- Breadcrumb at the top tracks your position in the hierarchy
- Click any breadcrumb item to navigate back up
- The stack tree in the left sidebar shows the full hierarchy; click any node to jump directly

### Editor (right panel)
- **View** tab: rendered sections — editable textareas for Section 1 (description/I/O/constraints), read-only subprocess embeds for each child process block
- **Raw** tab: the raw markdown, fully editable. Toggle back to View to re-render.
- Subprocess embeds use the marker syntax: `<!-- SUBPROCESS: <id> -->…<!-- /SUBPROCESS -->`

### Keyboard Shortcuts
| Key | Action |
|-----|--------|
| `Del` / `Backspace` | Delete selected blocks |
| `Esc` | Deselect all |
| `+` / `=` | Zoom in |
| `-` | Zoom out |
| `0` | Fit to view |
| Alt + drag | Pan canvas |
| Middle-mouse drag | Pan canvas |
| Scroll wheel | Zoom |

### File Storage
All data lives as plain files in the workspace folder you choose. The `.md` files are human-readable and can be edited or read by external programs at any time.

### Claude Chat (right panel, 3rd tab)
In **File view**, the note's right panel has a third tab (chat-bubble icon) next to Cards and Tree: a Claude chat scoped to the current note.

- **Setup:** put a file named `claude-config.json` in your workspace folder containing your Anthropic API key:
  ```json
  { "apiKey": "sk-ant-..." }
  ```
  (Copy `claude-config.example.json` and paste your key.) The key is read by the main process only and never exposed to the page.
- **How it works:** your first question after a **Clear** snapshots the note as it currently is (including unsaved edits in the editor). That snapshot is sent as cached context with every question in the conversation until you Clear again, which re-snapshots on the next question. For note files this locks in whichever body (Primary/Secondary) is active at that moment; a small banner reminds you which one Claude is focused on.
- Conversations are per-note and in-memory (cleared when the app closes).
- **Thinking** toggle enables adaptive thinking; **Stop** aborts a streaming reply.
- **Response-length slider** — far left = very concise … middle = standard (no instruction) … far right = very detailed. The directive is appended after the cached note so changing it doesn't bust the cache.
- Replies stream with a smooth typewriter reveal and render markdown + LaTeX **live** as they arrive (KaTeX, `$inline$` and `$$display$$`).
- Model is currently `claude-sonnet-4-6` (see `DEFERRED.md` for planned options).

### Note files (vs. project files)
The workspace now holds **two file types**:

- **Project files** — the original Process Stacks (`<id>.stack.json` + `<id>.md`): a flowchart plus its note, with the **Flowchart** and **File** top tabs.
- **Note files** — flat standalone notes with two bodies under one name: `<id>.md` (**Primary**, concise overview) and `<id>.detail.md` (**Secondary**, rough work / extra detail), plus a `<id>.note.json` metadata sidecar. The top tabs are **Primary** / **Secondary** (mirroring Flowchart/File); switching swaps the left editor body while the right pane stays put.

The **left sidebar is split 50/50**: PROJECT STACKS (top) and NOTES (bottom), each with its own search box (project search matches root-stack names; notes match note names) and create button (`New Root Stack` / `New Note`). **Right-click** any stack or note to **Rename** or **Delete** it. Renaming renames the files on disk and updates all referrers.

A note's right pane has two tabs instead of Cards/Tree/Chat:

- **META DATA** (leftmost, default):
  - **Graph** — a node-link diagram with this note centered, the files it references (outgoing) and the notes that reference it (incoming), each clickable to open.
  - **Tags** — `#Tag` chips (add with Enter, × to remove). Inert for now; reserved for future features.
  - **References** — type to search all notes + project stacks, Enter confirms the top suggestion (or click one). Each reference gets a `[N]` label; rows can be reordered by drag and removed with ×. Clicking a reference saves the current file, then opens the target.
  - **Referenced by** — an auto-generated, read-only backlinks list of every note that references this file; clickable.
  - **Summary** — a plain auto-saving high-level summary.
- **CLAUDE CHAT** — the same per-note Claude chat as project files.
- **FLOWCHART** — a freeform diagram scoped to this note (see below).

The right-pane header shows the name of the active tab (`FILE CARDS VIEW`, `HIERARCHY TREE`, `CLAUDE CHAT`, `META DATA`, `FLOWCHART`).

### Note flowchart (right panel, 3rd tab)
Each note can carry a freeform flowchart, distinct from the project-stack flowcharts. It's lazily created — the **FLOWCHART** tab shows an **Initialize flowchart** button until you click it, which writes `<id>.flow.json`. One flowchart per note, shared across the Primary/Secondary bodies.

The flowchart's tools live in the **centre third of the tab bar** (see "Tab-bar tools" below), not in a second stacked toolbar.

- **Text blocks** — the **+** tool adds one. Double-click to edit, single-click to select/drag, drag the handles on the selected block to resize; the block auto-grows downward as you type past its height. Text accepts **LaTeX/markdown** — it renders (KaTeX) when idle and shows the raw source while you're editing.
- **Table blocks** — the table tool adds a block that starts as a single one-line cell. **Double-click** a cell to edit it (cells accept LaTeX and never wrap), **right-click** for *Add row below* / *Add column right* (these grow the whole table) / *Split cell* (divides just that cell into two columns; split again to nest) / *Highlight* (toggles a yellow background tint on the cell so it stands out). **Rows are always equal fractions of the table height** (not resizable); drag a **column** or **sub-cell** boundary to resize widths. Drag the block itself to move, its corner handles to resize the whole table.
- **Image blocks** — paste a system-clipboard image with **Ctrl+V**. Resize via handles. Images ≤256KB embed inline in `flow.json`; larger ones are written as `<id>.<imgid>.png` sidecars beside it (migrated when the note is renamed, deleted with the note).
- **Zones** — press the **□+** button to drop a translucent coloured rectangle (a default colour) at the centre of the view; use it to group/annotate regions. Zones sit *behind* the blocks and edges. Their body is click-through (so blocks on top stay usable) — click a zone's **edge** to select it and reveal its resize skeleton, drag an edge to move it, and Delete/Backspace to remove it. **Right-click** a zone's edge for the region menu: change its **colour**, type a **label** (shown bottom-left in large bold Roboto Condensed, coloured like the region but much more opaque), use **− / +** to size the label, and adjust **label opacity** and **region opacity**.
- **Edges** — select a block, then **shift-click** another to connect them; the edge attaches at the two nearest sides and is frozen there. Two icon toggles control the *next* edge only — the **shape** toggle swaps between a curved-line and straight-line icon, and the **arrow** toggle between a plain line and an arrow — so a single chart can mix styles. Hover an edge and click the × to delete it.
- **Bounded workspace** — set the canvas size with the **W × H** number inputs (default 1000×700). Shrinking a dimension auto-compacts any block that would fall outside back inward. The boundary also bounds the view: you can't pan past its edges or zoom out past the point where the whole thing fits.
- **Group ops** — rubber-band drag or **Ctrl+A** to select all; move/cut/copy/paste as a group. **Backspace** or **Delete** removes the selection. **Ctrl+Z** undo, **Ctrl+Y** redo. Navigation matches the project flowcharts: scroll to pan vertically, shift+scroll horizontally, ctrl+scroll to zoom on the cursor. Clicking empty space commits any open text edit and clears the selection.

Changes autosave (debounced) and flush on tab switch, note switch, and app close.

### Tab-bar tools (right pane)
Each pane's header has a **maximize toggle** (the chevron button): expand the left (note) pane or the right pane to the full width, hiding the other (which keeps its header). Toggling one releases the other; both off is the normal split.

The right pane's tab bar is split into three zones: the **active tab's name** on the far left, the **tools for that tab in the centre third**, and the **tab buttons** on the far right. Switching tabs swaps the centre tools:

- **FLOWCHART** — add-text, add-table, add-zone, the two edge toggles, the W×H size inputs, and a zoom readout.
- **CLAUDE CHAT** — the Thinking toggle, the response-length slider, and Clear (moved here from a stacked bar above the messages).
- **META DATA** / cards / tree — no tools.

Note metadata lives in `<id>.note.json`; the prose stays clean `<id>.md` / `<id>.detail.md` files.

Root-stack access/creation lives entirely in the left sidebar now (the old titlebar project dropdown was removed); the breadcrumb shows where you are.

### Live-preview note editor
The note editors are **CodeMirror live-preview editors** — used both in **File view** (left pane) and in the **right sidebar** block editor. As you type:

- LaTeX renders inline — `$inline$` and `$$display$$` (centered).
- `*italic*`, `**bold**`, and `***bold italic***` render with their `*` markers hidden.
- A line that is only `***` becomes a full-width horizontal rule; a line that is only `===` becomes a double rule.

The moment your cursor enters a span (equation or emphasis), it reverts to raw markdown so you can edit it; move the cursor out and it re-renders. This mirrors Obsidian's Live Preview.

The editor is a vendored bundle (`note-editor.bundle.js`) built from `note-editor/src.js` (CodeMirror 6 + the KaTeX global). If you change the source, rebuild it with:

```bash
npm run build:editor
```

KaTeX is loaded from the CDN (`katex.min.js` / `katex.min.css`), so the editor needs that available at runtime.
