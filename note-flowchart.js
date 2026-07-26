/* ============================================================
   PROCESS STACK WORKSPACE — note-flowchart.js
   Freeform diagram engine for NOTE files (v4).

   Distinct from flowchart.js (the project-stack engine): here the
   blocks are freeform TEXT and IMAGE objects, resizable by handles,
   inside a bounded workspace. Edges are created by selecting a block
   and shift-clicking another; they connect the centres of the two
   nearest sides and are frozen at creation. Navigation (scroll /
   shift-scroll / ctrl-scroll-zoom), undo/redo, rubber-band select,
   group move and copy/paste mirror the project engine's behaviour.

   One instance per note; the app keeps it in memory and re-attaches
   its .root element when the FLOWCHART tab is shown (the right-pane
   body is rebuilt on every tab switch).
============================================================ */
(function () {
'use strict';

function uid() { return Math.random().toString(36).slice(2, 10); }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function hexToRgba(hex, a) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');
  if (!m) return `rgba(90,160,216,${a})`;   // fallback to the default blue
  return `rgba(${parseInt(m[1],16)},${parseInt(m[2],16)},${parseInt(m[3],16)},${a})`;
}
function svgEl(tag, attrs = {}) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

const MIN_ZOOM   = 0.2;
const MAX_ZOOM   = 3.0;
const ZOOM_STEP  = 0.08;
const GRID       = 2;
const UNDO_LIMIT = 60;
const PAN_SPEED  = 1.2;
const LERP       = 0.2;

const DEFAULT_W  = 1000;
const DEFAULT_H  = 700;
const MIN_BLOCK_W = 60;
const MIN_BLOCK_H = 32;
const INLINE_THRESHOLD = 256 * 1024;   // ≤ this → inline base64; larger → sidecar file

const snap = v => Math.round(v / GRID) * GRID;
const deepCopy = o => JSON.parse(JSON.stringify(o));
// Deep-clone the table tree so undo snapshots don't share cell objects.
const cloneBlocks = bs => bs.map(b => (b.table ? { ...b, table: deepCopy(b.table) } : { ...b }));
const cloneEdges  = es => es.map(e => ({ ...e }));

class NoteFlowChart {
  /* opts:
       onChange      — () => void, fired on any mutation (autosave hook)
       onImageWrite  — async (base64, imgid) => filename  (for >threshold images)
       imageURL      — (filename) => url string (for external images)
       onZoom        — (percentString) => void  */
  constructor(opts = {}) {
    this.onChange     = opts.onChange     || null;
    this.onImageWrite = opts.onImageWrite || null;
    this.imageURL     = opts.imageURL     || (f => f);
    this.onZoom       = opts.onZoom       || null;
    this.renderText   = opts.renderText   || ((s) => { const d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML; });

    this.W = DEFAULT_W; this.H = DEFAULT_H;
    this.blocks   = [];
    this.edges    = [];
    this.zones    = [];              // translucent background zones (behind flow items)
    this.selected = new Set();
    this.anchorId = null;            // primary selection — edge source on shift-click
    this._selZone = null;            // id of the currently-selected zone (if any)
    this.zoneColor = '#5aa0d8';      // current colour for new zones

    this.zoom = 1; this.panX = 24; this.panY = 24;
    this.nextStraight = false;       // toggle: next edge straight vs curved
    this.nextDirected = true;        // toggle: next edge has an arrowhead

    this._clipboard  = null;
    this._history    = [];
    this._historyIdx = -1;
    this.active      = false;        // true while the FLOWCHART tab is visible
    this._editing    = null;         // block id currently being text-edited
    this._mouseScene = null;         // last pointer position in scene coords (for paste-at-cursor)

    this._buildDOM();
    this._initEvents();
    this._snapshot();                // baseline history entry
  }

  /* ══════════════════════════════════════════════════════════
     DOM
  ══════════════════════════════════════════════════════════ */
  _buildDOM() {
    /* ── Toolbar ──  (mounted into the tab-bar's centre third by the app,
       not inside .root). Icons only; the two edge toggles swap their icon to
       show the state they will produce next. ── */
    const tb = document.createElement('div');
    tb.className = 'tabtools nfc-toolbar';
    tb.innerHTML = `
      <button class="tabtool-btn" data-act="add-text" title="Add text block"><i class="ti ti-plus"></i></button>
      <button class="tabtool-btn" data-act="add-table" title="Add table block"><i class="ti ti-table"></i></button>
      <button class="tabtool-btn" data-act="add-zone" title="Add background zone"><i class="ti ti-square-plus"></i></button>
      <button class="tabtool-btn" data-act="t-line"  title="Next edge: curved / straight"><i class="ti ti-vector-spline"></i></button>
      <button class="tabtool-btn" data-act="t-arrow" title="Next edge: arrow on / off"><i class="ti ti-arrow-narrow-right"></i></button>
      <span class="tabtool-size">
        <input class="tabtool-num" data-act="w" type="number" min="200" step="20" title="Workspace width">
        <span class="tabtool-x">×</span>
        <input class="tabtool-num" data-act="h" type="number" min="200" step="20" title="Workspace height">
      </span>
      <span class="tabtool-zoom" data-act="zoom">100%</span>`;
    this.toolbar = tb;

    /* ── Canvas root (mounted into the pane body) ── */
    this.root = document.createElement('div');
    this.root.className = 'nfc-root';
    this.wrap = document.createElement('div');
    this.wrap.className = 'nfc-wrap';

    this.scene = document.createElement('div');
    this.scene.className = 'nfc-scene';

    this.boundary = document.createElement('div');
    this.boundary.className = 'nfc-boundary';

    // Zone layer sits behind the edges + blocks (just above the backdrop).
    this.zoneLayer = document.createElement('div');
    this.zoneLayer.className = 'nfc-zones';

    this.svg = svgEl('svg', { class: 'nfc-svg' });
    this.svg.style.overflow = 'visible';

    this.canvas = document.createElement('div');
    this.canvas.className = 'nfc-canvas';

    this.scene.appendChild(this.boundary);
    this.scene.appendChild(this.zoneLayer);
    this.scene.appendChild(this.svg);
    this.scene.appendChild(this.canvas);
    this.wrap.appendChild(this.scene);
    this.root.appendChild(this.wrap);

    /* Toolbar wiring */
    tb.addEventListener('click', e => {
      const btn = e.target.closest('[data-act]'); if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'add-text')  this.addText();
      else if (act === 'add-table') this.addTable();
      else if (act === 'add-zone') this.addZone(this.zoneColor);
      else if (act === 't-line')  this.toggleStraight();
      else if (act === 't-arrow') this.toggleDirected();
    });
    const wIn = tb.querySelector('[data-act="w"]');
    const hIn = tb.querySelector('[data-act="h"]');
    const commitSize = () => {
      const w = Math.max(200, parseInt(wIn.value, 10) || this.W);
      const h = Math.max(200, parseInt(hIn.value, 10) || this.H);
      this.setSize(w, h);
    };
    wIn.addEventListener('change', commitSize);
    hIn.addEventListener('change', commitSize);
    this._wIn = wIn; this._hIn = hIn;
    this._zoomLabel = tb.querySelector('[data-act="zoom"]');
  }

  /* ══════════════════════════════════════════════════════════
     PUBLIC API
  ══════════════════════════════════════════════════════════ */
  loadData(d) {
    d = d || {};
    this.W = Math.max(200, d.w || DEFAULT_W);
    this.H = Math.max(200, d.h || DEFAULT_H);
    this.blocks = cloneBlocks(d.blocks || []);
    this.edges  = cloneEdges (d.edges  || []);
    this.zones  = (d.zones || []).map(z => ({ ...z }));
    this.nextStraight = !!d.nextStraight;
    this.nextDirected = d.nextDirected !== false;   // default on
    if (d.view) { this.zoom = clamp(d.view.zoom || 1, MIN_ZOOM, MAX_ZOOM); this.panX = d.view.panX || 24; this.panY = d.view.panY || 24; }
    // Resolve display sources for external images.
    this.blocks.forEach(b => { if (b.type === 'image' && b.external) b._src = this.imageURL(b.file); });
    this.selected.clear(); this.anchorId = null; this._selZone = null;
    this._history = []; this._historyIdx = -1; this._snapshot();
    this._syncToolbar();
    this.render();
    this._applyTransform();
  }

  getData() {
    return {
      w: this.W, h: this.H,
      view: { zoom: this.zoom, panX: this.panX, panY: this.panY },
      nextStraight: this.nextStraight,
      nextDirected: this.nextDirected,
      blocks: this.blocks.map(b => {
        const o = { id: b.id, type: b.type, x: b.x, y: b.y, w: b.w, h: b.h };
        if (b.type === 'text')  o.text = b.text || '';
        if (b.type === 'table') o.table = deepCopy(b.table);
        if (b.type === 'image') {
          o.external = !!b.external;
          if (b.external) o.file = b.file; else o.src = b.src || '';
        }
        return o;
      }),
      edges: cloneEdges(this.edges),
      zones: this.zones.map(z => ({ id: z.id, x: z.x, y: z.y, w: z.w, h: z.h, color: z.color,
                                    label: z.label || '', labelSize: z.labelSize, labelAlpha: z.labelAlpha, fillAlpha: z.fillAlpha })),
    };
  }

  // Filenames of external images still in use (for rename/delete bookkeeping).
  externalImageFiles() {
    return this.blocks.filter(b => b.type === 'image' && b.external && b.file).map(b => b.file);
  }

  setActive(on) {
    this.active = !!on;
    // Re-render once attached: edge endpoints come from getBoundingClientRect,
    // which only returns real values now that the element is laid out.
    if (on) { this._clampView(); this._applyTransform(); this.render(); this._emitZoom(); }
  }

  setSize(w, h) {
    this.W = w; this.H = h;
    // Compaction: pull any block / zone now outside the boundary back in.
    const compact = o => {
      o.w = Math.min(o.w, this.W); o.h = Math.min(o.h, this.H);
      o.x = clamp(o.x, 0, this.W - o.w);
      o.y = clamp(o.y, 0, this.H - o.h);
    };
    this.blocks.forEach(compact);
    this.zones.forEach(compact);
    this._snapshot();
    this._syncToolbar();
    this._clampView();          // a smaller boundary may change the min zoom / pan range
    this.render();
    this._applyTransform();
    this._fire();
  }

  /* ── Viewport clamping (v5) ──────────────────────────────────
     The workspace boundary is also the scroll/zoom limit: you can't
     pan past its edges, nor zoom out past the point where it all fits. */
  _minZoomFit() {
    const r = this.wrap.getBoundingClientRect();
    const vpW = r.width || 1, vpH = r.height || 1;
    return clamp(Math.min(vpW / this.W, vpH / this.H), MIN_ZOOM, MAX_ZOOM);
  }
  _panBounds() {
    const r = this.wrap.getBoundingClientRect();
    const vpW = r.width || 1, vpH = r.height || 1;
    const sw = this.W * this.zoom, sh = this.H * this.zoom;
    const cx = (vpW - sw) / 2, cy = (vpH - sh) / 2;
    return {
      minX: sw <= vpW ? cx : vpW - sw, maxX: sw <= vpW ? cx : 0,
      minY: sh <= vpH ? cy : vpH - sh, maxY: sh <= vpH ? cy : 0,
    };
  }
  _clampView() {
    this.zoom = clamp(this.zoom, this._minZoomFit(), MAX_ZOOM);
    const b = this._panBounds();
    this.panX = clamp(this.panX, b.minX, b.maxX);
    this.panY = clamp(this.panY, b.minY, b.maxY);
    this._targetPanX = this.panX; this._targetPanY = this.panY;
  }

  toggleStraight() { this.nextStraight = !this.nextStraight; this._syncToolbar(); }
  toggleDirected() { this.nextDirected = !this.nextDirected; this._syncToolbar(); }

  addText() {
    const c = this._viewCenter();
    const w = 170, h = 72;
    const b = { id: uid(), type: 'text', text: '',
                x: snap(clamp(c.x - w/2, 0, this.W - w)),
                y: snap(clamp(c.y - h/2, 0, this.H - h)), w, h };
    this._snapshot();
    this.blocks.push(b);
    this.render();
    this._select([b.id]);
    this._fire();
    // Drop straight into editing.
    this._beginEdit(b.id);
  }

  addTable() {
    const c = this._viewCenter();
    const w = 200, h = 40;        // starts as a single one-line cell
    const b = { id: uid(), type: 'table',
                x: snap(clamp(c.x - w/2, 0, this.W - w)),
                y: snap(clamp(c.y - h/2, 0, this.H - h)), w, h,
                table: { r: [1], c: [1], cells: [[{ t: '' }]] } };
    this._snapshot();
    this.blocks.push(b);
    this.render();
    this._select([b.id]);
    this._fire();
    this._beginEditCell(b, [0, 0]);   // drop straight into the single cell
  }

  async pasteImageFromClipboard() {
    try {
      if (!navigator.clipboard || !navigator.clipboard.read) return;
      const items = await navigator.clipboard.read();
      for (const it of items) {
        const type = it.types.find(t => t.startsWith('image/'));
        if (type) {
          const blob = await it.getType(type);
          const dataUrl = await this._blobToDataURL(blob);
          await this.addImage(dataUrl);
          return;
        }
      }
    } catch { /* clipboard unavailable / no image */ }
  }

  async addImage(dataUrl) {
    const dims = await this._imageDims(dataUrl);
    // Fit within ~340px and the workspace.
    const maxW = Math.min(340, this.W - 20);
    let w = dims.w, h = dims.h;
    if (w > maxW) { h = h * (maxW / w); w = maxW; }
    if (h > this.H - 20) { w = w * ((this.H - 20) / h); h = this.H - 20; }
    w = Math.round(w); h = Math.round(h);
    const c = this._dropPoint();           // paste at the cursor
    const b = { id: uid(), type: 'image',
                x: snap(clamp(c.x - w/2, 0, this.W - w)),
                y: snap(clamp(c.y - h/2, 0, this.H - h)), w, h };

    const approxBytes = Math.floor((dataUrl.length - (dataUrl.indexOf(',') + 1)) * 0.75);
    if (approxBytes > INLINE_THRESHOLD && this.onImageWrite) {
      const imgid  = uid();
      const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      const file   = await this.onImageWrite(base64, imgid);
      if (file) { b.external = true; b.file = file; b._src = this.imageURL(file); }
      else      { b.external = false; b.src = dataUrl; }   // write failed → fall back to inline
    } else {
      b.external = false; b.src = dataUrl;
    }
    this._snapshot();
    this.blocks.push(b);
    this.render();
    this._select([b.id]);
    this._fire();
  }

  deleteSelected() {
    if (!this.selected.size && !this._selZone) return;
    this._snapshot();
    if (this.selected.size) {
      const ids = [...this.selected];
      this.blocks = this.blocks.filter(b => !ids.includes(b.id));
      this.edges  = this.edges.filter(e => !ids.includes(e.fromId) && !ids.includes(e.toId));
      this.selected.clear(); this.anchorId = null;
    }
    if (this._selZone) { this.zones = this.zones.filter(z => z.id !== this._selZone); this._selZone = null; }
    this.render();
    this._fire();
  }

  selectAll() { this._select(this.blocks.map(b => b.id)); }
  clearSelection() { this.selected.clear(); this.anchorId = null; this._selZone = null; this._renderSelection(); this._renderZones(); }

  copy() {
    const ids = [...this.selected]; if (!ids.length) return;
    const blocks = this.blocks.filter(b => ids.includes(b.id));
    const edges  = this.edges.filter(e => ids.includes(e.fromId) && ids.includes(e.toId));
    this._clipboard = { blocks: cloneBlocks(blocks), edges: cloneEdges(edges) };
  }

  paste() {
    if (!this._clipboard || !this._clipboard.blocks.length) return;
    this._snapshot();
    // Centre the pasted group on the cursor.
    const src = this._clipboard.blocks;
    const minX = Math.min(...src.map(b => b.x)),     minY = Math.min(...src.map(b => b.y));
    const maxX = Math.max(...src.map(b => b.x + b.w)), maxY = Math.max(...src.map(b => b.y + b.h));
    const drop = this._dropPoint();
    const dx = drop.x - (minX + maxX) / 2, dy = drop.y - (minY + maxY) / 2;
    const idMap = {};
    const nb = this._clipboard.blocks.map(b => {
      const id = uid(); idMap[b.id] = id;
      const c = { ...b, id, x: snap(clamp(b.x + dx, 0, this.W - b.w)), y: snap(clamp(b.y + dy, 0, this.H - b.h)) };
      if (c.table) c.table = deepCopy(c.table);
      if (c.type === 'image' && c.external) c._src = this.imageURL(c.file);
      return c;
    });
    const ne = this._clipboard.edges.map(e => ({ ...e, id: uid(), fromId: idMap[e.fromId], toId: idMap[e.toId] }));
    this.blocks.push(...nb);
    this.edges.push(...ne);
    this.render();
    this._select(nb.map(b => b.id));
    this._fire();
  }

  undo() { if (this._historyIdx <= 0) return; this._historyIdx--; this._restore(); }
  redo() { if (this._historyIdx >= this._history.length - 1) return; this._historyIdx++; this._restore(); }

  zoomPercent() { return Math.round(this.zoom * 100) + '%'; }

  /* ══════════════════════════════════════════════════════════
     HISTORY
  ══════════════════════════════════════════════════════════ */
  _snapshot() {
    this._history = this._history.slice(0, this._historyIdx + 1);
    this._history.push({ blocks: cloneBlocks(this.blocks), edges: cloneEdges(this.edges), zones: this.zones.map(z => ({ ...z })), W: this.W, H: this.H });
    if (this._history.length > UNDO_LIMIT) this._history.shift();
    this._historyIdx = this._history.length - 1;
  }
  _restore() {
    const s = this._history[this._historyIdx];
    this.blocks = cloneBlocks(s.blocks);
    this.edges  = cloneEdges(s.edges);
    this.zones  = (s.zones || []).map(z => ({ ...z }));
    this.W = s.W; this.H = s.H;
    this.blocks.forEach(b => { if (b.type === 'image' && b.external) b._src = this.imageURL(b.file); });
    this.selected.clear(); this.anchorId = null; this._selZone = null;
    this._syncToolbar();
    this.render();
    this._fire();
  }

  /* ══════════════════════════════════════════════════════════
     RENDERING
  ══════════════════════════════════════════════════════════ */
  render() {
    this.boundary.style.width  = this.W + 'px';
    this.boundary.style.height = this.H + 'px';
    this._renderZones();
    this._renderBlocks();
    this._renderEdges();   // also pins the SVG viewport to the workspace size
  }

  _renderBlocks() {
    const ids = new Set(this.blocks.map(b => b.id));
    this.canvas.querySelectorAll('.nfc-block').forEach(el => { if (!ids.has(el.dataset.id)) el.remove(); });
    for (const b of this.blocks) {
      let el = this.canvas.querySelector(`.nfc-block[data-id="${b.id}"]`);
      if (!el) { el = this._buildBlockEl(b); this.canvas.appendChild(el); this._wireBlockEl(el, b); }
      this._applyBlockGeom(b, el);
      el.classList.toggle('selected', this.selected.has(b.id));
      el.classList.toggle('anchor', this.anchorId === b.id);
      if (b.type === 'text' && this._editing !== b.id) {
        // Render LaTeX/markdown when idle (raw source shows only while editing).
        const t = el.querySelector('.nfc-text');
        if (t) t.innerHTML = this.renderText(b.text || '');
      }
      // (table layout happens in _applyBlockGeom, above)
      if (b.type === 'image') {
        const img = el.querySelector('img');
        const src = b.external ? (b._src || this.imageURL(b.file)) : b.src;
        if (img && img.getAttribute('src') !== src) img.setAttribute('src', src || '');
      }
    }
  }

  _buildBlockEl(b) {
    const el = document.createElement('div');
    el.className = 'nfc-block ' + b.type;
    el.dataset.id = b.id;
    if (b.type === 'text') {
      el.innerHTML = `<div class="nfc-text" spellcheck="false"></div>`;
    } else if (b.type === 'table') {
      el.innerHTML = `<div class="nfc-table"></div>`;
    } else {
      el.innerHTML = `<img draggable="false" alt="">`;
    }
    // Resize handles
    ['nw','n','ne','e','se','s','sw','w'].forEach(dir => {
      const h = document.createElement('div');
      h.className = 'nfc-handle h-' + dir; h.dataset.dir = dir;
      el.appendChild(h);
    });
    return el;
  }

  _applyBlockGeom(b, el) {
    el = el || this.canvas.querySelector(`.nfc-block[data-id="${b.id}"]`);
    if (!el) return;
    el.style.left   = b.x + 'px';
    el.style.top    = b.y + 'px';
    el.style.width  = b.w + 'px';
    el.style.height = b.h + 'px';
    if (b.type === 'table') this._layoutTable(b, el);   // tracks re-flow with the block size
  }

  _wireBlockEl(el, b) {
    const id = b.id;

    // Move / select
    el.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      if (e.target.classList.contains('nfc-handle')) return;       // resize handled separately
      if (this._editing === id) return;                            // editing → let text take the click
      e.stopPropagation();
      const block = this.blocks.find(x => x.id === id); if (!block) return;

      if (e.shiftKey) {
        // Shift-click creates an edge from the current anchor to this block.
        if (this.anchorId && this.anchorId !== id) { this._addEdge(this.anchorId, id); return; }
        // No anchor yet — make this the anchor.
        this._select([id]); return;
      }
      if (!this.selected.has(id)) this._select([id]);
      else this.anchorId = id;
      this._renderSelection();

      const ids = [...this.selected];
      const origins = {};
      ids.forEach(sid => { const sb = this.blocks.find(x => x.id === sid); if (sb) origins[sid] = { x: sb.x, y: sb.y }; });
      const sx = e.clientX, sy = e.clientY;
      let moved = false, snapped = false;
      const onMove = ev => {
        const dx = (ev.clientX - sx) / this.zoom, dy = (ev.clientY - sy) / this.zoom;
        if (!moved && (Math.abs(dx) > 2 || Math.abs(dy) > 2)) { moved = true; if (!snapped) { this._snapshot(); snapped = true; } }
        if (!moved) return;
        ids.forEach(sid => {
          const sb = this.blocks.find(x => x.id === sid); if (!sb || !origins[sid]) return;
          sb.x = snap(clamp(origins[sid].x + dx, 0, this.W - sb.w));
          sb.y = snap(clamp(origins[sid].y + dy, 0, this.H - sb.h));
          this._applyBlockGeom(sb);
        });
        this._renderEdges();
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        if (moved) this._fire();
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });

    // Double-click a text block to edit it.
    if (b.type === 'text') {
      el.addEventListener('dblclick', e => { e.stopPropagation(); this._beginEdit(id); });
    }

    // Resize handles
    el.querySelectorAll('.nfc-handle').forEach(h => {
      h.addEventListener('mousedown', e => this._startResize(e, id, h.dataset.dir));
    });
  }

  _beginEdit(id) {
    const block = this.blocks.find(x => x.id === id); if (!block || block.type !== 'text') return;
    const el = this.canvas.querySelector(`.nfc-block[data-id="${id}"]`); if (!el) return;
    const t = el.querySelector('.nfc-text'); if (!t) return;
    this._editing = id;
    this._select([id]);
    t.setAttribute('contenteditable', 'plaintext-only');
    t.classList.add('editing');
    t.focus();
    // Place caret at end.
    const range = document.createRange(); range.selectNodeContents(t); range.collapse(false);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);

    // Show raw source while editing.
    t.textContent = block.text || '';
    const onInput = () => { block.text = t.textContent; this._fitTextBlock(block, el); };
    const onBlur = () => {
      t.removeEventListener('input', onInput);
      t.removeEventListener('blur', onBlur);
      t.removeAttribute('contenteditable');
      t.classList.remove('editing');
      this._editing = null;
      block.text = t.textContent;
      t.innerHTML = this.renderText(block.text);   // back to rendered LaTeX/markdown
      this._fitTextBlock(block, el);               // fit to the rendered height
      this._snapshot();
      this._fire();
    };
    t.addEventListener('input', onInput);
    t.addEventListener('blur', onBlur);
    this._fitTextBlock(block, el);
  }

  // Size a text block's height to exactly fit its content — grows AND shrinks.
  // Measures the natural height by letting the inner element size to content.
  _fitTextBlock(block, el) {
    el = el || this.canvas.querySelector(`.nfc-block[data-id="${block.id}"]`); if (!el) return;
    const t = el.querySelector('.nfc-text'); if (!t) return;
    const prev = t.style.height;
    t.style.height = 'auto';                 // unconstrained → scrollHeight = real content height
    const contentH = t.scrollHeight;         // includes the text's own padding
    t.style.height = prev;                   // back to CSS height:100%
    const target = clamp(snap(contentH + 2), MIN_BLOCK_H, this.H - block.y);   // +2 = block border
    if (target !== block.h) { block.h = target; this._applyBlockGeom(block, el); this._renderEdges(); }
  }

  _startResize(e, id, dir) {
    if (e.button !== 0) return;
    e.stopPropagation(); e.preventDefault();
    const block = this.blocks.find(x => x.id === id); if (!block) return;
    this._snapshot();
    const sx = e.clientX, sy = e.clientY;
    const o = { x: block.x, y: block.y, w: block.w, h: block.h };
    const onMove = ev => {
      const ddx = (ev.clientX - sx) / this.zoom, ddy = (ev.clientY - sy) / this.zoom;
      let x = o.x, y = o.y, w = o.w, h = o.h;
      if (dir.includes('e')) w = o.w + ddx;
      if (dir.includes('s')) h = o.h + ddy;
      if (dir.includes('w')) { w = o.w - ddx; x = o.x + ddx; }
      if (dir.includes('n')) { h = o.h - ddy; y = o.y + ddy; }
      if (w < MIN_BLOCK_W) { if (dir.includes('w')) x = o.x + (o.w - MIN_BLOCK_W); w = MIN_BLOCK_W; }
      if (h < MIN_BLOCK_H) { if (dir.includes('n')) y = o.y + (o.h - MIN_BLOCK_H); h = MIN_BLOCK_H; }
      x = clamp(x, 0, this.W); y = clamp(y, 0, this.H);
      if (x + w > this.W) w = this.W - x;
      if (y + h > this.H) h = this.H - y;
      block.x = snap(x); block.y = snap(y); block.w = snap(w); block.h = snap(h);
      this._applyBlockGeom(block);
      this._renderEdges();
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      this._fire();
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  /* ══════════════════════════════════════════════════════════
     TABLE BLOCKS — a Word-like grid. Top-level rows/cols span the
     whole table; an individual cell can be split into sub-columns.
     A cell is a leaf {t} or a column-split {c:[weights], k:[cells]}.
     Cells accept LaTeX/markdown (rendered idle, raw while editing)
     and never wrap.
  ══════════════════════════════════════════════════════════ */
  _layoutTable(block, el) {
    const cont = el && el.querySelector('.nfc-table'); if (!cont) return;
    if (this._editCell && this._editCell.block === block) return;   // don't clobber an open editor
    cont.innerHTML = '';
    const T = block.table; if (!T) return;
    const W = block.w, H = block.h;
    const nr = T.r.length;
    const csum = T.c.reduce((a, b) => a + b, 0) || 1;
    // Rows are fixed at equal fractions of the height (not draggable).
    const rowH = H / nr;
    const colW = T.c.map(w => W * w / csum);
    const colX = []; { let x = 0; for (const w of colW) { colX.push(x); x += w; } }
    for (let r = 0; r < nr; r++)
      for (let c = 0; c < T.c.length; c++)
        this._renderCellNode(block, T.cells[r][c], { x: colX[c], y: r * rowH, w: colW[c], h: rowH }, [r, c], cont);
    // Column dividers only (full height); rows aren't resizable.
    for (let c = 0; c < T.c.length - 1; c++)
      cont.appendChild(this._tableDivider(block, 'v', colX[c] + colW[c], 0, H, () => T.c, c, W));
  }

  _renderCellNode(block, node, box, path, cont) {
    if (!node) return;
    if (node.t !== undefined) {
      const cell = document.createElement('div');
      cell.className = 'nfc-cell';
      cell.classList.toggle('hl', !!node.hl);
      cell.style.left = box.x + 'px'; cell.style.top = box.y + 'px';
      cell.style.width = box.w + 'px'; cell.style.height = box.h + 'px';
      cell.dataset.path = path.join(',');
      cell.innerHTML = `<div class="nfc-cell-in">${this.renderText(node.t)}</div>`;
      cell.addEventListener('dblclick', e => { e.stopPropagation(); this._beginEditCell(block, path); });
      cell.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); this._showCellMenu(e.clientX, e.clientY, block, path); });
      cont.appendChild(cell);
    } else if (node.k) {
      const sum = node.c.reduce((a, b) => a + b, 0) || 1;
      const widths = node.c.map(w => box.w * w / sum);
      let x = box.x;
      for (let i = 0; i < node.k.length; i++) {
        this._renderCellNode(block, node.k[i], { x, y: box.y, w: widths[i], h: box.h }, path.concat(i), cont);
        x += widths[i];
      }
      let bx = box.x;
      for (let i = 0; i < node.k.length - 1; i++) {
        bx += widths[i];
        cont.appendChild(this._tableDivider(block, 'v', bx, box.y, box.h, () => node.c, i, box.w));
      }
    }
  }

  _tableDivider(block, orient, pos, start, len, getW, index, totalPx) {
    const d = document.createElement('div');
    d.className = 'nfc-tdiv ' + orient;
    if (orient === 'v') { d.style.left = pos + 'px'; d.style.top = start + 'px'; d.style.height = len + 'px'; }
    else                { d.style.top  = pos + 'px'; d.style.left = start + 'px'; d.style.width = len + 'px'; }
    d.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      e.stopPropagation(); e.preventDefault();
      this._snapshot();
      const startPos = (orient === 'v') ? e.clientX : e.clientY;
      const w = getW();
      const sum = w.reduce((a, b) => a + b, 0) || 1;
      const a0 = w[index], b0 = w[index + 1], minF = sum * 0.04;
      const el = this.canvas.querySelector(`.nfc-block[data-id="${block.id}"]`);
      const onMove = ev => {
        const cur = (orient === 'v') ? ev.clientX : ev.clientY;
        let dw = ((cur - startPos) / this.zoom) / totalPx * sum;
        dw = clamp(dw, -(a0 - minF), (b0 - minF));
        w[index] = a0 + dw; w[index + 1] = b0 - dw;
        this._layoutTable(block, el);
      };
      const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); this._fire(); };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
    return d;
  }

  // Locate the array + index that holds the cell node at `path`.
  _cellHolder(T, path) {
    let arr = T.cells[path[0]], idx = path[1];
    for (let p = 2; p < path.length; p++) { arr = arr[idx].k; idx = path[p]; }
    return { arr, idx };
  }

  _beginEditCell(block, path) {
    const el = this.canvas.querySelector(`.nfc-block[data-id="${block.id}"]`); if (!el) return;
    const cell = el.querySelector(`.nfc-cell[data-path="${path.join(',')}"]`); if (!cell) return;
    const holder = this._cellHolder(block.table, path);
    const node = holder.arr[holder.idx]; if (!node || node.t === undefined) return;
    this._editing = block.id; this._editCell = { block, path };
    cell.classList.add('editing');
    cell.setAttribute('contenteditable', 'plaintext-only');
    cell.textContent = node.t || '';          // raw source while editing
    cell.focus();
    const range = document.createRange(); range.selectNodeContents(cell); range.collapse(false);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    const onInput = () => { node.t = cell.textContent.replace(/\n/g, ''); };
    const onKey   = e => { if (e.key === 'Enter') { e.preventDefault(); cell.blur(); } };
    const onBlur  = () => {
      cell.removeEventListener('input', onInput); cell.removeEventListener('keydown', onKey); cell.removeEventListener('blur', onBlur);
      node.t = cell.textContent.replace(/\n/g, '');
      cell.removeAttribute('contenteditable'); cell.classList.remove('editing');
      this._editing = null; this._editCell = null;
      this._snapshot();
      this._layoutTable(block, el);            // re-render rendered LaTeX
      this._fire();
    };
    cell.addEventListener('input', onInput);
    cell.addEventListener('keydown', onKey);
    cell.addEventListener('blur', onBlur);
  }

  /* ── Cell context menu ── */
  _ensureCellMenu() {
    if (this._cellMenu) return this._cellMenu;
    const menu = document.createElement('div');
    menu.className = 'nfc-ctx';
    menu.innerHTML = `
      <div class="nfc-ctx-item" data-op="row">Add row below</div>
      <div class="nfc-ctx-item" data-op="col">Add column right</div>
      <div class="nfc-ctx-item" data-op="split">Split cell</div>
      <div class="nfc-ctx-sep"></div>
      <div class="nfc-ctx-item" data-op="highlight">Highlight</div>`;
    document.body.appendChild(menu);
    menu.addEventListener('mousedown', e => e.stopPropagation());
    menu.addEventListener('click', e => {
      const it = e.target.closest('[data-op]'); if (!it) return;
      menu.classList.remove('open');
      const t = this._ctxTarget; if (!t) return;
      if (it.dataset.op === 'row') this._tableAddRow(t.block, t.path);
      else if (it.dataset.op === 'col') this._tableAddCol(t.block, t.path);
      else if (it.dataset.op === 'split') this._tableSplit(t.block, t.path);
      else if (it.dataset.op === 'highlight') this._tableToggleHighlight(t.block, t.path);
    });
    document.addEventListener('mousedown', () => menu.classList.remove('open'));
    document.addEventListener('wheel', () => menu.classList.remove('open'), { passive: true });
    this._cellMenu = menu;
    return menu;
  }
  _showCellMenu(x, y, block, path) {
    const menu = this._ensureCellMenu();
    this._ctxTarget = { block, path };
    // Reflect the cell's current highlight state in the menu item.
    const h = this._cellHolder(block.table, path);
    const node = h.arr[h.idx];
    const hlItem = menu.querySelector('[data-op="highlight"]');
    if (hlItem) hlItem.textContent = (node && node.hl) ? 'Remove highlight' : 'Highlight';
    menu.style.left = clamp(x, 0, window.innerWidth - 160) + 'px';
    menu.style.top  = clamp(y, 0, window.innerHeight - 130) + 'px';
    menu.classList.add('open');
  }

  /* ── Table operations ── */
  _tableAddRow(block, path) {
    const T = block.table, r = path[0], old = T.r.length;
    this._snapshot();
    T.cells.splice(r + 1, 0, T.c.map(() => ({ t: '' })));
    T.r.splice(r + 1, 0, T.r[r]);
    block.h = clamp(snap(block.h * (old + 1) / old), MIN_BLOCK_H, this.H - block.y);
    this._applyBlockGeom(block); this._renderEdges(); this._fire();
  }
  _tableAddCol(block, path) {
    const T = block.table, c = path[1], old = T.c.length;
    this._snapshot();
    for (let r = 0; r < T.cells.length; r++) T.cells[r].splice(c + 1, 0, { t: '' });
    T.c.splice(c + 1, 0, T.c[c]);
    block.w = clamp(snap(block.w * (old + 1) / old), MIN_BLOCK_W, this.W - block.x);
    this._applyBlockGeom(block); this._renderEdges(); this._fire();
  }
  _tableSplit(block, path) {
    const holder = this._cellHolder(block.table, path);
    const node = holder.arr[holder.idx];
    if (!node || node.t === undefined) return;     // only leaves split
    this._snapshot();
    holder.arr[holder.idx] = { c: [1, 1], k: [{ t: node.t || '' }, { t: '' }] };
    this._layoutTable(block, this.canvas.querySelector(`.nfc-block[data-id="${block.id}"]`));
    this._fire();
  }
  _tableToggleHighlight(block, path) {
    const holder = this._cellHolder(block.table, path);
    const node = holder.arr[holder.idx];
    if (!node || node.t === undefined) return;     // only leaves
    this._snapshot();
    node.hl = !node.hl;
    this._layoutTable(block, this.canvas.querySelector(`.nfc-block[data-id="${block.id}"]`));
    this._fire();
  }

  /* ── Edges ── */
  _addEdge(fromId, toId) {
    const a = this.blocks.find(b => b.id === fromId);
    const b = this.blocks.find(x => x.id === toId);
    if (!a || !b) return;
    const { fromSide, toSide } = this._nearestSides(a, b);
    this._snapshot();
    this.edges.push({ id: uid(), fromId, toId, fromSide, toSide, straight: this.nextStraight, directed: this.nextDirected });
    this._renderEdges();
    this._fire();
  }

  _nearestSides(a, b) {
    const acx = a.x + a.w/2, acy = a.y + a.h/2;
    const bcx = b.x + b.w/2, bcy = b.y + b.h/2;
    const dx = bcx - acx, dy = bcy - acy;
    if (Math.abs(dx) >= Math.abs(dy)) {
      return dx >= 0 ? { fromSide: 'right', toSide: 'left' } : { fromSide: 'left', toSide: 'right' };
    }
    return dy >= 0 ? { fromSide: 'bottom', toSide: 'top' } : { fromSide: 'top', toSide: 'bottom' };
  }

  // A block's position/size in SCENE coordinates. offsetLeft/Top/Width/Height
  // are layout values relative to the canvas (which shares the SVG's origin and
  // is unscaled before the scene transform), so they map 1:1 to the SVG's
  // viewBox — endpoints land exactly on the block with no rounding/gap.
  _blockSceneRect(id) {
    const el = this.canvas.querySelector(`.nfc-block[data-id="${id}"]`);
    if (!el) { const b = this.blocks.find(x => x.id === id); return b ? { x: b.x, y: b.y, w: b.w, h: b.h } : null; }
    return { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight };
  }
  _sideOf(r, side) {
    // Pull the point ~1px into the block along the side normal: the opaque block
    // sits above the SVG, so the line tucks just under the border and connects
    // flush with no antialiasing hairline gap.
    const cx = r.x + r.w/2, cy = r.y + r.h/2, IN = 1;
    return {
      top:    { x: cx,            y: r.y + IN },
      bottom: { x: cx,            y: r.y + r.h - IN },
      left:   { x: r.x + IN,      y: cy },
      right:  { x: r.x + r.w - IN, y: cy },
    }[side] || { x: cx, y: cy };
  }

  _renderEdges() {
    // Pin the SVG's viewport to the whole workspace so no edge segment is
    // clipped by its default 300×150 box (the real cause of "missing" edges).
    this.svg.setAttribute('width', this.W);
    this.svg.setAttribute('height', this.H);
    this.svg.setAttribute('viewBox', `0 0 ${this.W} ${this.H}`);
    this.svg.style.width = this.W + 'px';
    this.svg.style.height = this.H + 'px';
    this.svg.innerHTML = '';
    const cache = {};
    const rect = id => (id in cache ? cache[id] : (cache[id] = this._blockSceneRect(id)));
    for (const e of this.edges) {
      const r1 = rect(e.fromId), r2 = rect(e.toId);
      if (!r1 || !r2) continue;
      const p1 = this._sideOf(r1, e.fromSide);
      const p2 = this._sideOf(r2, e.toSide);
      const d  = e.straight ? `M${p1.x},${p1.y} L${p2.x},${p2.y}` : this._curve(p1, p2, e.fromSide, e.toSide);

      const g = svgEl('g', { class: 'nfc-conn-group' });
      const vis = svgEl('path', { class: 'nfc-conn', d });
      g.appendChild(vis);

      if (e.directed) {
        const dx = p2.x - p1.x, dy = p2.y - p1.y, len = Math.sqrt(dx*dx + dy*dy) || 1;
        const ux = dx/len, uy = dy/len, ax = p2.x - ux*9, ay = p2.y - uy*9;
        const arrow = svgEl('polygon', { class: 'nfc-arrow', points: `${p2.x},${p2.y} ${ax-uy*5},${ay+ux*5} ${ax+uy*5},${ay-ux*5}` });
        g.appendChild(arrow);
      }

      const mx = (p1.x+p2.x)/2, my = (p1.y+p2.y)/2;
      const del = svgEl('g', { class: 'nfc-conn-del', transform: `translate(${mx},${my})` });
      del.appendChild(svgEl('circle', { r: '7', fill: '#1e1c15', stroke: '#cc4444', 'stroke-width': '1' }));
      del.appendChild(svgEl('line', { x1: '-3', y1: '-3', x2: '3', y2: '3', stroke: '#cc4444', 'stroke-width': '1.5', 'stroke-linecap': 'round' }));
      del.appendChild(svgEl('line', { x1: '3', y1: '-3', x2: '-3', y2: '3', stroke: '#cc4444', 'stroke-width': '1.5', 'stroke-linecap': 'round' }));
      del.style.opacity = '0'; del.style.cursor = 'pointer';
      g.appendChild(del);

      const hit = svgEl('path', { class: 'nfc-conn-hit', d, fill: 'none', stroke: 'transparent', 'stroke-width': '16' });
      g.appendChild(hit);

      g.addEventListener('mouseenter', () => { vis.classList.add('hover'); del.style.opacity = '1'; });
      g.addEventListener('mouseleave', () => { vis.classList.remove('hover'); del.style.opacity = '0'; });
      const doDel = ev => { ev.stopPropagation(); this._snapshot(); this.edges = this.edges.filter(x => x.id !== e.id); this._renderEdges(); this._fire(); };
      hit.addEventListener('click', doDel);
      del.addEventListener('click', doDel);

      this.svg.appendChild(g);
    }
  }

  _curve(p1, p2, fromSide, toSide) {
    // Control points pushed out from the chosen sides for a tidy bezier.
    const K = 0.5;
    const off = side => {
      const d = Math.max(40, Math.abs(p2.x - p1.x) * K, Math.abs(p2.y - p1.y) * K);
      return { top: [0,-d], bottom: [0,d], left: [-d,0], right: [d,0] }[side] || [0,0];
    };
    const [ox1, oy1] = off(fromSide), [ox2, oy2] = off(toSide);
    return `M${p1.x},${p1.y} C${p1.x+ox1},${p1.y+oy1} ${p2.x+ox2},${p2.y+oy2} ${p2.x},${p2.y}`;
  }

  /* ── Selection helpers ── */
  _select(ids) {
    this.selected.clear();
    ids.forEach(id => this.selected.add(id));
    this.anchorId = ids.length ? ids[0] : null;
    if (this._selZone) { this._selZone = null; this._renderZones(); }   // blocks and zones don't co-select
    this._renderSelection();
  }
  _renderSelection() {
    this.canvas.querySelectorAll('.nfc-block').forEach(el => {
      el.classList.toggle('selected', this.selected.has(el.dataset.id));
      el.classList.toggle('anchor', this.anchorId === el.dataset.id);
    });
  }

  /* ══════════════════════════════════════════════════════════
     ZONES — translucent background regions (behind flow items).
     Only their border (edge strips) is interactive; the body is
     click-through so blocks behind stay usable.
  ══════════════════════════════════════════════════════════ */
  addZone(color) {
    const c = this._viewCenter();
    const w = 240, h = 160;
    const z = { id: uid(), color: color || this.zoneColor,
                x: snap(clamp(c.x - w/2, 0, this.W - w)),
                y: snap(clamp(c.y - h/2, 0, this.H - h)), w, h,
                label: '', labelSize: 24, labelAlpha: 0.85, fillAlpha: 0.09 };
    this._snapshot();
    this.zones.push(z);
    this._renderZones();
    this._selectZone(z.id);
    this._fire();
  }

  _selectZone(id) {
    this.selected.clear(); this.anchorId = null; this._renderSelection();
    this._selZone = id;
    this._renderZones();
  }

  _renderZones() {
    const ids = new Set(this.zones.map(z => z.id));
    this.zoneLayer.querySelectorAll('.nfc-zone').forEach(el => { if (!ids.has(el.dataset.id)) el.remove(); });
    for (const z of this.zones) {
      let el = this.zoneLayer.querySelector(`.nfc-zone[data-id="${z.id}"]`);
      if (!el) { el = this._buildZoneEl(z); this.zoneLayer.appendChild(el); this._wireZoneEl(el, z); }
      el.style.left = z.x + 'px'; el.style.top = z.y + 'px';
      el.style.width = z.w + 'px'; el.style.height = z.h + 'px';
      el.style.background  = hexToRgba(z.color, z.fillAlpha != null ? z.fillAlpha : 0.09);
      el.style.borderColor = hexToRgba(z.color, this._selZone === z.id ? 0.66 : 0.35);
      el.style.color = z.color;
      el.classList.toggle('selected', this._selZone === z.id);
      // Region label — bottom-left, bold, coloured like the region but far more opaque.
      const lbl = el.querySelector('.nfc-zone-label');
      if (lbl) {
        lbl.textContent = z.label || '';
        lbl.style.display = z.label ? '' : 'none';
        lbl.style.fontSize = (z.labelSize != null ? z.labelSize : 24) + 'px';
        lbl.style.color = hexToRgba(z.color, z.labelAlpha != null ? z.labelAlpha : 0.85);
      }
    }
  }

  _buildZoneEl(z) {
    const el = document.createElement('div');
    el.className = 'nfc-zone';
    el.dataset.id = z.id;
    const lbl = document.createElement('div'); lbl.className = 'nfc-zone-label'; el.appendChild(lbl);
    ['n','e','s','w'].forEach(s => { const e = document.createElement('div'); e.className = 'nfc-zone-edge e-' + s; el.appendChild(e); });
    ['nw','n','ne','e','se','s','sw','w'].forEach(dir => { const h = document.createElement('div'); h.className = 'nfc-handle h-' + dir; h.dataset.dir = dir; el.appendChild(h); });
    return el;
  }

  _wireZoneEl(el, z) {
    const id = z.id;
    // Drag-move from any edge strip.
    el.querySelectorAll('.nfc-zone-edge').forEach(edge => {
      edge.addEventListener('mousedown', e => {
        if (e.button !== 0) return;
        e.stopPropagation();
        this._selectZone(id);
        const zone = this.zones.find(x => x.id === id); if (!zone) return;
        const sx = e.clientX, sy = e.clientY, ox = zone.x, oy = zone.y;
        let moved = false, snapped = false;
        const onMove = ev => {
          const dx = (ev.clientX - sx) / this.zoom, dy = (ev.clientY - sy) / this.zoom;
          if (!moved && (Math.abs(dx) > 2 || Math.abs(dy) > 2)) { moved = true; if (!snapped) { this._snapshot(); snapped = true; } }
          if (!moved) return;
          zone.x = snap(clamp(ox + dx, 0, this.W - zone.w));
          zone.y = snap(clamp(oy + dy, 0, this.H - zone.h));
          this._renderZones();
        };
        const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); if (moved) this._fire(); };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      });
    });
    // Resize from the skeleton handles.
    el.querySelectorAll('.nfc-handle').forEach(h => {
      h.addEventListener('mousedown', e => this._startZoneResize(e, id, h.dataset.dir));
    });
    // Right-click an edge (or handle) to open the region menu (label + opacity).
    el.querySelectorAll('.nfc-zone-edge, .nfc-handle').forEach(hit => {
      hit.addEventListener('contextmenu', e => {
        e.preventDefault(); e.stopPropagation();
        this._selectZone(id);
        this._showZoneMenu(e.clientX, e.clientY, id);
      });
    });
  }

  /* ── Region (zone) menu: label name, label size, label + region opacity ── */
  _zoneById(id) { return this.zones.find(z => z.id === id); }

  _zmBeginEdit() { if (!this._zmDirty) { this._snapshot(); this._zmDirty = true; } }

  _ensureZoneMenu() {
    if (this._zoneMenu) return this._zoneMenu;
    const m = document.createElement('div');
    m.className = 'nfc-zonemenu';
    m.innerHTML = `
      <input class="nfc-zm-name" type="text" placeholder="Region label" spellcheck="false">
      <div class="nfc-zm-row">
        <span class="nfc-zm-lab">Colour</span>
        <input class="nfc-zm-color" type="color" data-zm="color">
      </div>
      <div class="nfc-zm-row">
        <span class="nfc-zm-lab">Label size</span>
        <button class="nfc-zm-btn" data-zm="dec" title="Smaller">&#8722;</button>
        <span class="nfc-zm-val" data-zm="size">24</span>
        <button class="nfc-zm-btn" data-zm="inc" title="Larger">+</button>
      </div>
      <div class="nfc-zm-row">
        <span class="nfc-zm-lab">Label opacity</span>
        <input class="nfc-zm-slider" type="range" min="0.2" max="1" step="0.05" data-zm="lalpha">
      </div>
      <div class="nfc-zm-row">
        <span class="nfc-zm-lab">Region opacity</span>
        <input class="nfc-zm-slider" type="range" min="0" max="0.18" step="0.01" data-zm="falpha">
      </div>`;
    document.body.appendChild(m);
    m.addEventListener('mousedown', e => e.stopPropagation());   // don't close when interacting

    const name = m.querySelector('.nfc-zm-name');
    name.addEventListener('input', () => { const z = this._zoneById(this._zmTarget); if (!z) return; this._zmBeginEdit(); z.label = name.value; this._renderZones(); this._fire(); });
    name.addEventListener('keydown', e => { if (e.key === 'Enter') m.classList.remove('open'); });

    m.querySelector('[data-zm="color"]').addEventListener('input', e => { const z = this._zoneById(this._zmTarget); if (!z) return; this._zmBeginEdit(); z.color = e.target.value; this._renderZones(); this._fire(); });
    m.querySelector('[data-zm="dec"]').addEventListener('click', () => this._zoneLabelSize(-2));
    m.querySelector('[data-zm="inc"]').addEventListener('click', () => this._zoneLabelSize(+2));
    m.querySelector('[data-zm="lalpha"]').addEventListener('input', e => { const z = this._zoneById(this._zmTarget); if (!z) return; this._zmBeginEdit(); z.labelAlpha = parseFloat(e.target.value); this._renderZones(); this._fire(); });
    m.querySelector('[data-zm="falpha"]').addEventListener('input', e => { const z = this._zoneById(this._zmTarget); if (!z) return; this._zmBeginEdit(); z.fillAlpha = parseFloat(e.target.value); this._renderZones(); this._fire(); });

    document.addEventListener('mousedown', () => m.classList.remove('open'));
    document.addEventListener('wheel', () => m.classList.remove('open'), { passive: true });
    this._zoneMenu = m;
    return m;
  }

  _zoneLabelSize(delta) {
    const z = this._zoneById(this._zmTarget); if (!z) return;
    this._zmBeginEdit();
    z.labelSize = clamp((z.labelSize != null ? z.labelSize : 24) + delta, 8, 120);
    const v = this._zoneMenu && this._zoneMenu.querySelector('[data-zm="size"]'); if (v) v.textContent = z.labelSize;
    this._renderZones(); this._fire();
  }

  _showZoneMenu(x, y, id) {
    const m = this._ensureZoneMenu();
    const z = this._zoneById(id); if (!z) return;
    this._zmTarget = id; this._zmDirty = false;
    m.querySelector('[data-zm="color"]').value   = z.color || '#5aa0d8';
    m.querySelector('.nfc-zm-name').value        = z.label || '';
    m.querySelector('[data-zm="size"]').textContent = (z.labelSize != null ? z.labelSize : 24);
    m.querySelector('[data-zm="lalpha"]').value  = (z.labelAlpha != null ? z.labelAlpha : 0.85);
    m.querySelector('[data-zm="falpha"]').value  = (z.fillAlpha  != null ? z.fillAlpha  : 0.09);
    m.style.left = clamp(x, 0, window.innerWidth  - 240) + 'px';
    m.style.top  = clamp(y, 0, window.innerHeight - 190) + 'px';
    m.classList.add('open');
    setTimeout(() => m.querySelector('.nfc-zm-name').focus(), 30);
  }

  _startZoneResize(e, id, dir) {
    if (e.button !== 0) return;
    e.stopPropagation(); e.preventDefault();
    const zone = this.zones.find(x => x.id === id); if (!zone) return;
    this._selectZone(id);
    this._snapshot();
    const sx = e.clientX, sy = e.clientY;
    const o = { x: zone.x, y: zone.y, w: zone.w, h: zone.h };
    const MINZ = 40;
    const onMove = ev => {
      const ddx = (ev.clientX - sx) / this.zoom, ddy = (ev.clientY - sy) / this.zoom;
      let x = o.x, y = o.y, w = o.w, h = o.h;
      if (dir.includes('e')) w = o.w + ddx;
      if (dir.includes('s')) h = o.h + ddy;
      if (dir.includes('w')) { w = o.w - ddx; x = o.x + ddx; }
      if (dir.includes('n')) { h = o.h - ddy; y = o.y + ddy; }
      if (w < MINZ) { if (dir.includes('w')) x = o.x + (o.w - MINZ); w = MINZ; }
      if (h < MINZ) { if (dir.includes('n')) y = o.y + (o.h - MINZ); h = MINZ; }
      x = clamp(x, 0, this.W); y = clamp(y, 0, this.H);
      if (x + w > this.W) w = this.W - x;
      if (y + h > this.H) h = this.H - y;
      zone.x = snap(x); zone.y = snap(y); zone.w = snap(w); zone.h = snap(h);
      this._renderZones();
    };
    const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); this._fire(); };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  /* ══════════════════════════════════════════════════════════
     VIEW TRANSFORM + EVENTS
  ══════════════════════════════════════════════════════════ */
  _applyTransform() {
    this.scene.style.transform = `translate(${this.panX}px,${this.panY}px) scale(${this.zoom})`;
    this._emitZoom();
  }
  _emitZoom() { if (this._zoomLabel) this._zoomLabel.textContent = this.zoomPercent(); if (this.onZoom) this.onZoom(this.zoomPercent()); }

  _viewCenter() {
    const r = this.wrap.getBoundingClientRect();
    return { x: (r.width/2 - this.panX) / this.zoom, y: (r.height/2 - this.panY) / this.zoom };
  }
  _clientToScene(cx, cy) {
    const r = this.wrap.getBoundingClientRect();
    return { x: (cx - r.left - this.panX) / this.zoom, y: (cy - r.top - this.panY) / this.zoom };
  }
  // Where to drop a pasted item: the pointer if it's over the canvas, else centre.
  _dropPoint() { return this._mouseScene || this._viewCenter(); }

  _initEvents() {
    this._targetPanX = this.panX; this._targetPanY = this.panY; this._rafPan = null;

    // Track the pointer in scene coords so paste lands at the cursor.
    this.wrap.addEventListener('mousemove', e => { this._mouseScene = this._clientToScene(e.clientX, e.clientY); }, { passive: true });
    this.wrap.addEventListener('mouseleave', () => { this._mouseScene = null; });
    const tick = () => {
      const dx = this._targetPanX - this.panX, dy = this._targetPanY - this.panY;
      if (Math.abs(dx) < 0.2 && Math.abs(dy) < 0.2) { this.panX = this._targetPanX; this.panY = this._targetPanY; this._rafPan = null; this._applyTransform(); return; }
      this.panX += dx*LERP; this.panY += dy*LERP; this._applyTransform();
      this._rafPan = requestAnimationFrame(tick);
    };

    this.wrap.addEventListener('wheel', e => {
      e.preventDefault();
      if (e.ctrlKey) {
        const r = this.wrap.getBoundingClientRect();
        const mx = e.clientX - r.left, my = e.clientY - r.top;
        const before = this.zoom;
        // Can't zoom out past the point where the whole boundary fits.
        this.zoom = clamp(this.zoom + (e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP), this._minZoomFit(), MAX_ZOOM);
        this.panX = mx - (mx - this.panX) * (this.zoom / before);
        this.panY = my - (my - this.panY) * (this.zoom / before);
        const b = this._panBounds();
        this.panX = clamp(this.panX, b.minX, b.maxX);
        this.panY = clamp(this.panY, b.minY, b.maxY);
        this._targetPanX = this.panX; this._targetPanY = this.panY;
        this._applyTransform();
      } else {
        let raw = e.deltaY; if (e.deltaMode === 1) raw *= 20; if (e.deltaMode === 2) raw *= 400;
        const amt = raw * PAN_SPEED;
        if (e.shiftKey) this._targetPanX -= amt; else this._targetPanY -= amt;
        // Keep scrolling within the boundary.
        const b = this._panBounds();
        this._targetPanX = clamp(this._targetPanX, b.minX, b.maxX);
        this._targetPanY = clamp(this._targetPanY, b.minY, b.maxY);
        if (!this._rafPan) this._rafPan = requestAnimationFrame(tick);
      }
    }, { passive: false });

    // Rubber-band select on empty space. A plain background click also commits
    // any in-progress text edit and clears the selection (v5).
    this.wrap.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      if (e.target.closest('.nfc-block')) return;
      if (this._editing) {
        const ed = this.canvas.querySelector('.editing');   // open text block or table cell
        if (ed) ed.blur();                     // preventDefault below would otherwise keep focus
      }
      e.preventDefault();
      this._startRubberBand(e);
    });

    // Keyboard — capture phase + stopImmediatePropagation so the project
    // flowchart's document-level handler never double-fires while a note
    // flowchart is the active tab.
    document.addEventListener('keydown', e => {
      if (!this.active) return;
      if (this._editing) return;                                   // editing text → native behaviour
      const ae = document.activeElement, tag = ae?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea') return;
      if (ae && (ae.isContentEditable || ae.closest?.('.cm-editor'))) return;

      const ctrl = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      // `stop` blocks the project flowchart's own document handler (bubble
      // phase) from double-firing; `prevent` suppresses the browser default.
      let stop = true, prevent = true;
      if (ctrl && k === 'z' && !e.shiftKey) this.undo();
      else if (ctrl && (k === 'y' || (k === 'z' && e.shiftKey))) this.redo();
      else if (ctrl && k === 'a') this.selectAll();
      else if (ctrl && k === 'c') this.copy();
      else if (ctrl && k === 'x') { this.copy(); this.deleteSelected(); }
      else if (ctrl && k === 'v') {
        // Block the project handler either way; only preventDefault when we
        // paste internally — otherwise let the native 'paste' event fire so an
        // image from the system clipboard can be dropped in.
        if (this._clipboard && this._clipboard.blocks.length) this.paste();
        else prevent = false;
      }
      else if (e.key === 'Delete' || e.key === 'Backspace') this.deleteSelected();
      else if (e.key === 'Escape') this.clearSelection();
      else { stop = false; prevent = false; }
      if (stop)    e.stopImmediatePropagation();
      if (prevent) e.preventDefault();
    }, true);

    // System-clipboard image paste (Ctrl+V with an image).
    document.addEventListener('paste', e => {
      if (!this.active || this._editing) return;
      const items = e.clipboardData && e.clipboardData.items; if (!items) return;
      for (const it of items) {
        if (it.type && it.type.startsWith('image/')) {
          const file = it.getAsFile(); if (!file) continue;
          e.preventDefault();
          this._blobToDataURL(file).then(url => this.addImage(url));
          return;
        }
      }
    }, true);
  }

  _startRubberBand(e) {
    if (!e.shiftKey) this.clearSelection();
    const r = this.wrap.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    const band = document.createElement('div');
    band.className = 'nfc-band';
    band.style.cssText = `left:${sx}px;top:${sy}px;width:0;height:0;`;
    this.wrap.appendChild(band);
    const onMove = ev => {
      const mx = ev.clientX - r.left, my = ev.clientY - r.top;
      band.style.left = Math.min(mx, sx) + 'px'; band.style.top = Math.min(my, sy) + 'px';
      band.style.width = Math.abs(mx - sx) + 'px'; band.style.height = Math.abs(my - sy) + 'px';
    };
    const onUp = ev => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      const bRect = band.getBoundingClientRect(); band.remove();
      if (bRect.width < 4 && bRect.height < 4) { this.clearSelection(); return; }
      const hit = [];
      for (const b of this.blocks) {
        const bx1 = b.x*this.zoom + this.panX + r.left, by1 = b.y*this.zoom + this.panY + r.top;
        const bx2 = bx1 + b.w*this.zoom, by2 = by1 + b.h*this.zoom;
        if (bx2 >= bRect.left && bx1 <= bRect.right && by2 >= bRect.top && by1 <= bRect.bottom) hit.push(b.id);
      }
      if (ev.shiftKey) hit.forEach(id => this.selected.add(id));
      else { this.selected.clear(); hit.forEach(id => this.selected.add(id)); }
      this.anchorId = hit[0] || this.anchorId || null;
      this._renderSelection();
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  /* ── Misc helpers ── */
  _syncToolbar() {
    if (this._wIn) this._wIn.value = this.W;
    if (this._hIn) this._hIn.value = this.H;
    // Each toggle's icon shows the style it will produce on the next edge.
    const lineIcon  = this.toolbar.querySelector('[data-act="t-line"] i');
    const arrowIcon = this.toolbar.querySelector('[data-act="t-arrow"] i');
    if (lineIcon)  lineIcon.className  = 'ti ' + (this.nextStraight ? 'ti-line'              : 'ti-vector-spline');
    if (arrowIcon) arrowIcon.className = 'ti ' + (this.nextDirected ? 'ti-arrow-narrow-right' : 'ti-minus');
    const lineBtn  = this.toolbar.querySelector('[data-act="t-line"]');
    const arrowBtn = this.toolbar.querySelector('[data-act="t-arrow"]');
    if (lineBtn)  lineBtn.title  = this.nextStraight ? 'Next edge: straight (click for curved)' : 'Next edge: curved (click for straight)';
    if (arrowBtn) arrowBtn.title = this.nextDirected ? 'Next edge: arrow (click for none)'      : 'Next edge: no arrow (click for arrow)';
  }

  _fire() { if (this.onChange) this.onChange(); }

  _blobToDataURL(blob) {
    return new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(blob); });
  }
  _imageDims(dataUrl) {
    return new Promise(res => { const im = new Image(); im.onload = () => res({ w: im.naturalWidth || 160, h: im.naturalHeight || 100 }); im.onerror = () => res({ w: 160, h: 100 }); im.src = dataUrl; });
  }
}

window.NoteFlowChart = NoteFlowChart;
})();
