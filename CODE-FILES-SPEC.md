# Code Files — Design Specification

Status: **ALL PHASES BUILT (1–5).** Awaiting GUI testing. This is the full
development tree for the "code files" addition: a code-IDE file type, a local
runner, a Jupyter-style note block, and a transclusion system, woven into the
existing notes / stacks / flowchart / chat / git infrastructure.

Decisions already locked with the user:
- Build approach: **write this full spec first**, then build in phases.
- Languages to start: **Python + JavaScript** (both confirmed on PATH — Python 3.13, Node).
- Plots: **auto-capture matplotlib figures + display image files** the code writes. *(both shipped)*
- Terminal: **Option A — `child_process` + piped stdin.** Option B (`node-pty` +
  `xterm.js`) proved un-buildable in this environment (native module vs. spaces
  in the project path + winpty build failure); we pivoted to Option A behind the
  same IPC surface (§2/§6). REPL/ANSI-colour are the only features deferred.

---

## 1. Goals (the whole vision, restated)

1. A new **code file** type that lives in the workspace beside notes and stacks.
2. Opens in the split view: **left** = an IDE editor (syntax highlighting,
   minimap, palette theme); **right** = Claude **Chat** + **Meta** (tags,
   references, summary — identical to a note) + a **language selector**.
3. A **Code Companion** right-pane tab: top half = plot/visual, bottom half =
   terminal (stdout / stderr / stdin), with a **draggable divider**.
4. Optional **flowchart** tab (same engine as notes).
5. **Run code** directly in the app.
6. **GitHub push** that writes a file with the correct extension.
7. A **Jupyter-style IDE block inside notes**: a shortcut drops in a runnable
   code cell; it gets its own Code Companion tab in the note's right window;
   self-contained functions can carry a **default set of test cases** run locally.
8. Code files appear in a **third left-sidebar section** (sidebar split into
   thirds), have **tags + internal/external references**, and are **referenceable**.
9. A **markdown-key transclusion system**: a note IDE block gets a unique key;
   a Push button snapshots its contents into secondary storage; typing that key
   in a code file renders the pushed code **read-only inline**, repositionable by
   adding/removing lines around it but not editable.

---

## 2. Terminal: simple runner vs full PTY (decision needed)

This is the one open technical fork. Both run the user's code locally via the
main process; the difference is how the program's I/O is wired.

### Option A — Simple runner (`child_process` + piped stdin)  ·  *recommended*
- Spawn `python -u <file>` / `node <file>`, stream `stdout`/`stderr` back to the
  terminal panel; an input line in the panel writes to the child's `stdin`.
- `-u` (and Node's default line-buffering) makes `print()` stream live.
- **Covers:** print output, `input()` prompts, test-case runs, long-running
  scripts, matplotlib/plot capture, exit codes, Stop/kill.
- **No native dependencies** — pure built-in `child_process`. Nothing to compile.

### Option B — Full PTY (`node-pty`)
- A real pseudo-terminal: the program believes it's a TTY.
- **Gains over A:**
  - True **interactive REPLs** (`python -i`, the Node REPL) and **TUI/curses**
    apps (menus, `getpass`, progress bars that redraw).
  - **ANSI colour** from tools (e.g. coloured `pytest` output), cursor control.
  - Unbuffered output "for free" (no `-u` needed) and natural prompt timing.
- **Costs:**
  - `node-pty` is a **native module** → needs C++ build tools + `electron-rebuild`
    against Electron's ABI. On Windows this is the single most common Electron
    build-pain point; it also complicates packaging/distribution.
  - Heavier; we'd want an ANSI terminal renderer (e.g. `xterm.js`) to do it justice.

### Decision: **Option B (PTY).** *(chosen by user)*
We build the full pseudo-terminal first: `node-pty` for the process, `xterm.js`
for the terminal renderer. This gives true interactivity (REPLs, `input()`
prompts in real time, TUI apps), ANSI colour, and unbuffered output natively.

**Prerequisite (one-time, see §13.1):** `node-pty` is a native module and must be
compiled against Electron's ABI. On this Windows box that means installing C++
build tools (Visual Studio Build Tools, "Desktop development with C++") and
running `electron-rebuild`/`@electron/rebuild` after `npm install` — or using
`node-pty`'s prebuilt binaries if they match the Electron version. Phase 2 starts
by getting this toolchain green; if it proves troublesome we fall back to the
simpler `child_process` runner (Option A) without changing the rest of the design,
since both sit behind one IPC surface (§6).

---

## 3. Data model & persistence

Mirrors the note model so the existing meta/reference machinery is reused.

### Files on disk (in the workspace)
- `<id>.code.json` — metadata sidecar.
- `<id>.<ext>` — the source (e.g. `<id>.py`, `<id>.js`).
- `<id>.flow.json` — optional flowchart (same as notes), created on first use.

`<id>.code.json`:
```json
{
  "id": "fizzbuzz-a1b2",
  "type": "code",
  "name": "FizzBuzz",
  "language": "python",
  "ext": "py",
  "tags": [],
  "references": [],
  "links": [],
  "summary": "",
  "pinned": false,
  "tests": []
}
```

### In-memory
- `codeRegistry[id] = { id, name, language, ext, filePath, srcPath, flowPath, tags, references, links, summary, pinned, tests }`.
- Loaded by a new `list-code` IPC (lists `*.code.json`), exactly like `loadNotes()`.

### Secondary storage (transclusion, §10)
- `<workspace>/.codeblocks.json` — `{ [blockId]: { code, language, sourceNoteId, updatedAt } }`.
  The push-snapshot of each note IDE block, by key.

### Language registry (single source of truth, shared renderer+main)
```
LANGUAGES = {
  python:     { ext:'py', label:'Python',     run:['python','-u'], comment:'#',  cmLang:'python',     plots:true  },
  javascript: { ext:'js', label:'JavaScript', run:['node'],        comment:'//', cmLang:'javascript', plots:false },
}
```
Adding a language later = one entry + its CodeMirror language package.

---

## 4. Left sidebar — split into thirds

- The "Notes workspace" rail sidebar (`#left-sidebar`) currently splits 50/50
  (Project Stacks / Notes). Add a third section: **CODE FILES**, same card style,
  list, search box, "+ New Code File" button.
- Layout becomes three stacked, independently-scrolling sections (flex 1 each, or
  resizable). New CSS for the three-way split; reuse `.note-card`-style rows.
- New-file flow: name + **language picker** → writes `<id>.code.json` + an empty
  (or templated) `<id>.<ext>`; opens it.

---

## 5. Code file view

### Left pane — IDE editor (new CodeMirror mode)
The markdown editor (`NoteEditor.create`) is live-preview; code needs a different
configuration. Extend the bundle to also export **`CodeEditor.create(host, src,
language, onChange, opts)`** with:
- The language's grammar: `@codemirror/lang-python`, `@codemirror/lang-javascript`
  (new deps; bundled via esbuild). Switching the language selector swaps the
  language extension (re-create or `Compartment.reconfigure`).
- **Syntax highlighting** via `@codemirror/language` `HighlightStyle` mapped to
  the app palette (keywords `#E9C02B`-family, strings, comments `#6b6457`,
  numbers, functions, etc. — defined once, dark theme).
- `lineNumbers()` gutter, bracket matching, indentation, code keymap
  (`indentWithTab`), the existing dark theme tokens.
- **Minimap**: reuse the existing canvas minimap (`mmDraw`, already text-based and
  language-agnostic) — wire `leftEditorActive()` to include code files.
- The `^^^` collapsible-section feature is note-specific (`opts.folding`); code
  uses standard code folding instead (optional, later).

### Right pane — tabs (mirrors notes, plus code-specific)
Reuse the `sfv-rtab-*` tab framework. For a code file, show:
- **Meta** — identical to a note (tags, references, referenced-by, external links,
  summary). The meta editors already exist; point them at `codeRegistry`.
- **Claude Chat** — identical to the note chat, with the code file as the snapshot
  context instead of a note body.
- **Code Companion** (§7) — the run/plot/terminal tab.
- **Flowchart** — reuse `renderSfvFlow` (note flowchart engine) for code files.
- **Reference** — the read-only linked-file viewer, already generic.
- **Language selector** — a small dropdown in the pane header (or Meta), updates
  `codeRegistry[id].language` + the source file extension (rename on disk) + the
  editor grammar + the runner.

### Header file actions
- **Run / Stop**, **PDF** (optional — code→PDF is niche; can skip), **GitHub Push**.
- Run/Stop live in the file-view toolbar like the relocated PDF/Push buttons.

---

## 6. Code execution (the runner)

Main-process module, **PTY backend (`node-pty`)** behind one IPC surface (so a
`child_process` fallback can drop in later unchanged):

- `code-run-start { reqId, language, srcPath | code, runDir, cols, rows }`
  - Resolve `LANGUAGES[language]`. Write `code` to a temp file if not running a
    saved path. `cwd` = a per-run directory (workspace, or a temp run dir that
    also holds captured plots).
  - `pty.spawn(cmd, args, { name:'xterm-color', cols, rows, cwd, env })`. Because
    it's a real TTY, output is unbuffered and `input()` prompts appear live — no
    `-u` tricks needed.
  - **Python plot capture**: still don't exec the user file directly — exec a tiny
    bootstrap that forces `matplotlib.use('Agg')`, monkeypatches `plt.show()` and
    an `atexit` hook to `savefig` every open figure into `PLOT_DIR`, emitting a
    sentinel `\x00PLOT:<path>\x00` per figure.
  - **Image files**: after the run (and live, via a lightweight watch of `runDir`),
    surface any new `.png/.jpg/.svg` as plot-panel images too.
  - The PTY emits one combined data stream → `code-run-output { reqId, data }`
    (raw, with ANSI). The main process splices out `\x00PLOT:…\x00` sentinels and
    routes them to `code-run-plot { reqId, path }`; everything else goes to the
    terminal verbatim for `xterm.js` to render (colours, cursor moves, prompts).
- `code-run-input  { reqId, data }`  → `pty.write(data)` (keystrokes, not just lines).
- `code-run-resize { reqId, cols, rows }` → `pty.resize(cols, rows)` (terminal fit).
- `code-run-done { reqId, exitCode }`  ·  `code-run-error { reqId, message }`.
- `code-run-abort { reqId }` → `pty.kill()` (process tree).
- Concurrency: one run per file (Run disabled / becomes Stop while running),
  keyed by reqId like the chat/loop streams.
- **Safety note:** this executes arbitrary local code with the user's privileges —
  acceptable (it's the user's own IDE), but documented; no sandbox in v1.

---

## 7. Code Companion tab

Right-pane tab, vertically split with a **draggable divider** (reuse the
`sfv-divider` drag pattern, vertical variant):
- **Top — Plot/visual panel:** shows captured figures / image files; multiple
  figures = a strip or carousel; click to enlarge; empty state otherwise.
- **Bottom — Terminal:** an **`xterm.js`** instance (themed to the app palette).
  PTY data is written straight to it (full ANSI colour, cursor control, live
  prompts); keystrokes go to `code-run-input`; resize → `code-run-resize` via the
  xterm `fit` addon. A Run/Stop control and an exit-code line frame it.
- State (divider ratio, last output) persists per file like other tab state.
- *New deps:* `xterm`, `@xterm/addon-fit` (bundled into the renderer build).

---

## 8. GitHub push for code files

Reuse the existing push dialog (`openGithubPushDialog` + `currentFileTarget`):
- `currentFileTarget` returns the code file's `srcPath` and a default filename =
  `slug(name).<ext>`. No markdown transform; push the raw source (+ no images).
- Everything else (repo picker, folder browser, new-repo public/private, single
  clean commit) is unchanged.

---

## 9. Note IDE blocks (Jupyter-style) — Phase 4

A runnable code cell embedded in a note.

- **Insertion:** a shortcut (Settings → Shortcuts) inserts a fenced block tagged
  with a language and a stable block id, e.g.:
  ````
  ```run python #id=blk-7f3a
  def add(a, b):
      return a + b
  ```
  ````
- **Rendering (live-preview editor):** the editor recognises a ` ```run <lang> `
  fence and decorates the block with a small **Run** affordance (gutter/margin
  button) and a status line; the code stays editable as normal text.
- **Execution + companion:** running a block opens/updates a **Code Companion tab
  in the note's right window keyed to that block id** (output + plots there), via
  the same runner (§6). Multiple blocks → a small block picker in that tab.
- **Test cases for self-contained functions:** a block may declare cases, e.g. a
  companion-window form or a sibling fence:
  ````
  ```tests #id=blk-7f3a
  add(2,3) == 5
  add(-1,1) == 0
  ```
  ````
  Run-tests executes the function block + asserts each case locally, showing
  pass/fail per case in the companion tab.
- Open design points: exact fence syntax; whether blocks in one note share a
  namespace/imports; how state carries between blocks (independent runs in v1).

---

## 10. Transclusion / markdown-key system — Phase 5 (most novel)

Goal: write a code block once in a note, **include** it read-only inside a larger
code file, and keep it updated via an explicit push.

- **Key generation:** every note IDE block has a stable id; the note companion
  window shows its **markdown key**, e.g. `{{code:blk-7f3a}}` (final delimiter TBD).
- **Push:** a **Push** button snapshots the block's current source into
  `<workspace>/.codeblocks.json` under that id (`{ code, language, sourceNoteId,
  updatedAt }`). Nothing transcludes until pushed (explicit, like the GitHub flow).
- **Use in a code file:** type the key on its own line in a code file. When the
  file is open, the editor replaces that key line with the **pushed code rendered
  read-only inline** — visually part of the larger file, but a CM-decorated,
  non-editable region (greyed/locked background, a subtle "from blk-7f3a" tag and
  a refresh control). The surrounding code is fully editable; the included block
  can be **moved up/down only by adding/removing lines around its key**, never
  edited in place.
- **Running a code file with keys:** before execution, expand each key to its
  stored code (assemble the real file), run that. Errors map back with care
  (line-offset mapping for diagnostics — an open problem to detail).
- **Updates:** re-pushing the note block updates `.codeblocks.json`; open code
  files re-render the new content (a refresh control or auto on focus).
- Open design points: delimiter syntax that won't collide with real code/strings;
  exactly how CM renders a read-only multi-line include (block widget vs locked
  text range); cycle/cross-reference rules; what happens to a key whose block was
  deleted; line-number/diagnostic mapping when running.

---

## 11. References, tags, referenceability

- Code files reuse the note meta system: `tags`, `references` (internal — to
  notes/stacks/code — and external URLs), `summary`.
- Wire `codeRegistry` into the shared resolvers: the reference search/picker,
  `refTargets`, backlinks ("Referenced by"), the Reference tab, and rename/delete
  re-link logic — so code files can reference and be referenced like notes.

---

## 12. Build phases (proposed order)

1. **Phase 1 — File type + IDE editor. ✅ DONE.** `codeRegistry` + persistence +
   `list-code`; thirds sidebar + CODE FILES section + new-file (with language)
   flow; the split view with `CodeEditor` (highlighting, minimap, theme, line
   numbers); right tabs Meta + Chat + Language selector; references/tags; GitHub push.
2. **Phase 2 — Run + Code Companion. ✅ DONE (Option A).** Runner IPC, terminal
   panel, stdin, Stop, 30s timeout; matplotlib capture + image-file capture; the
   split companion tab.
3. **Phase 3 — Flowchart tab. ✅ DONE.** `renderSfvFlow`/`initFlow`/`saveFlow`
   generalised to `metaEntry`; flow tab shown for code files; maximize refit fixed.
4. **Phase 4 — Note IDE blocks. ✅ DONE.** ` ```run <lang> #id= ` fence with a Run
   (+ Tests) affordance in the editor; a per-note Code Companion tab with a block
   picker keyed by block id; `tests #id=` fences → generated PASS/FAIL assertions.
   Insert-cell shortcut (default `Ctrl+Alt+R`).
5. **Phase 5 — Transclusion. ✅ DONE.** `.codeblocks.json` store; a **Push** button
   on each note cell snapshots it + copies its `{{code:blk-xxxx}}` key; typing that
   key on its own line in a code file renders the pushed code read-only inline;
   keys expand to their stored code at run time.

Each phase is independently shippable and testable.

---

## 13. Decisions — RESOLVED (locked defaults)

- **JS plots:** image-files-only in v1; richer JS visuals later.
- **Run cwd:** the workspace folder; plots captured to a temp dir.
- **PDF export for code files:** skipped (niche).
- **Note-block fence:** ` ```run <lang> #id=blk-xxxx `; **transclusion key:** `{{code:blk-xxxx}}`.
- **Thirds sidebar:** draggable section splits, default equal thirds.
- **Run limits:** Stop always; default 30s wall-clock timeout (configurable).

### Prerequisite / risk (unchanged)

1. **(Prerequisite, not a decision) Native build for `node-pty`** — Option B is
   chosen (§2). Before Phase 2 ships we must get `node-pty` compiling against
   Electron: install VS Build Tools ("Desktop development with C++"), then
   `@electron/rebuild` after install (or rely on matching prebuilt binaries).
   This is the main risk in the plan; the fallback is the Option A runner behind
   the same IPC. *(blocks Phase 2 only — Phase 1 is unaffected.)*
2. **Plot panel for JavaScript** — Python gets matplotlib; JS has no native plots.
   v1: JS can still display image files it writes; richer JS visuals (canvas/HTML)
   deferred. OK?
3. **Run working directory** — workspace folder, or a per-file/per-run temp dir?
   (Affects relative file paths in user code and where plots land.)
4. **PDF export for code files** — skip (niche), or keep for parity?
5. **Note IDE block fence syntax** (§9) and **transclusion key delimiter** (§10) —
   final spellings, chosen to avoid collisions with real code.
6. **Three-way sidebar sizing** — equal thirds vs draggable section splits.
7. **Sandbox/limits** — v1 runs code unrestricted with a Stop button; add
   timeouts/resource caps? (recommend a simple wall-clock timeout + Stop.)

---

*End of spec. Review §2 and §13 first — those gate the build.*
