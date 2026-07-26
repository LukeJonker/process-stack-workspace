/* ============================================================
   NOTE EDITOR — CodeMirror 6 with live LaTeX preview.

   Behaves like Obsidian's Live Preview: the document stays plain
   editable markdown, but $inline$ and $$display$$ spans are
   replaced by rendered KaTeX UNLESS the selection is inside that
   span (then the raw code is shown so you can edit it).

   Bundled to ../note-editor.bundle.js via esbuild (see
   package.json "build:editor"). KaTeX is taken from the global
   window.katex (already loaded from the CDN) so it isn't bundled
   twice. Exposes window.NoteEditor = { create }.
============================================================ */
import { EditorState, StateField, StateEffect, Compartment, RangeSetBuilder } from '@codemirror/state';
import { EditorView, Decoration, ViewPlugin, WidgetType, keymap, drawSelection,
         lineNumbers, highlightActiveLine, highlightActiveLineGutter } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { codeFolding, foldService, foldEffect, unfoldEffect, foldedRanges,
         HighlightStyle, syntaxHighlighting, syntaxTree, indentOnInput, bracketMatching } from '@codemirror/language';
import { tags as hlt } from '@lezer/highlight';
import { python } from '@codemirror/lang-python';
import { javascript } from '@codemirror/lang-javascript';
import { search, searchKeymap, highlightSelectionMatches,
         SearchQuery, setSearchQuery, getSearchQuery,
         findNext, findPrevious, replaceNext, replaceAll, closeSearchPanel } from '@codemirror/search';

/* ── Rendered-math widget ── */
class MathWidget extends WidgetType {
  constructor(latex, display) { super(); this.latex = latex; this.display = display; }
  eq(other) { return other.latex === this.latex && other.display === this.display; }
  toDOM() {
    const el = document.createElement(this.display ? 'div' : 'span');
    el.className = 'cm-math' + (this.display ? ' cm-math-display' : ' cm-math-inline');
    try {
      if (window.katex) {
        el.innerHTML = window.katex.renderToString(this.latex, {
          displayMode: this.display, throwOnError: false, output: 'html',
        });
      } else {
        el.textContent = this.latex;
      }
    } catch (e) {
      el.textContent = (this.display ? '$$' : '$') + this.latex + (this.display ? '$$' : '$');
      el.classList.add('cm-math-error');
    }
    return el;
  }
  ignoreEvent() { return false; }
}

/* ── Horizontal-rule widget (a whole line of *** or ===) ──
   An optional '^' / '_' prefix pins the rule to the top / bottom of the row
   (default: vertically centred). */
class HrWidget extends WidgetType {
  constructor(double, align) { super(); this.double = double; this.align = align || ''; }
  eq(other) { return other.double === this.double && other.align === this.align; }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-hr' + (this.double ? ' cm-hr-double' : '') + (this.align ? ' cm-hr-' + this.align : '');
    const line = document.createElement('span');
    line.className = 'cm-hr-line';
    el.appendChild(line);
    return el;
  }
  ignoreEvent() { return false; }
}

// Whole-line rule: optional ^ (top) / _ (bottom) prefix, then *** or ===.
// A standalone '__' prefix has no "below the text" to speak of — treat as bottom.
const HR_RE = /^(\^|__|_)?(\*{3,}|={3,})$/;
const hrAlign = (c) => c === '^' ? 'top' : c === '__' ? 'below' : c === '_' ? 'bottom' : '';

// ATX headings: 1–6 leading '#' then a space, like Obsidian.
const HEADING_RE = /^(#{1,6})\s+/;
// A heading's trailing rule marker: '### Title ===' or '### Title ***'. Prefixes:
// ^ pins the fill-the-row divider to the top of the text row, _ to the bottom,
// and __ drops it onto its own row BELOW the title, spanning the full width.
const HEAD_RULE_RE = /\s(\^|__|_)?(\*{3,}|={3,})\s*$/;

/* Trailing heading rule: grows to fill the row after the title (the heading
   line is laid out as flex — see .cm-h-ruled). */
class HeadRuleWidget extends WidgetType {
  constructor(double, align) { super(); this.double = double; this.align = align || ''; }
  eq(other) { return other.double === this.double && other.align === this.align; }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-h-rule' + (this.double ? ' cm-hr-double' : '') + (this.align ? ' cm-hr-' + this.align : '');
    const line = document.createElement('span');
    line.className = 'cm-hr-line';
    el.appendChild(line);
    return el;
  }
  ignoreEvent() { return false; }
}

/* ── Runnable code cells (Jupyter-style) ─────────────────────
   A fenced block whose info string is `run <lang> #id=blk-xxxx`
   becomes a runnable cell: it keeps a styled background and gets a
   Run affordance in the right margin. A sibling `tests #id=blk-xxxx`
   fence supplies assertions that can be run against the cell. The
   cell text stays fully editable — nothing is replaced. */
const RUN_FENCE_RE  = /^```run\s+([A-Za-z][\w+-]*)\s*(?:#id=(\S+))?\s*$/;
const TEST_FENCE_RE = /^```tests\s*(?:#id=(\S+))?\s*$/;
const FENCE_CLOSE_RE = /^```\s*$/;

// Find runnable cells and test fences in the document. Returns
// { cells:[{open,close,lang,id,code}], tests:Map(id→{open,close,code}) }.
function computeRunCells(doc) {
  const cells = [], tests = new Map();
  let i = 1;
  while (i <= doc.lines) {
    const text = doc.line(i).text;
    const rm = RUN_FENCE_RE.exec(text), tm = TEST_FENCE_RE.exec(text);
    if (rm || tm) {
      // Scan for the closing fence.
      let j = i + 1;
      while (j <= doc.lines && !FENCE_CLOSE_RE.test(doc.line(j).text)) j++;
      const close = j <= doc.lines ? j : doc.lines;
      const bodyLines = [];
      for (let k = i + 1; k < close; k++) bodyLines.push(doc.line(k).text);
      const code = bodyLines.join('\n');
      if (rm) cells.push({ open: i, close, lang: (rm[1] || 'python').toLowerCase(), id: rm[2] || ('line' + i), code });
      else    tests.set(tm[1] || ('line' + i), { open: i, close, code });
      i = close + 1;
    } else i++;
  }
  return { cells, tests };
}

/* ── Images ──────────────────────────────────────────────────
   Stored as standard markdown whose URL carries a display spec in a
   fragment:  ![alt](file#img:WIDTH:ALIGN:MODE)
     WIDTH = pixels (0 = natural)   ALIGN = left|center|right
     MODE  = break (block) | inline (floats; text on the same line wraps)
   Pasting an image writes the file and inserts this markdown. The widget
   is drag-resizable and has a right-click menu for mode + alignment. */
const IMG_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;

function parseImg(url) {
  const h = url.indexOf('#img:');
  if (h < 0) return null;
  const file = url.slice(0, h);
  const p = url.slice(h + 5).split(':');
  const width = parseInt(p[0], 10) || 0;
  const align = (p[1] === 'left' || p[1] === 'right') ? p[1] : 'center';
  const mode  = p[2] === 'inline' ? 'inline' : 'break';
  let opacity = parseInt(p[3], 10);
  if (isNaN(opacity)) opacity = 100;
  opacity = Math.max(10, Math.min(100, opacity));
  return { file, width, align, mode, opacity };
}
function buildImgUrl(s) { return `${s.file}#img:${s.width || 0}:${s.align}:${s.mode}:${s.opacity == null ? 100 : s.opacity}`; }

function posAtDOMSafe(view, dom) { try { return view.posAtDOM(dom); } catch { return null; } }

// Find the image markdown token covering (or nearest to) a document position.
// Exact containment wins — with images back to back the ±1 tolerance used to
// grab the PREVIOUS image (B starts one past A's end), so resizing B patched A.
function findImgToken(state, pos) {
  const line = state.doc.lineAt(pos);
  let m; const toks = [];
  IMG_RE.lastIndex = 0;
  while ((m = IMG_RE.exec(line.text)) !== null) {
    const spec = parseImg(m[2]); if (!spec) continue;
    const from = line.from + m.index, to = from + m[0].length;
    spec.alt = m[1];
    toks.push({ from, to, spec });
  }
  if (!toks.length) return null;
  return toks.find(t => pos >= t.from && pos < t.to)
      || toks.find(t => pos >= t.from - 1 && pos <= t.to + 1)
      || toks[0];
}
function patchImg(view, pos, patch) {
  const tok = findImgToken(view.state, pos); if (!tok) return;
  const s = { ...tok.spec, ...patch };
  view.dispatch({ changes: { from: tok.from, to: tok.to, insert: `![${s.alt || ''}](${buildImgUrl(s)})` } });
  view.focus();
}
function removeImg(view, pos) {
  const tok = findImgToken(view.state, pos); if (!tok) return;
  view.dispatch({ changes: { from: tok.from, to: tok.to, insert: '' } });
  view.focus();
}

/* Right-click menu for an image. */
function closeImgMenu() {
  const m = document.getElementById('cm-img-menu'); if (m) m.remove();
  document.removeEventListener('mousedown', _imgMenuDocDown, true);
}
function _imgMenuDocDown(e) {
  const m = document.getElementById('cm-img-menu');
  if (m && !m.contains(e.target)) closeImgMenu();
}
function showImgMenu(x, y, view, pos, imgEl) {
  closeImgMenu();
  const tok = findImgToken(view.state, pos); if (!tok) return;
  const spec = tok.spec;
  const menu = document.createElement('div'); menu.id = 'cm-img-menu'; menu.className = 'cm-img-menu';
  const item = (label, active, fn) => {
    const it = document.createElement('div');
    it.className = 'cm-img-menu-item' + (active ? ' active' : '');
    it.textContent = label;
    it.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); fn(); closeImgMenu(); });
    menu.appendChild(it);
  };
  const sep = () => { const s = document.createElement('div'); s.className = 'cm-img-menu-sep'; menu.appendChild(s); };
  item('Break text',         spec.mode === 'break',  () => patchImg(view, pos, { mode: 'break' }));
  item('Inline (wrap text)', spec.mode === 'inline', () => patchImg(view, pos, { mode: 'inline' }));
  sep();
  item('Align left',   spec.align === 'left',   () => patchImg(view, pos, { align: 'left' }));
  item('Align center', spec.align === 'center', () => patchImg(view, pos, { align: 'center' }));
  item('Align right',  spec.align === 'right',  () => patchImg(view, pos, { align: 'right' }));
  sep();

  // Figure label (stored as the image's markdown alt; rendered as a caption).
  const lrow = document.createElement('div'); lrow.className = 'cm-img-menu-label';
  const llab = document.createElement('span'); llab.className = 'cm-img-menu-oplabel'; llab.textContent = 'Label';
  const linput = document.createElement('input');
  linput.type = 'text'; linput.className = 'cm-img-menu-input';
  linput.placeholder = 'Figure caption…'; linput.spellcheck = false;
  linput.value = spec.alt || '';
  const commitLabel = () => patchImg(view, pos, { alt: linput.value.replace(/[\]\n]/g, '').trim() });
  linput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); commitLabel(); closeImgMenu(); }
    else if (e.key === 'Escape') { closeImgMenu(); }
  });
  linput.addEventListener('change', commitLabel);
  lrow.appendChild(llab); lrow.appendChild(linput);
  menu.appendChild(lrow);
  sep();

  // Opacity slider — live-previews on the image, commits to the markdown on release.
  const row = document.createElement('div'); row.className = 'cm-img-menu-opacity';
  const lab = document.createElement('span'); lab.className = 'cm-img-menu-oplabel'; lab.textContent = 'Opacity';
  const slider = document.createElement('input');
  slider.type = 'range'; slider.min = '10'; slider.max = '100'; slider.step = '5';
  slider.value = String(spec.opacity == null ? 100 : spec.opacity);
  slider.className = 'cm-img-menu-slider';
  const val = document.createElement('span'); val.className = 'cm-img-menu-opval'; val.textContent = slider.value + '%';
  slider.addEventListener('input', () => {
    val.textContent = slider.value + '%';
    if (imgEl) imgEl.style.opacity = (parseInt(slider.value, 10) / 100);
  });
  slider.addEventListener('change', () => patchImg(view, pos, { opacity: parseInt(slider.value, 10) }));
  row.appendChild(lab); row.appendChild(slider); row.appendChild(val);
  menu.appendChild(row);
  sep();
  item('Remove image', false, () => removeImg(view, pos));
  document.body.appendChild(menu);
  menu.style.left = Math.min(x, window.innerWidth  - menu.offsetWidth  - 8) + 'px';
  menu.style.top  = Math.min(y, window.innerHeight - menu.offsetHeight - 8) + 'px';
  setTimeout(() => document.addEventListener('mousedown', _imgMenuDocDown, true), 0);
}

class ImageWidget extends WidgetType {
  constructor(spec, opts, row) { super(); this.spec = spec; this.opts = opts; this.row = !!row; }
  eq(o) {
    const a = this.spec, b = o.spec;
    return a.file === b.file && a.width === b.width && a.align === b.align && a.mode === b.mode && a.opacity === b.opacity && a.alt === b.alt && this.row === o.row;
  }
  ignoreEvent() { return true; }   // our own handlers manage drag + menu
  toDOM(view) {
    const { file, width, align, mode, alt, opacity } = this.spec;
    const wrap = document.createElement('span');
    wrap.className = `cm-img cm-img-${mode} cm-img-${align}` + (this.row ? ' cm-img-row' : '');
    const frame = document.createElement('span'); frame.className = 'cm-img-frame';
    const img = document.createElement('img'); img.className = 'cm-img-el';
    img.alt = alt || '';
    img.src = this.opts.imageURL ? this.opts.imageURL(file) : file;
    if (width) img.style.width = width + 'px';
    img.style.opacity = ((opacity == null ? 100 : opacity) / 100);
    img.addEventListener('dragstart', e => e.preventDefault());
    const handle = document.createElement('span'); handle.className = 'cm-img-handle'; handle.title = 'Drag to resize';
    frame.appendChild(img); frame.appendChild(handle); wrap.appendChild(frame);
    if (alt && alt.trim()) {
      const cap = document.createElement('span'); cap.className = 'cm-img-caption'; cap.textContent = alt;
      wrap.appendChild(cap);
    }

    handle.addEventListener('mousedown', (e) => {
      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, startW = img.offsetWidth;
      const content = wrap.closest('.cm-content');
      const maxW = (content ? content.clientWidth : 800) - 8;
      let newW = startW;
      const move = (ev) => { newW = Math.max(40, Math.min(maxW, startW + (ev.clientX - startX))); img.style.width = newW + 'px'; };
      const up = () => {
        document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up);
        const pos = posAtDOMSafe(view, wrap);
        if (pos != null) patchImg(view, pos, { width: Math.round(newW) });
      };
      document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
    });

    wrap.addEventListener('contextmenu', (e) => {
      e.preventDefault(); e.stopPropagation();
      const pos = posAtDOMSafe(view, wrap);
      if (pos != null) showImgMenu(e.clientX, e.clientY, view, pos, img);
    });
    return wrap;
  }
}

/* ── Token scanning ──
   Math: $$display$$ (matched first) and $inline$. Inline math requires
   no whitespace just inside the delimiters, avoiding prose like
   "$5 and $10".
   Emphasis: ***bold italic***, **bold**, *italic* — longest marker
   first. Opening markers must hug non-space on the inside, closing
   markers likewise. Math spans are masked before the scan, so emphasis
   can wrap an equation and '*' inside math never acts as a delimiter.
   Outside math the inner text may not contain '*', which keeps the
   common cases robust without trying to parse nested emphasis.       */
const MATH_RE = /\$\$([\s\S]+?)\$\$|\$(?!\s)((?:\\.|[^$\\\n])*?)(?<!\s)\$/g;
const EM_RE   = /\*\*\*(?!\s)([^*\n]+?)(?<!\s)\*\*\*|\*\*(?!\s)([^*\n]+?)(?<!\s)\*\*|\*(?!\s)([^*\n]+?)(?<!\s)\*/g;
// Inline question: ?text? on one line, no whitespace just inside the markers.
// The ?/?? guards keep ??? fold-delimiter lines and ?? runs from matching.
const Q_RE    = /(?<!\?)\?(?![\s?])([^?\n]+?)(?<!\s)\?(?!\?)/g;
// Math-workspace category label: !content!_{a|d|o} (assumption/definition/observation).
// Content may span lines and hold text and/or $…$ / $$…$$ equations.
const LABEL_RE = /!([\s\S]+?)!_\{([ado])\}/g;

function overlapsAny(from, to, list) {
  return list.some(t => from < t.to && t.from < to);
}

// Category badge shown after a !…!_{a|d|o} label (Assumption/Definition/Observation).
class LabelBadge extends WidgetType {
  constructor(cat) { super(); this.cat = cat; }
  eq(o) { return o.cat === this.cat; }
  toDOM() {
    const s = document.createElement('sup');
    s.className = 'cm-mlabel-badge cm-mlabel-badge-' + this.cat;
    s.textContent = ({ a: 'A', d: 'D', o: 'O' })[this.cat] || this.cat;
    return s;
  }
  ignoreEvent() { return true; }
}

function findTokens(text, labels) {
  const math = [];
  MATH_RE.lastIndex = 0;
  let m;
  while ((m = MATH_RE.exec(text)) !== null) {
    if (m[1] !== undefined) math.push({ from: m.index, to: m.index + m[0].length, type: 'math', latex: m[1], display: true });
    else                    math.push({ from: m.index, to: m.index + m[0].length, type: 'math', latex: m[2], display: false });
  }

  // Mask math spans (keeping newlines) so the emphasis scan sees each equation
  // as one opaque non-space chunk: '*' inside math can't open/close emphasis,
  // and a delimiter pair can match across an equation.
  let masked = text;
  for (const t of math) masked = masked.slice(0, t.from) + masked.slice(t.from, t.to).replace(/[^\n]/g, '\x00') + masked.slice(t.to);

  const tokens = math.slice();
  EM_RE.lastIndex = 0;
  let e;
  while ((e = EM_RE.exec(masked)) !== null) {
    let marker, cls;
    if      (e[1] !== undefined) { marker = 3; cls = 'cm-strong-em'; }
    else if (e[2] !== undefined) { marker = 2; cls = 'cm-strong'; }
    else                         { marker = 1; cls = 'cm-em'; }
    tokens.push({ from: e.index, to: e.index + e[0].length, type: 'em', marker, cls });
  }
  // Inline questions reuse the emphasis render path (style inner, hide markers).
  Q_RE.lastIndex = 0;
  let q;
  while ((q = Q_RE.exec(masked)) !== null) {
    tokens.push({ from: q.index, to: q.index + q[0].length, type: 'em', marker: 1, cls: 'cm-q' });
  }
  // Math-workspace category labels: !content!_{a|d|o}. The markers get hidden and
  // a category badge added; the inner $…$ (if any) still renders as its own token.
  if (labels) {
    LABEL_RE.lastIndex = 0;
    let l;
    while ((l = LABEL_RE.exec(text)) !== null) {
      tokens.push({ from: l.index, to: l.index + l[0].length, type: 'label', cat: l[2],
                    contentFrom: l.index + 1, contentTo: l.index + l[0].length - 5, hasMath: l[1].includes('$') });
    }
  }
  return tokens;
}

/* ── Collapsible sections (^^^ delimiters) ───────────────────────
   A line that is only a run of 3+ carets opens/closes a foldable region.
   Same caret-count delimiters pair up (1st opens, 2nd closes); use a
   different count to nest, e.g.
       ^^^ Overview
       …
       ^^^^ Detail
       …
       ^^^^
       ^^^
   The opening line's trailing text is the section title (the only thing
   shown when the section is collapsed). Folding is enabled per-editor via
   opts.folding so the small sidebar editors stay plain. */
// A fold delimiter line: 3+ of a single marker char, either '^' (plain
// dropdown) or '?' (question block — collapses to a [?] badge and its contents
// are surfaced as a questions list in the note's Meta tab).
const FOLD_DELIM_RE = /^(\s*)((?:\^{3,})|(?:\?{3,}))(.*)$/;
function foldDelimAt(text) {
  const m = FOLD_DELIM_RE.exec(text);
  if (!m) return null;
  return { indent: m[1].length, count: m[2].length, char: m[2][0], title: m[3].replace(/^\s+/, '') };
}
function computeFoldRegions(doc) {
  const stack = [], regions = [], byOpenLine = new Map();
  for (let i = 1; i <= doc.lines; i++) {
    const d = foldDelimAt(doc.line(i).text); if (!d) continue;
    const top = stack[stack.length - 1];
    if (top && top.count === d.count && top.char === d.char) {
      stack.pop();
      const reg = { openLine: top.line, closeLine: i, count: d.count, char: d.char, title: top.title };
      regions.push(reg); byOpenLine.set(top.line, reg);
    } else {
      stack.push({ count: d.count, char: d.char, title: d.title, line: i });
    }
  }
  return { regions, byOpenLine, closeLines: new Set(regions.map(r => r.closeLine)) };
}
const foldRegionsField = StateField.define({
  create: (state) => computeFoldRegions(state.doc),
  update: (val, tr) => tr.docChanged ? computeFoldRegions(tr.state.doc) : val,
});

// "No-cursor" state: raw markdown is only revealed at the selection while the
// editor is focused. Unfocused → everything renders (the state a note opens in,
// and the one you return to by clicking outside the editor).
const setEditorFocused = StateEffect.define();
const editorFocusedField = StateField.define({
  create: () => false,
  update(val, tr) { for (const e of tr.effects) if (e.is(setEditorFocused)) val = e.value; return val; },
});
const NO_SELECTION = { ranges: [] };   // used in place of the real selection when unfocused
// Tell CodeMirror's folder what to hide for an opening-delimiter line: from the
// end of the opening line through the end of the matching close line (so the
// content and the close delimiter collapse, leaving just the dimmed title).
const sectionFoldService = foldService.of((state, lineStart) => {
  const reg = state.field(foldRegionsField, false); if (!reg) return null;
  const r = reg.byOpenLine.get(state.doc.lineAt(lineStart).number); if (!r) return null;
  return { from: state.doc.line(r.openLine).to, to: state.doc.line(r.closeLine).to };
});
function isRegionFolded(state, openLine) {
  let folded = false;
  try { foldedRanges(state).between(openLine.to, openLine.to, (from) => { if (from === openLine.to) folded = true; }); } catch {}
  return folded;
}
function toggleRegionFold(view, region) {
  const open = view.state.doc.line(region.openLine), close = view.state.doc.line(region.closeLine);
  const range = { from: open.to, to: close.to };
  const headPos = open.from;
  // Pin the header line to its current on-screen position so the toggle never
  // bounces the view: only the content below the header should move.
  const before = view.coordsAtPos(headPos);
  view.dispatch({ effects: (isRegionFolded(view.state, open) ? unfoldEffect : foldEffect).of(range) });
  if (before) {
    view.requestMeasure({
      read: () => view.coordsAtPos(headPos),
      write: (after) => {
        if (after) {
          const delta = after.top - before.top;
          if (Math.abs(delta) > 0.5) view.scrollDOM.scrollTop += delta;
        }
      },
    });
  }
}
// The hover-only arrow rendered in the left margin of an opening line.
class FoldArrow extends WidgetType {
  constructor(open, region) { super(); this.open = open; this.region = region; }
  eq(o) { return o.open === this.open && o.region.openLine === this.region.openLine && o.region.closeLine === this.region.closeLine; }
  toDOM(view) {
    const el = document.createElement('span');
    el.className = 'cm-foldarrow';
    el.textContent = this.open ? '▾' : '▸';
    el.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); toggleRegionFold(view, this.region); });
    return el;
  }
  ignoreEvent() { return false; }
}
// Faint rule shown in place of a closing delimiter's carets (when expanded).
class FoldRuleWidget extends WidgetType {
  eq() { return true; }
  toDOM() { const el = document.createElement('span'); el.className = 'cm-fold-rule'; return el; }
  ignoreEvent() { return true; }
}
// Compact [?] badge shown for a COLLAPSED question (???) block. Click expands it.
class QuestionBadge extends WidgetType {
  constructor(region) { super(); this.region = region; }
  eq(o) { return o.region.openLine === this.region.openLine && o.region.closeLine === this.region.closeLine && o.region.title === this.region.title; }
  toDOM(view) {
    const el = document.createElement('span');
    el.className = 'cm-qbadge';
    el.textContent = '[?]';
    if (this.region.title) el.title = this.region.title;
    el.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); toggleRegionFold(view, this.region); });
    return el;
  }
  ignoreEvent() { return false; }
}
// [?] in the right margin of an EXPANDED question block's opening line. Click collapses it.
class QuestionCollapse extends WidgetType {
  constructor(region) { super(); this.region = region; }
  eq(o) { return o.region.openLine === this.region.openLine && o.region.closeLine === this.region.closeLine; }
  toDOM(view) {
    const el = document.createElement('span');
    el.className = 'cm-qcollapse';
    el.textContent = '[?]';
    el.title = 'Collapse question';
    el.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); toggleRegionFold(view, this.region); });
    return el;
  }
  ignoreEvent() { return false; }
}

// Run affordance rendered at the end of a `run` fence's opening line.
class RunCellWidget extends WidgetType {
  constructor(cell, hasTests, opts) { super(); this.cell = cell; this.hasTests = hasTests; this.opts = opts; }
  eq(o) { return o.cell.id === this.cell.id && o.cell.lang === this.cell.lang && o.cell.code === this.cell.code && o.hasTests === this.hasTests; }
  toDOM() {
    const wrap = document.createElement('span');
    wrap.className = 'cm-runcell-tools';
    const run = document.createElement('button');
    run.className = 'cm-runcell-btn'; run.type = 'button';
    run.innerHTML = '<span class="cm-runcell-ico">▶</span> Run';
    run.title = 'Run this code cell';
    run.addEventListener('mousedown', e => {
      e.preventDefault(); e.stopPropagation();
      if (this.opts.onRunBlock) this.opts.onRunBlock({ id: this.cell.id, lang: this.cell.lang, code: this.cell.code });
    });
    wrap.appendChild(run);
    if (this.hasTests && this.opts.onRunTests) {
      const t = document.createElement('button');
      t.className = 'cm-runcell-btn cm-runcell-btn-tests'; t.type = 'button';
      t.innerHTML = '<span class="cm-runcell-ico">✓</span> Tests';
      t.title = 'Run the test cases for this cell';
      t.addEventListener('mousedown', e => {
        e.preventDefault(); e.stopPropagation();
        this.opts.onRunTests({ id: this.cell.id, lang: this.cell.lang, code: this.cell.code });
      });
      wrap.appendChild(t);
    }
    if (this.opts.onPushBlock) {
      const p = document.createElement('button');
      p.className = 'cm-runcell-btn cm-runcell-btn-push'; p.type = 'button';
      p.innerHTML = '<span class="cm-runcell-ico">⇪</span> Push';
      p.title = 'Snapshot this cell for transclusion — copies its {{code:…}} key';
      p.addEventListener('mousedown', e => {
        e.preventDefault(); e.stopPropagation();
        this.opts.onPushBlock({ id: this.cell.id, lang: this.cell.lang, code: this.cell.code });
      });
      wrap.appendChild(p);
    }
    const tag = document.createElement('span');
    tag.className = 'cm-runcell-tag'; tag.textContent = this.cell.lang;
    wrap.appendChild(tag);
    return wrap;
  }
  ignoreEvent() { return false; }
}

function buildDecorations(state, opts) {
  // Only reveal raw markdown at the caret/selection while the editor is focused;
  // unfocused ("no-cursor" state) renders everything.
  const sel = state.field(editorFocusedField, false) ? state.selection : NO_SELECTION;
  const ranges = [];
  const imgRanges = [];

  // Runnable code cells: styled background + a Run affordance. Only enabled when
  // the host wired run callbacks (file-view note editor), so sidebar editors stay
  // plain. Nothing in the cell text is replaced — it stays editable.
  if (opts.onRunBlock) {
    const { cells, tests } = computeRunCells(state.doc);
    for (const cell of cells) {
      for (let ln = cell.open; ln <= cell.close; ln++) {
        const line = state.doc.line(ln);
        const cls = ln === cell.open ? 'cm-runcell cm-runcell-open'
                  : ln === cell.close ? 'cm-runcell cm-runcell-close'
                  : 'cm-runcell cm-runcell-body';
        ranges.push(Decoration.line({ class: cls }).range(line.from));
      }
      const openLine = state.doc.line(cell.open);
      ranges.push(Decoration.widget({ widget: new RunCellWidget(cell, tests.has(cell.id), opts), side: 1 }).range(openLine.to));
    }
  }

  // Images: render markdown-with-#img-fragment as a widget (resizable, alignable).
  for (let i = 1; i <= state.doc.lines; i++) {
    const line = state.doc.line(i);
    IMG_RE.lastIndex = 0;
    let im;
    const found = [];
    while ((im = IMG_RE.exec(line.text)) !== null) {
      const spec = parseImg(im[2]); if (!spec) continue;
      spec.alt = im[1];
      const from = line.from + im.index, to = from + im[0].length;
      found.push({ spec, from, to, raw: im[0] });
    }
    if (!found.length) continue;
    // Two or more break+center images on one line with nothing but whitespace
    // between them → a row: side-by-side inline-blocks that wrap when width
    // runs out, with the GROUP centred as one unit (via the line class).
    const others = found.reduce((t, f) => t.replace(f.raw, ''), line.text).trim();
    const row = found.length > 1 && !others
      && found.every(f => f.spec.mode === 'break' && f.spec.align === 'center');
    if (row) ranges.push(Decoration.line({ class: 'cm-img-row-line' }).range(line.from));
    for (const f of found) {
      // Reveal the raw markdown while the cursor/selection is on it (so it can
      // be edited or deleted); otherwise render the image widget.
      if (sel.ranges.some(r => r.from <= f.to && r.to >= f.from)) continue;
      imgRanges.push({ from: f.from, to: f.to });
      ranges.push(Decoration.replace({ widget: new ImageWidget(f.spec, opts, row) }).range(f.from, f.to));
    }
  }

  // Block-level horizontal rules: a line that is only *** (single) or === (double).
  // Shown as a rule unless the cursor is on that line.
  for (let i = 1; i <= state.doc.lines; i++) {
    const line = state.doc.line(i);
    const trimmed = line.text.trim();
    const hr = HR_RE.exec(trimmed);
    if (!hr) continue;
    const onLine = sel.ranges.some(r => r.from <= line.to && r.to >= line.from);
    if (onLine) continue;
    ranges.push(Decoration.replace({ widget: new HrWidget(hr[2][0] === '=', hrAlign(hr[1])) }).range(line.from, line.to));
  }

  // Headings: '#'…'######' + space size the whole line. The markers are dimmed
  // while the cursor is on the line and hidden otherwise (Obsidian-style).
  for (let i = 1; i <= state.doc.lines; i++) {
    const line = state.doc.line(i);
    const hm = HEADING_RE.exec(line.text);
    if (!hm) continue;
    const level = hm[1].length;
    const markerEnd = line.from + hm[0].length;     // end of "### "
    const onLine = sel.ranges.some(r => r.from <= line.to && r.to >= line.from);
    // Trailing rule ('### Title ===' / '***'): divider fills the rest of the row
    // ('below' renders as its own full-width row instead — no flex line needed).
    const tr = HEAD_RULE_RE.exec(line.text.slice(hm[0].length));
    const trAlign = tr ? hrAlign(tr[1]) : '';
    const ruleCls = !tr || onLine ? '' : trAlign === 'below' ? ' cm-h-belowruled' : ' cm-h-ruled';
    ranges.push(Decoration.line({ class: 'cm-h cm-h' + level + ruleCls }).range(line.from));
    if (onLine) ranges.push(Decoration.mark({ class: 'cm-h-mark' }).range(line.from, markerEnd));
    else {
      ranges.push(Decoration.replace({}).range(line.from, markerEnd));
      if (tr) ranges.push(Decoration.replace({ widget: new HeadRuleWidget(tr[2][0] === '=', trAlign) })
                            .range(markerEnd + tr.index, line.to));
    }
  }

  // Collapsible-section delimiters (^^^). On the OPENING line: a hover arrow in
  // the left margin, the carets hidden, the title dimmed (the only thing visible
  // when collapsed). On the CLOSING line (only seen when expanded): a faint rule.
  // Raw markup is revealed while the cursor sits on the line, so it can be edited.
  const foldReg = state.field(foldRegionsField, false);
  if (foldReg) {
    for (let i = 1; i <= state.doc.lines; i++) {
      const line = state.doc.line(i);
      const d = foldDelimAt(line.text); if (!d) continue;
      const region = foldReg.byOpenLine.get(i);
      const isOpen = !!region, isClose = foldReg.closeLines.has(i);
      if (!isOpen && !isClose) continue;                       // unmatched delimiter — leave raw
      const folded = isOpen && isRegionFolded(state, line);
      const isQ = d.char === '?';
      ranges.push(Decoration.line({ class: 'cm-fold-delim ' + (isOpen ? (folded ? 'cm-fold-open-line cm-folded' : 'cm-fold-open-line') : 'cm-fold-close-line') }).range(line.from));
      const onLine = sel.ranges.some(r => r.from <= line.to && r.to >= line.from);
      if (onLine) continue;                                    // editing → keep raw carets
      const caretEnd = line.from + d.indent + d.count;
      if (isOpen && isQ && folded) {
        // Collapsed question block → a compact [?] badge (click to expand).
        ranges.push(Decoration.replace({ widget: new QuestionBadge(region) }).range(line.from, line.to));
      } else if (isOpen && isQ) {
        // Expanded question block → a [?] in the left margin (collapses it),
        // then the title with the raw carets hidden.
        ranges.push(Decoration.widget({ widget: new QuestionCollapse(region), side: -1 }).range(line.from));
        const skipSpace = line.text.charAt(d.indent + d.count) === ' ' ? 1 : 0;
        const titleStart = Math.min(line.to, caretEnd + skipSpace);
        if (titleStart > line.from) ranges.push(Decoration.replace({}).range(line.from, titleStart));
      } else if (isOpen) {
        ranges.push(Decoration.widget({ widget: new FoldArrow(!folded, region), side: -1 }).range(line.from));
        const skipSpace = line.text.charAt(d.indent + d.count) === ' ' ? 1 : 0;
        const titleStart = Math.min(line.to, caretEnd + skipSpace);
        if (titleStart > line.from) ranges.push(Decoration.replace({}).range(line.from, titleStart));
      } else if (line.to > line.from) {
        ranges.push(Decoration.replace({ widget: new FoldRuleWidget() }).range(line.from, line.to));
      }
    }
    // Tint the body lines of question (???) blocks so the questions themselves
    // read a touch dimmer than regular text.
    for (const reg of foldReg.regions) {
      if (reg.char !== '?') continue;
      for (let ln = reg.openLine + 1; ln < reg.closeLine; ln++) {
        ranges.push(Decoration.line({ class: 'cm-question-line' }).range(state.doc.line(ln).from));
      }
    }
  }

  for (const t of findTokens(state.doc.toString(), opts.mathLabels)) {
    if (overlapsAny(t.from, t.to, imgRanges)) continue;   // don't decorate inside an image token
    // Reveal raw markup when any selection range touches the span.
    const touched = sel.ranges.some(r => r.from <= t.to && r.to >= t.from);

    if (t.type === 'math') {
      if (touched || !t.latex.trim()) continue;
      ranges.push(Decoration.replace({ widget: new MathWidget(t.latex, t.display) }).range(t.from, t.to));
      continue;
    }

    // Category label !content!_{a|d|o}: hide the markers, badge the category, and
    // underline plain-text content (equation content renders via its math token).
    if (t.type === 'label') {
      if (touched) continue;                                      // editing → show raw
      ranges.push(Decoration.replace({}).range(t.from, t.contentFrom));          // hide leading '!'
      if (!t.hasMath && t.contentTo > t.contentFrom)
        ranges.push(Decoration.mark({ class: 'cm-mlabel cm-mlabel-' + t.cat }).range(t.contentFrom, t.contentTo));
      ranges.push(Decoration.replace({ widget: new LabelBadge(t.cat) }).range(t.contentTo, t.to));   // '!_{X}' → badge
      continue;
    }

    // Emphasis: style the inner text; hide the * markers when not editing.
    const innerFrom = t.from + t.marker, innerTo = t.to - t.marker;
    if (innerFrom >= innerTo) continue;
    if (touched) {
      ranges.push(Decoration.mark({ class: t.cls }).range(innerFrom, innerTo));
    } else {
      ranges.push(Decoration.replace({}).range(t.from, innerFrom));
      ranges.push(Decoration.mark({ class: t.cls }).range(innerFrom, innerTo));
      ranges.push(Decoration.replace({}).range(innerTo, t.to));
    }
  }
  // Decoration.set(ranges, true) sorts the (non-overlapping) ranges for us.
  return Decoration.set(ranges, true);
}

// Per-editor decoration field (captures `opts` so widgets can resolve images).
function makeDecoField(opts) {
  return StateField.define({
    create(state) { return buildDecorations(state, opts); },
    update(deco, tr) {
      // Rebuild on doc/selection changes, and on fold/unfold so the margin arrow
      // direction and the dimmed-title state update.
      const foldToggled = tr.effects.some(e => e.is(foldEffect) || e.is(unfoldEffect));
      const focusToggled = tr.effects.some(e => e.is(setEditorFocused));
      if (tr.docChanged || tr.selection || foldToggled || focusToggled) return buildDecorations(tr.state, opts);
      return deco.map(tr.changes);
    },
    provide: f => EditorView.decorations.from(f),
  });
}

// Paste an image from the clipboard: write the file, insert markdown on its own line.
function imagePasteHandler(opts) {
  return EditorView.domEventHandlers({
    paste(event, view) {
      if (!opts.onImagePaste || !event.clipboardData) return false;
      const items = Array.from(event.clipboardData.items || []);
      const imgItem = items.find(it => it.type && it.type.startsWith('image/'));
      if (!imgItem) return false;
      const file = imgItem.getAsFile(); if (!file) return false;
      event.preventDefault();
      const reader = new FileReader();
      reader.onload = async () => {
        const data = String(reader.result);
        const b64 = data.slice(data.indexOf(',') + 1);
        const ext = (imgItem.type.split('/')[1] || 'png').toLowerCase();
        const fname = await opts.onImagePaste(b64, ext === 'jpeg' ? 'jpg' : ext);
        if (!fname) return;
        const md = `![](${buildImgUrl({ file: fname, width: 360, align: 'center', mode: 'break' })})`;
        const sel = view.state.selection.main;
        const needNlBefore = sel.from > 0 && view.state.sliceDoc(sel.from - 1, sel.from) !== '\n';
        const insert = (needNlBefore ? '\n' : '') + md + '\n';
        view.dispatch({ changes: { from: sel.from, to: sel.to, insert }, selection: { anchor: sel.from + insert.length } });
        view.focus();
      };
      reader.readAsDataURL(file);
      return true;
    },
  });
}

/* ── Dark theme matching the app ──
   opts.fill  → editor fills its parent and scrolls internally (file view).
   otherwise  → editor auto-grows to its content (sidebar sections).      */
function makeTheme(opts) {
  const base = {
    '&': { backgroundColor: '#252320', color: '#9f9685' },
    '.cm-scroller': { fontFamily: "'Consolas','Courier New',monospace", fontSize: '11px', lineHeight: '1.75' },
    '.cm-content': { padding: opts.fill ? '14px 16px' : '8px 10px', caretColor: '#E9C02B' },
    '&.cm-focused': { outline: 'none' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#E9C02B' },
    '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: '#E9C02B33' },
    // Find panel container + match highlights (the panel itself is custom, .cmx).
    '.cm-panels': { backgroundColor: '#1a1810', color: '#c5bba6' },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid #2a2720' },
    '.cm-searchMatch': { backgroundColor: '#E9C02B2e', borderRadius: '2px' },
    '.cm-searchMatch-selected': { backgroundColor: '#E9C02B70' },
    '.cm-selectionMatch': { backgroundColor: '#ffffff14' },
    // maxWidth + overflow: a wide equation scrolls INSIDE its own block instead
    // of stretching cm-content wider than the pane (which made the whole editor
    // scroll horizontally on long Claude-written equations).
    '.cm-math-display': { display: 'block', textAlign: 'center', margin: '6px 0', maxWidth: '100%', overflowX: 'auto', overflowY: 'hidden' },
    '.cm-math-display::-webkit-scrollbar': { height: '4px' },
    '.cm-math-display::-webkit-scrollbar-thumb': { background: '#2a2720', borderRadius: '2px' },
    // KaTeX's own display wrapper adds vertical margin; keep it tight and make
    // sure it can't force a wider box either.
    '.cm-math-display .katex-display': { margin: '0', maxWidth: '100%' },
    '.cm-math-error': { color: '#cc7a6a' },
    '.cm-strong': { fontWeight: '700', color: '#c5bba6' },
    '.cm-em': { fontStyle: 'italic' },
    // Inline ?question? — lighter, beiger than body text so it stands out.
    '.cm-q': { fontStyle: 'italic', color: '#dcd0aa' },
    '.cm-strong-em': { fontWeight: '700', fontStyle: 'italic', color: '#c5bba6' },
    // Headings (# … ######), sized like Obsidian live preview — all the same
    // colour as the body text, distinguished only by size.
    '.cm-h':  { fontWeight: '700', lineHeight: '1.35', color: '#9f9685' },
    '.cm-h1': { fontSize: '1.7em' },
    '.cm-h2': { fontSize: '1.45em' },
    '.cm-h3': { fontSize: '1.25em' },
    '.cm-h4': { fontSize: '1.12em' },
    '.cm-h5': { fontSize: '1.0em' },
    '.cm-h6': { fontSize: '0.95em', textTransform: 'uppercase', letterSpacing: '.06em' },
    '.cm-h-mark': { color: '#5a5446', fontWeight: '400' },
    // Heading with a trailing rule: flex lays the title + rule on one row, the
    // rule vertically centred (or ^ top / _ bottom) and growing to fill the width.
    '.cm-h-ruled': { display: 'flex', alignItems: 'center' },
    '.cm-h-rule': { flex: '1 1 0', minWidth: '40px', display: 'inline-flex', alignItems: 'center', alignSelf: 'stretch', marginLeft: '12px' },
    '.cm-h-rule.cm-hr-top':    { alignItems: 'flex-start', paddingTop: '0.18em' },
    '.cm-h-rule.cm-hr-bottom': { alignItems: 'flex-end',   paddingBottom: '0.18em' },
    // '__' variant: a full-width underline at the bottom edge of the title row.
    // Absolutely positioned so the heading stays exactly one text row tall.
    '.cm-h-belowruled': { position: 'relative' },
    '.cm-h-rule.cm-hr-below': { position: 'absolute', left: '0', right: '0', bottom: '1px', margin: '0' },
    '.cm-h-rule.cm-hr-below .cm-hr-line': { display: 'block', width: '100%' },
    // Horizontal rules (*** single, === double): full width, vertically
    // centered in the line, with a little padding each side.
    '.cm-hr': { display: 'inline-flex', alignItems: 'center', width: '100%', height: '1.75em', verticalAlign: 'top' },
    '.cm-hr.cm-hr-top':    { alignItems: 'flex-start', paddingTop: '0.15em' },
    '.cm-hr.cm-hr-bottom': { alignItems: 'flex-end',   paddingBottom: '0.15em' },
    '.cm-hr-line': { flex: '1', margin: '0', borderTop: '1px solid #6b6457' },
    '.cm-hr-double .cm-hr-line': { height: '4px', borderTop: '1px solid #6b6457', borderBottom: '1px solid #6b6457' },
    // Images (pasted from clipboard) — break (block) or inline (float) with alignment.
    '.cm-img-break': { display: 'block', margin: '8px 0' },
    // Several break+center images alone on one line: side-by-side, wrapping
    // when too wide; the line class centres the whole group as one unit.
    '.cm-img-break.cm-img-row': { display: 'inline-block', verticalAlign: 'top', margin: '8px 4px' },
    '.cm-img-row-line': { textAlign: 'center' },
    '.cm-img-break.cm-img-left':   { textAlign: 'left' },
    '.cm-img-break.cm-img-center': { textAlign: 'center' },
    '.cm-img-break.cm-img-right':  { textAlign: 'right' },
    '.cm-img-inline': { display: 'inline' },
    '.cm-img-inline.cm-img-left':   { float: 'left',  margin: '4px 14px 4px 0' },
    '.cm-img-inline.cm-img-right':  { float: 'right', margin: '4px 0 4px 14px' },
    '.cm-img-inline.cm-img-center': { display: 'block', textAlign: 'center', margin: '8px 0' },
    // A themed mat/frame around the image softens the jump from the note's
    // palette to whatever colours the image brings.
    '.cm-img-frame': {
      position: 'relative', display: 'inline-block', maxWidth: '100%', lineHeight: '0',
      padding: '5px', background: '#1a1810', border: '1px solid #9f9685',
      borderRadius: '0', boxShadow: '0 1px 8px #0006',
    },
    '.cm-img-el': { display: 'block', maxWidth: '100%', height: 'auto', borderRadius: '0' },
    '.cm-img-caption': {
      display: 'block', marginTop: '5px', fontSize: '10px', lineHeight: '1.4',
      color: '#8a8478', fontStyle: 'italic',
    },
    '.cm-img-frame:hover .cm-img-handle': { opacity: '1' },
    '.cm-img-handle': {
      position: 'absolute', right: '-5px', bottom: '-5px', width: '13px', height: '13px',
      background: '#E9C02B', border: '2px solid #201910', borderRadius: '50%',
      cursor: 'nwse-resize', opacity: '0', transition: 'opacity .12s',
    },
  };
  if (opts.fill) {
    base['&'].height = '100%';
    base['.cm-scroller'].overflow = 'auto';
  } else {
    base['.cm-content'].minHeight = opts.minHeight || '60px';
  }
  return EditorView.theme(base, { dark: true });
}

/* ── Custom find/replace panel (Ctrl+F) ──────────────────────
   A clean, compact one-line find bar. A toggle expands a second
   replace line only when needed. Next/prev use ›/‹ chevrons. ── */
function createSearchPanel(view) {
  let caseSensitive = false, wholeWord = false, regexp = false;
  const commit = () => view.dispatch({ effects: setSearchQuery.of(
    new SearchQuery({ search: findInput.value, caseSensitive, wholeWord, regexp, replace: replInput.value })) });

  const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
  const iconBtn = (icon, title, cls) => { const b = el('button', 'cmx-btn ' + (cls || '')); b.type = 'button'; b.title = title; b.innerHTML = '<i class="ti ' + icon + '"></i>'; return b; };
  const optBtn  = (label, title) => { const b = el('button', 'cmx-opt'); b.type = 'button'; b.title = title; b.textContent = label; return b; };

  const wrap = el('div', 'cm-search cmx');

  // Row 1 — find
  const row1 = el('div', 'cmx-row');
  const findInput = el('input', 'cmx-input'); findInput.placeholder = 'Find'; findInput.setAttribute('main-field', 'true'); findInput.spellcheck = false;
  const prevBtn = iconBtn('ti-chevron-left', 'Previous match  (Shift+Enter)');
  const nextBtn = iconBtn('ti-chevron-right', 'Next match  (Enter)');
  const caseBtn = optBtn('Aa', 'Match case');
  const wordBtn = optBtn('W', 'Whole word');
  const reBtn   = optBtn('.*', 'Regular expression');
  const replToggle = iconBtn('ti-replace', 'Toggle replace', 'cmx-repltoggle');
  const closeBtn = iconBtn('ti-x', 'Close  (Esc)', 'cmx-close');
  const spacer = el('div', 'cmx-spacer');
  [findInput, prevBtn, nextBtn, caseBtn, wordBtn, reBtn, spacer, replToggle, closeBtn].forEach(n => row1.appendChild(n));

  // Row 2 — replace (hidden by default)
  const row2 = el('div', 'cmx-row cmx-repl'); row2.style.display = 'none';
  const replInput = el('input', 'cmx-input'); replInput.placeholder = 'Replace'; replInput.spellcheck = false;
  const replBtn = el('button', 'cmx-textbtn', 'Replace'); replBtn.type = 'button';
  const replAllBtn = el('button', 'cmx-textbtn', 'All'); replAllBtn.type = 'button'; replAllBtn.title = 'Replace all';
  [replInput, replBtn, replAllBtn].forEach(n => row2.appendChild(n));

  wrap.appendChild(row1); wrap.appendChild(row2);

  findInput.addEventListener('input', commit);
  replInput.addEventListener('input', commit);
  findInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); (e.shiftKey ? findPrevious : findNext)(view); }
    else if (e.key === 'Escape') { e.preventDefault(); closeSearchPanel(view); view.focus(); }
  });
  replInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); replaceNext(view); }
    else if (e.key === 'Escape') { e.preventDefault(); closeSearchPanel(view); view.focus(); }
  });
  prevBtn.onclick = () => { findPrevious(view); findInput.focus(); };
  nextBtn.onclick = () => { findNext(view); findInput.focus(); };
  const toggleOpt = (btn, get, set) => { set(!get()); btn.classList.toggle('on', get()); commit(); findInput.focus(); };
  caseBtn.onclick = () => toggleOpt(caseBtn, () => caseSensitive, v => caseSensitive = v);
  wordBtn.onclick = () => toggleOpt(wordBtn, () => wholeWord, v => wholeWord = v);
  reBtn.onclick   = () => toggleOpt(reBtn,   () => regexp,     v => regexp = v);
  replBtn.onclick = () => { replaceNext(view); };
  replAllBtn.onclick = () => { replaceAll(view); };
  replToggle.onclick = () => {
    const show = row2.style.display === 'none';
    row2.style.display = show ? '' : 'none';
    replToggle.classList.toggle('on', show);
    wrap.classList.toggle('cmx-expanded', show);
    (show ? replInput : findInput).focus();
  };
  closeBtn.onclick = () => { closeSearchPanel(view); view.focus(); };

  return {
    dom: wrap,
    top: true,
    mount() {
      const q = getSearchQuery(view.state);
      let searchText = q ? (q.search || '') : '';
      if (!searchText) {                                   // seed from a single-line selection
        const s = view.state.selection.main;
        if (!s.empty) { const t = view.state.sliceDoc(s.from, s.to); if (t && !/\n/.test(t)) searchText = t; }
      }
      findInput.value = searchText;
      if (q) {
        replInput.value = q.replace || '';
        caseSensitive = q.caseSensitive; wholeWord = q.wholeWord; regexp = q.regexp;
        caseBtn.classList.toggle('on', caseSensitive); wordBtn.classList.toggle('on', wholeWord); reBtn.classList.toggle('on', regexp);
      }
      if (searchText && (!q || q.search !== searchText)) commit();   // highlight matches right away
      setTimeout(() => { findInput.focus(); findInput.select(); }, 0);
    },
  };
}

// Force CodeMirror to lay out and MEASURE the whole document once, by stepping
// the viewport from top to bottom. Every math widget renders (its real height is
// cached in the height map) and every image begins loading — so a minimap built
// from the height map is accurate immediately instead of "filling in" as you
// scroll. Runs synchronously in a single turn (the browser only paints the final
// restored position, so there's no visible scrolling), then restores scrollTop.
function measureWholeDoc(view) {
  // NEVER run while the user is editing: stepping the viewport through the doc
  // moves the caret's line out of view and desyncs the contenteditable selection,
  // which drops typed characters (Enter still works via the keymap) and hides the
  // cursor. The warm-up runs on open (before focus), so accuracy is already there;
  // if the editor is focused we just skip it (the minimap still refines on scroll).
  if (view.hasFocus) return;
  try {
    const scroller = view.scrollDOM;
    // Nothing below the fold → the visible content is already measured, and
    // there's no scroll to disturb. Skip (this also avoids the brief top-of-note
    // reflow that the scroll-and-restore could cause right after opening).
    if (scroller.scrollHeight <= scroller.clientHeight + 1) return;
    const doc = view.state.doc;
    const orig = scroller.scrollTop;
    const vh = scroller.clientHeight || 400;
    const clampH = (h) => Math.min(Math.max(0, h), Math.max(0, view.contentHeight - 1));
    const lineAtPx = (px) => doc.lineAt(view.lineBlockAtHeight(clampH(px)).from).from;
    const anchorPos = lineAtPx(orig);                    // line at the top of the viewport
    const topBefore = view.lineBlockAt(anchorPos).top;   // its position before measuring
    // Step a viewport at a time from top to bottom. Each scrollIntoView dispatch
    // re-renders that region SYNCHRONOUSLY (so widgets render / images start
    // loading), and we advance by REAL pixels — so tall equations that just
    // expanded are covered too. scrollHeight is re-read each pass as it grows.
    // Bounded to keep the (synchronous) warm-up cheap: a very long note measures
    // its first ~40 screens now and the rest lazily as you scroll, so opening it
    // never freezes.
    // Step a few viewports per FRAME (not all 40 in one go — on a math-heavy
    // note that was a several-hundred-ms main-thread freeze right after opening).
    // Each frame ends by restoring the exact original scroll, so every painted
    // frame shows the unmoved note; the walk itself is never visible.
    const doc0 = view.state.doc;
    if (view._mwdRunning) return;
    view._mwdRunning = true;
    let y = 0, guard = 0;
    // ONE viewport per frame: each scrollIntoView dispatch on a math-heavy
    // screen is expensive, and stacking 4 in a frame made opening laggy.
    const CHUNK = 1, MAX = 40;
    // Scroll LOCK for the walk's whole duration: CM runs its own async measure
    // pass between our frames and its scroll anchoring nudged scrollTop by about
    // a line — the visible "bounce" on open / minimap toggle. Any outside change
    // snaps back to the last restored position until we release. User input
    // (wheel/touch) cancels the walk instead of fighting it.
    let pinned = orig, stepping = false, cancelled = false;
    const onScroll = () => { if (!stepping && Math.abs(scroller.scrollTop - pinned) > 0.5) scroller.scrollTop = pinned; };
    const onUser = () => { cancelled = true; };
    scroller.addEventListener('scroll', onScroll);
    scroller.addEventListener('wheel', onUser, { passive: true });
    scroller.addEventListener('touchstart', onUser, { passive: true });
    const unlock = () => {
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('wheel', onUser);
      scroller.removeEventListener('touchstart', onUser);
    };
    const restore = () => {
      // Shift the original scrollTop by however much the content ABOVE the
      // anchor line grew when its images/equations were measured — and hand CM
      // a scroll target that encodes EXACTLY that position (yMargin may be
      // negative: the sub-line offset). CM re-applies its pending target in its
      // own async measure pass; when the target equals our final position it
      // lands silently. (A plain flush-to-top target here was the residual
      // one-line down/up bounce on minimap open.)
      const topAfter = view.lineBlockAt(anchorPos).top;
      const finalTop = Math.max(0, orig + (topAfter - topBefore));
      view.dispatch({ effects: EditorView.scrollIntoView(anchorPos, { y: 'start', yMargin: topAfter - finalTop }) });
      scroller.scrollTop = finalTop;
      pinned = finalTop;
      return finalTop;
    };
    const step = () => {
      try {
        // Abort if the note changed, the editor unmounted, the user scrolled, or
        // started editing mid-warm-up (same caret-desync hazard as the focus guard).
        if (cancelled || !view.dom.isConnected || view.hasFocus || view.state.doc !== doc0) { view._mwdRunning = false; unlock(); return; }
        stepping = true;
        let n = 0;
        while (y < scroller.scrollHeight && guard < MAX && n < CHUNK) {
          view.dispatch({ effects: EditorView.scrollIntoView(lineAtPx(y), { y: 'start' }) });
          y = scroller.scrollTop + vh * 0.85;
          guard++; n++;
        }
        restore();
        stepping = false;
        if (y < scroller.scrollHeight && guard < MAX) { requestAnimationFrame(step); return; }
        view._mwdRunning = false;
        // Hold the lock one more frame so CM's post-walk measure can't win, then release.
        requestAnimationFrame(() => {
          if (!view.hasFocus) scroller.scrollTop = pinned;
          requestAnimationFrame(unlock);
        });
      } catch (e) { view._mwdRunning = false; unlock(); }
    };
    step();
  } catch (e) { /* best-effort warm-up */ }
}

// Read-only views (editable: false): the selection is CM-drawn, not a native
// browser selection, so Ctrl/Cmd-C never reaches the clipboard on its own —
// serve it from the editor state instead.
const readOnlyCopyKeymap = keymap.of([{
  key: 'Mod-c',
  run: (v) => {
    const text = v.state.selection.ranges
      .filter(r => !r.empty)
      .map(r => v.state.sliceDoc(r.from, r.to))
      .join('\n');
    if (!text) return false;
    navigator.clipboard.writeText(text);
    return true;
  },
}]);

/* ── Wrap-on-type ──
   Typing a delimiter key while text is selected wraps the selection instead of
   replacing it (these keys are shift-chords on a US layout, so "shift-click the
   delimiter" = just type it). The wrapped text stays selected, so pressing the
   key again stacks another pair: * → **bold**, $ twice → $$display$$, etc. */
const WRAP_DELIMS = new Set(['?', '^', '$', '*', '=']);
const delimWrapHandler = EditorView.inputHandler.of((view, _from, _to, text) => {
  if (!WRAP_DELIMS.has(text)) return false;
  const sel = view.state.selection.main;
  if (sel.empty) return false;
  view.dispatch({
    changes: [{ from: sel.from, insert: text }, { from: sel.to, insert: text }],
    selection: { anchor: sel.from + 1, head: sel.to + 1 },
    userEvent: 'input.type',
    scrollIntoView: true,
  });
  return true;
});

function create(parent, doc, onChange, opts) {
  opts = opts || {};

  // Collapsible-section support is opt-in (file-view editor only) so the small
  // sidebar editors stay plain. The arrow is an overlay in the left padding —
  // no gutter — so it doesn't disturb the editor's margins; it's revealed only
  // while the mouse is in the left margin.
  const foldExtensions = opts.folding ? [
    foldRegionsField,
    sectionFoldService,
    codeFolding({ placeholderDOM: (v, onclick) => {
      const s = document.createElement('span'); s.className = 'cm-fold-ph';
      if (onclick) s.addEventListener('mousedown', e => { e.preventDefault(); onclick(e); });
      return s;
    } }),
    EditorView.domEventHandlers({
      mousemove(e, view) {
        const r = view.contentDOM.getBoundingClientRect();
        view.dom.classList.toggle('cm-fold-reveal', (e.clientX - r.left) < 24);
      },
      mouseleave(_e, view) { view.dom.classList.remove('cm-fold-reveal'); },
    }),
  ] : [];

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: doc || '',
      extensions: [
        // Read-only mode still allows folding/unfolding (compactables stay
        // interactive) — it only blocks document edits + the caret.
        ...(opts.readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false), readOnlyCopyKeymap] : []),
        history(),
        delimWrapHandler,
        keymap.of([...searchKeymap, ...defaultKeymap, ...historyKeymap]),
        search({ top: true, createPanel: createSearchPanel }),
        highlightSelectionMatches(),
        drawSelection(),
        EditorView.lineWrapping,
        ...foldExtensions,
        // plain: raw-markdown mode — no rich decorations (math, images, emphasis,
        // rules all show as their literal markdown source).
        ...(opts.plain ? [] : [
          makeDecoField(opts),
          editorFocusedField,
          // Drive the focused flag so decorations reveal/hide raw markup on focus/blur.
          EditorView.updateListener.of(u => {
            if (!u.focusChanged) return;
            const focused = u.view.hasFocus;
            if (u.state.field(editorFocusedField, false) !== focused)
              u.view.dispatch({ effects: setEditorFocused.of(focused) });
          }),
        ]),
        imagePasteHandler(opts),
        makeTheme(opts),
        EditorView.updateListener.of(u => {
          if (u.docChanged && onChange) onChange();
          if (opts.folding && opts.onFoldsChange &&
              u.transactions.some(tr => tr.effects.some(e => e.is(foldEffect) || e.is(unfoldEffect)))) {
            opts.onFoldsChange();
          }
        }),
      ],
    }),
  });

  // Persist/restore collapsed sections by their opening-line number (stable for
  // an unedited reload; folds map through in-session edits).
  function applyFolds(lineNos) {
    if (!opts.folding || !Array.isArray(lineNos) || !lineNos.length) return;
    const reg = view.state.field(foldRegionsField, false); if (!reg) return;
    const effects = [];
    for (const ln of lineNos) {
      const r = reg.byOpenLine.get(ln); if (!r) continue;
      effects.push(foldEffect.of({ from: view.state.doc.line(r.openLine).to, to: view.state.doc.line(r.closeLine).to }));
    }
    if (effects.length) view.dispatch({ effects });
  }
  function getFolds() {
    if (!opts.folding) return [];
    const out = [];
    try { foldedRanges(view.state).between(0, view.state.doc.length, (from) => out.push(view.state.doc.lineAt(from).number)); } catch {}
    return out;
  }
  applyFolds(opts.initialFolds);

  return {
    view,
    getFolds,
    setFolds: applyFolds,
    getValue: () => view.state.doc.toString(),
    setValue: (text) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text || '' } }),
    focus: () => view.focus(),
    destroy: () => view.destroy(),
    measureAll: () => measureWholeDoc(view),
    // Scroll a 1-based line to the top of the viewport and place the caret there
    // (used by the Meta table-of-contents to jump to a heading).
    revealLine: (lineNo) => {
      const n = Math.min(Math.max(1, lineNo | 0), view.state.doc.lines);
      const line = view.state.doc.line(n);
      view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'start' }) });
      view.focus();
    },
    // Wrap the current selection (or place the cursor) between `before` and
    // `after`. With no selection the caret lands between them; with a selection
    // the wrapped text stays selected.
    insertSnippet: (before, after) => {
      const sel = view.state.selection.main;
      const inner = view.state.sliceDoc(sel.from, sel.to);
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: (before || '') + inner + (after || '') },
        selection: { anchor: sel.from + (before || '').length, head: sel.from + (before || '').length + inner.length },
        scrollIntoView: true,
      });
      view.focus();
    },
    // Replace the selection (or insert at the caret) with `text`, leaving the
    // caret immediately after the inserted text.
    replaceSelection: (text) => {
      const sel = view.state.selection.main;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: text || '' },
        selection: { anchor: sel.from + (text || '').length },
        scrollIntoView: true,
      });
      view.focus();
    },
  };
}

window.NoteEditor = { create };

/* ============================================================
   CODE EDITOR — syntax-highlighted IDE editor for code files.
   A separate factory from the markdown live-preview editor:
   line numbers, language grammar (Python / JavaScript), bracket
   matching, indentation, and a palette-matched highlight theme.
   Exposes window.CodeEditor = { create }.
============================================================ */
function codeLangExt(language) {
  if (language === 'javascript' || language === 'js') return javascript();
  return python();   // default
}

// Readability via COLOUR ONLY (no bold/italic). Monochrome palette: every token
// sits on one light-golden-yellow hue (the app's #E9C02B accent family) and roles
// are told apart by BRIGHTNESS alone — strings/escapes lightest, keywords bright,
// types on the accent itself, then numbers → operators → comments dimming in
// steps toward the charcoal. Plain identifiers are left UNCOLOURED here so
// codeIdentColors (below) can tint them by convention — PascalCase → type,
// a name immediately before "(" → function call — without the highlighter
// fighting it for the same token.
const codeHighlightStyle = HighlightStyle.define([
  { tag: [hlt.keyword, hlt.controlKeyword, hlt.moduleKeyword, hlt.operatorKeyword, hlt.definitionKeyword], color: '#EDC94E' },
  { tag: [hlt.typeName, hlt.className, hlt.namespace, hlt.annotation], color: '#E9C02B' },
  { tag: [hlt.function(hlt.variableName), hlt.function(hlt.propertyName), hlt.labelName], color: '#F3D879' },
  { tag: [hlt.string, hlt.special(hlt.string), hlt.regexp, hlt.character, hlt.inserted], color: '#F7E7A9' },
  { tag: [hlt.number, hlt.integer, hlt.float, hlt.bool, hlt.atom], color: '#C8A32A' },
  { tag: [hlt.operator, hlt.derefOperator, hlt.punctuation, hlt.separator, hlt.bracket], color: '#9B8748' },
  { tag: [hlt.comment, hlt.lineComment, hlt.blockComment, hlt.docComment, hlt.meta], color: '#7C6B34' },
  { tag: [hlt.escape, hlt.link, hlt.url], color: '#FFF3C4' },
  { tag: hlt.invalid, color: '#B36A24' },
], { themeType: 'dark' });

// Tint identifiers by convention (the grammar alone can't tell a class from a
// call): PascalCase names → teal like a type; a name immediately followed by
// "(" → blue like a function. Everything else stays the default text colour.
const typeMark = Decoration.mark({ class: 'cm-ct-type' });
const funcMark = Decoration.mark({ class: 'cm-ct-func' });
// How far past the viewport to tint. Paying this margin up front means plain
// scrolling reuses the previous decorations (see update() below) instead of
// re-walking the syntax tree on every scrolled frame.
const IDENT_MARGIN = 2000;
function buildIdentColors(view, cover) {
  const b = new RangeSetBuilder();
  const doc = view.state.doc;
  const tree = syntaxTree(view.state);          // hoisted out of the loop
  const len = doc.length;
  const from = Math.max(0, view.viewport.from - IDENT_MARGIN);
  const to   = Math.min(len, view.viewport.to + IDENT_MARGIN);
  cover.from = from; cover.to = to;
  tree.iterate({ from, to, enter: (nd) => {
    const nm = nd.name;
    if (nm !== 'VariableName' && nm !== 'PropertyName') return;
    const c0 = doc.sliceString(nd.from, nd.from + 1);     // first char only (cheaper than the whole name)
    if (c0 >= 'A' && c0 <= 'Z') { b.add(nd.from, nd.to, typeMark); return; }
    // Look at the next non-space character: "(" means it's being called.
    let i = nd.to; let c = doc.sliceString(i, i + 1);
    while (i < len && (c === ' ' || c === '\t')) { i++; c = doc.sliceString(i, i + 1); }
    if (c === '(') b.add(nd.from, nd.to, funcMark);
  } });
  return b.finish();
}
const codeIdentColors = ViewPlugin.fromClass(class {
  constructor(view) { this.cover = {}; this.decorations = buildIdentColors(view, this.cover); }
  update(u) {
    if (u.docChanged) { this.decorations = buildIdentColors(u.view, this.cover); return; }
    if (!u.viewportChanged) return;
    const vp = u.view.viewport;    // rebuild only once scrolled beyond the covered slab
    if (vp.from < this.cover.from || vp.to > this.cover.to)
      this.decorations = buildIdentColors(u.view, this.cover);
  }
}, { decorations: v => v.decorations });

function makeCodeTheme(opts) {
  // Near-black charcoal with a subtle warm/yellow cast (blue channel kept lower),
  // with a slim line-number gutter that blends into the same charcoal.
  const CHARCOAL = '#15140c';
  const base = {
    '&': { backgroundColor: CHARCOAL, color: '#D9CC96' },
    '.cm-ct-type': { color: '#E9C02B' },
    '.cm-ct-func': { color: '#F3D879' },
    '.cm-scroller': { fontFamily: "'Consolas','Courier New',monospace", lineHeight: '1.6' },   // font size is set inline (live zoom)
    '.cm-content': { padding: '8px 0', caretColor: '#E9C02B' },
    '&.cm-focused': { outline: 'none' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#E9C02B' },
    '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: '#E9C02B33' },
    // Opaque charcoal (matches the stage) so horizontally-scrolled code tucks
    // under the sticky line-number gutter instead of showing through it.
    '.cm-gutters': { backgroundColor: CHARCOAL, color: '#4f4b42', border: 'none' },
    // Vertically center the (smaller) line number against its code line.
    '.cm-lineNumbers .cm-gutterElement': {
      padding: '0 4px 0 6px', minWidth: '0', fontSize: '10px',
      display: 'flex', alignItems: 'center', justifyContent: 'flex-end',
    },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: '#9f9685' },
    '.cm-activeLine': { backgroundColor: '#ffffff06' },
    '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: '#E9C02B2a', outline: '1px solid #E9C02B55' },
    '.cm-selectionMatch': { backgroundColor: '#E9C02B1a' },
    // Find panel container (the panel itself is custom, .cmx) + charcoal cast.
    '.cm-panels': { backgroundColor: '#161509', color: '#c5bba6' },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid #2a2720' },
    '.cm-searchMatch': { backgroundColor: '#E9C02B2e', borderRadius: '2px' },
    '.cm-searchMatch-selected': { backgroundColor: '#E9C02B70' },
  };
  if (opts.fill) { base['&'].height = '100%'; base['.cm-scroller'].overflow = 'auto'; }
  return EditorView.theme(base, { dark: true });
}

/* ── Transclusion (markdown-key includes) ────────────────────
   A line that is exactly `{{code:blk-xxxx}}` renders the pushed code for that
   block read-only inline (a locked block widget). The surrounding source stays
   editable; the include can only be repositioned by moving its key line. When
   the cursor sits on the key line it reveals as raw text so it can be edited. */
const TRANSCLUDE_RE = /^\s*\{\{code:([A-Za-z0-9_.:-]+)\}\}\s*$/;
const refreshTranscludeEffect = StateEffect.define();

class TransclusionWidget extends WidgetType {
  constructor(id, resolved) { super(); this.id = id; this.resolved = resolved; }
  eq(o) { return o.id === this.id && (o.resolved && o.resolved.code) === (this.resolved && this.resolved.code); }
  toDOM() {
    const box = document.createElement('span'); box.className = 'cm-transclude';
    const hdr = document.createElement('span'); hdr.className = 'cm-transclude-hdr';
    const src = this.resolved && this.resolved.sourceNoteName ? ' · ' + this.resolved.sourceNoteName : '';
    hdr.innerHTML = '<span class="cm-transclude-lock">🔒</span> from <b>' + this.id + '</b>' + src;
    box.appendChild(hdr);
    const pre = document.createElement('span'); pre.className = 'cm-transclude-code';
    if (this.resolved) pre.textContent = this.resolved.code;
    else { pre.textContent = '⚠ no pushed code for ' + this.id + ' — push it from its note cell'; pre.classList.add('cm-transclude-missing'); }
    box.appendChild(pre);
    return box;
  }
  ignoreEvent() { return true; }
}

function buildTransclusions(state, opts) {
  if (!opts.resolveBlock) return Decoration.none;
  const sel = state.selection; const ranges = [];
  for (let i = 1; i <= state.doc.lines; i++) {
    const line = state.doc.line(i);
    const m = TRANSCLUDE_RE.exec(line.text); if (!m) continue;
    if (sel.ranges.some(r => r.from <= line.to && r.to >= line.from)) continue;  // editing → raw
    const resolved = opts.resolveBlock(m[1]);
    ranges.push(Decoration.replace({ widget: new TransclusionWidget(m[1], resolved) }).range(line.from, line.to));
  }
  return Decoration.set(ranges, true);
}

function makeTranscludeField(opts) {
  return StateField.define({
    create(state) { return buildTransclusions(state, opts); },
    update(deco, tr) {
      if (tr.docChanged || tr.selection || tr.effects.some(e => e.is(refreshTranscludeEffect)))
        return buildTransclusions(tr.state, opts);
      return deco.map(tr.changes);
    },
    provide: f => EditorView.decorations.from(f),
  });
}

const ZOOM_MIN = 7, ZOOM_MAX = 40, ZOOM_DEFAULT = 12;

function createCode(parent, doc, language, onChange, opts) {
  opts = opts || {};
  const langCompartment = new Compartment();
  let fontSize = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, opts.fontSize || ZOOM_DEFAULT));
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: doc || '',
      extensions: [
        ...(opts.readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false), readOnlyCopyKeymap] : []),
        lineNumbers(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        history(),
        indentOnInput(),
        bracketMatching(),
        drawSelection(),
        keymap.of([...searchKeymap, indentWithTab, ...defaultKeymap, ...historyKeymap]),
        search({ top: true, createPanel: createSearchPanel }),
        highlightSelectionMatches(),
        langCompartment.of(codeLangExt(language)),
        syntaxHighlighting(codeHighlightStyle),
        codeIdentColors,
        ...(opts.resolveBlock ? [makeTranscludeField(opts)] : []),
        makeCodeTheme(opts),
        EditorView.updateListener.of(u => { if (u.docChanged && onChange) onChange(); }),
      ],
    }),
  });
  view.scrollDOM.style.fontSize = fontSize + 'px';   // initial zoom (inline → beats the theme)

  // ── Zoom: Ctrl/Cmd + wheel, and Ctrl/Cmd + '=' / '-' / '0'. The chosen size is
  // reported via opts.onZoom so the app can persist it across files/sessions. The
  // size is an INLINE style on the scroller: it applies live (a theme reconfigure
  // both lost to the base theme — needing a refresh — and was heavy per step). ──
  const applyZoom = (px) => {
    const v = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(px)));
    if (v === fontSize) return;
    fontSize = v;
    view.scrollDOM.style.fontSize = fontSize + 'px';
    view.requestMeasure();                             // re-measure line heights for the new size
    if (opts.onZoom) opts.onZoom(fontSize);
  };
  // Ctrl/Cmd + wheel zoom. A non-passive wheel listener (needed so preventDefault
  // can stop the page from zooming) forces MAIN-THREAD scrolling — which drops FPS
  // when scrolling a big / zoomed-out file. So we attach it ONLY while Ctrl/Cmd is
  // held; the rest of the time there's no wheel listener and normal scrolling
  // stays on the compositor fast-path (smooth). Ctrl+wheel still has no flicker.
  const onWheelZoom = (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    applyZoom(fontSize + (e.deltaY < 0 ? 1 : -1));
  };
  let wheelOn = false;
  const attachWheel = () => { if (!wheelOn) { view.scrollDOM.addEventListener('wheel', onWheelZoom, { passive: false }); wheelOn = true; } };
  const detachWheel = () => { if (wheelOn) { view.scrollDOM.removeEventListener('wheel', onWheelZoom); wheelOn = false; } };
  const onModDown = (e) => { if (e.ctrlKey || e.metaKey) attachWheel(); };
  const onModUp   = (e) => { if (!(e.ctrlKey || e.metaKey)) detachWheel(); };
  window.addEventListener('keydown', onModDown);
  window.addEventListener('keyup', onModUp);
  window.addEventListener('blur', detachWheel);
  view.dom.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    if (e.key === '=' || e.key === '+')       { e.preventDefault(); applyZoom(fontSize + 1); }
    else if (e.key === '-' || e.key === '_')  { e.preventDefault(); applyZoom(fontSize - 1); }
    else if (e.key === '0')                   { e.preventDefault(); applyZoom(ZOOM_DEFAULT); }
  });

  return {
    view,
    getValue: () => view.state.doc.toString(),
    setValue: (text) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text || '' } }),
    setLanguage: (lng) => view.dispatch({ effects: langCompartment.reconfigure(codeLangExt(lng)) }),
    getFontSize: () => fontSize,
    setFontSize: (px) => applyZoom(px),
    // Re-render transclusions after the pushed-code store changes.
    refreshTransclusions: () => view.dispatch({ effects: refreshTranscludeEffect.of(null) }),
    focus: () => view.focus(),
    destroy: () => {
      window.removeEventListener('keydown', onModDown);
      window.removeEventListener('keyup', onModUp);
      window.removeEventListener('blur', detachWheel);
      detachWheel();
      view.destroy();
    },
  };
}

window.CodeEditor = { create: createCode };
