/* ============================================================
   PROCESS STACK WORKSPACE — flowchart.js
============================================================ */
(function () {
'use strict';

function uid() { return Math.random().toString(36).slice(2, 10); }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function svgEl(tag, attrs = {}) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

const MIN_ZOOM   = 0.15;
const MAX_ZOOM   = 3.0;
const ZOOM_STEP  = 0.08;
const GRID       = 2;
const UNDO_LIMIT = 60;
const MIN_DATA_W = 60;     // smallest a data/table block may shrink to
const ROW_H      = 28;     // fixed height per table row (each new row adds one)

function snap(v) { return Math.round(v / GRID) * GRID; }
function deepCopy(o) { return JSON.parse(JSON.stringify(o)); }
function escapeHtml(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

/* ── Block definitions ──────────────────────────────────────
   Pin: tiny circle, 16×16, single center connection point.
   Data: a small editable table grid (rows/cols, cell split,
   highlight) — behaves like the note flowchart's table blocks.
─────────────────────────────────────────────────────────── */
const BLOCK_DEFS = {
  process: { label: 'Process Stack', icon: 'ti-stack-2',   color: '#E9C02B', width: 160, height: 54 },
  basic:   { label: 'Basic Block',   icon: 'ti-box',       color: '#5a8a6a', width: 140, height: 44 },
  data:    { label: 'Data',          icon: 'ti-database',  color: '#6a7a8a', width: 150, height: 34 },
  pin:     { label: '',              icon: '',              color: '#7a6a9a', width: 16,  height: 16 },
};

// A data block without a table (older saves) gets a one-cell grid seeded with
// its old label so nothing is lost.
function _ensureDataTable(b) {
  if (b.type === 'data' && !b.table) {
    b.table = { r: [1], c: [1], cells: [[{ t: b.label || '' }]] };
  }
}

/* ── Clone helpers (deep-copy tables so undo snapshots don't share cells) ── */
const cloneBlocks = bs => bs.map(b => (b.table ? { ...b, table: deepCopy(b.table) } : { ...b }));
const cloneConns  = cs => cs.map(c => ({ ...c }));
const cloneState  = (bs, cs) => ({ blocks: cloneBlocks(bs), connections: cloneConns(cs) });

class FlowChart {
  constructor(wrapEl, canvasEl, svgEl_) {
    this.wrap        = wrapEl;
    this.canvas      = canvasEl;
    this.svg         = svgEl_;
    this.blocks      = [];
    this.connections = [];
    this.selected    = new Set();
    this.zoom        = 1;
    this.panX        = 0;
    this.panY        = 0;
    this._ctxBlockId = null;
    this._clipboard  = null;
    this._history    = [];
    this._historyIdx = -1;

    this.onSelect      = null;
    this.onOpenStack   = null;
    this.onBlockChange = null;
    this.onZoomChange  = null;

    this._initEvents();
  }

  /* ══════════════════════════════════════════════════════════
     PUBLIC API
  ══════════════════════════════════════════════════════════ */

  loadData(data) {
    this.blocks      = cloneBlocks(data.blocks      || []);
    this.connections = cloneConns (data.connections || []);
    this.blocks.forEach(_ensureDataTable);
    this.selected.clear();
    this._history    = [cloneState(this.blocks, this.connections)];
    this._historyIdx = 0;
    this.render();
  }

  getData() { return { blocks: this.blocks, connections: this.connections }; }

  addBlock(type, x, y) {
    const def  = BLOCK_DEFS[type];
    const snap = v => Math.round(v / GRID) * GRID;
    const block = {
      id: uid(), type,
      x: snap(x - def.width/2),
      y: snap(y - def.height/2),
      w: def.width, h: def.height,
      label: type === 'pin' ? '' : def.label,
      desc:  '',
    };
    if (type === 'process') block.stackId = null;
    if (type === 'data')    { block.table = { r: [1], c: [1], cells: [[{ t: '' }]] }; block.h = ROW_H; }
    this._pushHistory();
    this.blocks.push(block);
    this.render();
    this._setSelection([block.id]);
    this._fireChange();
    if (type === 'data') this._beginEditCell(block, [0, 0]);   // drop into the cell
    return block;
  }

  deleteSelected() {
    if (!this.selected.size) return;
    this._pushHistory();
    const ids = [...this.selected];
    this.blocks      = this.blocks.filter(b => !ids.includes(b.id));
    this.connections = this.connections.filter(c => !ids.includes(c.fromId) && !ids.includes(c.toId));
    this.selected.clear();
    this.render();
    if (this.onSelect) this.onSelect(null);
    this._fireChange();
  }

  /* ── Copy / Paste ── */
  copy() {
    const ids = [...this.selected]; if (!ids.length) return;
    const blocks      = this.blocks.filter(b => ids.includes(b.id));
    const connections = this.connections.filter(c => ids.includes(c.fromId) && ids.includes(c.toId));
    this._clipboard = cloneState(blocks, connections);
  }

  paste() {
    if (!this._clipboard?.blocks.length) return;
    this._pushHistory();
    const OFFSET = 24, idMap = {};
    const newBlocks = this._clipboard.blocks.map(b => {
      const newId = uid(); idMap[b.id] = newId;
      return { ...b, id: newId, x: b.x + OFFSET, y: b.y + OFFSET };
    });
    const newConns = this._clipboard.connections.map(c => ({
      ...c, id: uid(), fromId: idMap[c.fromId] || c.fromId, toId: idMap[c.toId] || c.toId,
    }));
    this.blocks.push(...newBlocks);
    this.connections.push(...newConns);
    this.selected.clear();
    newBlocks.forEach(b => this.selected.add(b.id));
    this.render();
    if (this.onSelect) this.onSelect(newBlocks[0] || null);
    this._fireChange();
  }

  /* ── Undo / Redo ── */
  undo() { if (this._historyIdx <= 0) return; this._historyIdx--; this._restoreHistory(); }
  redo() { if (this._historyIdx >= this._history.length-1) return; this._historyIdx++; this._restoreHistory(); }

  _pushHistory() {
    this._history = this._history.slice(0, this._historyIdx + 1);
    this._history.push(cloneState(this.blocks, this.connections));
    if (this._history.length > UNDO_LIMIT) this._history.shift();
    this._historyIdx = this._history.length - 1;
  }

  _restoreHistory() {
    const snap       = this._history[this._historyIdx];
    this.blocks      = cloneBlocks(snap.blocks);
    this.connections = cloneConns (snap.connections);
    this.selected.clear();
    this.render();
    if (this.onSelect) this.onSelect(null);
    this._fireChange();
  }

  /* ── Zoom ── */
  setZoom(z) { this.zoom = clamp(z, MIN_ZOOM, MAX_ZOOM); this._applyTransform(); this._renderConns(); }
  zoomIn()   { this.setZoom(this.zoom + ZOOM_STEP); }
  zoomOut()  { this.setZoom(this.zoom - ZOOM_STEP); }

  zoomFit() {
    if (!this.blocks.length) { this.zoom = 1; this.panX = 0; this.panY = 0; this._applyTransform(); return; }
    const xs = this.blocks.map(b => b.x), ys = this.blocks.map(b => b.y);
    const xe = this.blocks.map(b => b.x + b.w), ye = this.blocks.map(b => b.y + b.h);
    const minX = Math.min(...xs), maxX = Math.max(...xe);
    const minY = Math.min(...ys), maxY = Math.max(...ye);
    const pw = this.wrap.clientWidth, ph = this.wrap.clientHeight, pad = 80;
    const z  = Math.min((pw-pad*2)/(maxX-minX||1), (ph-pad*2)/(maxY-minY||1), 2);
    this.zoom = clamp(z, MIN_ZOOM, MAX_ZOOM);
    this.panX = (pw - (maxX-minX)*this.zoom)/2 - minX*this.zoom;
    this.panY = (ph - (maxY-minY)*this.zoom)/2 - minY*this.zoom;
    this._applyTransform(); this._renderConns();
  }

  getZoomPercent() { return Math.round(this.zoom*100)+'%'; }

  updateBlockDesc(id, desc) {
    const b = this.blocks.find(x => x.id===id); if (!b) return;
    b.desc = desc;
    const el = document.getElementById('block-'+id);
    if (el) {
      let body = el.querySelector('.block-body');
      if (desc) {
        if (!body) { body = document.createElement('div'); body.className='block-body'; el.appendChild(body); }
        body.textContent = desc.length>80 ? desc.slice(0,80)+'…' : desc;
      } else { if (body) body.remove(); }
    }
    // Re-render connections after height change so ports stay aligned
    this._renderConns();
  }

  updateBlockLabel(id, label) {
    const b = this.blocks.find(x => x.id===id); if (!b) return;
    b.label = label;
    const el = document.getElementById('block-'+id);
    if (el) { const n = el.querySelector('.block-name'); if (n) n.textContent = label; }
    this._fireChange();
  }

  clearSelection() { this.selected.clear(); this._refreshSelection(); if (this.onSelect) this.onSelect(null); }

  // Selection-only refresh: toggle the 'selected' class without rebuilding block
  // DOM (rebuilding tables mid-click would break the cell double-click).
  _refreshSelection() {
    for (const b of this.blocks) {
      const el = document.getElementById('block-' + b.id);
      if (el) el.classList.toggle('selected', this.selected.has(b.id));
    }
  }
  getCtxBlockId()  { return this._ctxBlockId; }
  getViewState()   { return { zoom: this.zoom, panX: this.panX, panY: this.panY }; }

  setViewState(vs) {
    if (!vs) return;
    this.zoom = clamp(vs.zoom||1, MIN_ZOOM, MAX_ZOOM);
    this.panX = vs.panX||0; this.panY = vs.panY||0;
    if (this._targetPanX !== undefined) { this._targetPanX = this.panX; this._targetPanY = this.panY; }
    this._applyTransform();
  }

  /* ══════════════════════════════════════════════════════════
     RENDERING
  ══════════════════════════════════════════════════════════ */

  render() { this._renderBlocks(); this._renderConns(); }

  _renderBlocks() {
    const existing = new Set(this.blocks.map(b => b.id));
    this.canvas.querySelectorAll('.flow-block').forEach(el => { if (!existing.has(el.dataset.id)) el.remove(); });

    for (const b of this.blocks) {
      let el = document.getElementById('block-'+b.id);
      if (!el) { el = this._buildBlockEl(b); this.canvas.appendChild(el); this._wireBlockEl(el, b); }
      el.style.left  = b.x + 'px';
      el.style.top   = b.y + 'px';
      el.style.width = b.w + 'px';
      el.classList.toggle('selected', this.selected.has(b.id));

      if (b.type === 'data') {
        // Data = editable table grid. Height is fixed at one bumper per row.
        _ensureDataTable(b);
        b.h = b.table.r.length * ROW_H;
        el.style.height = b.h + 'px';
        if (!(this._editCell && this._editCell.block.id === b.id)) this._layoutTable(b, el);
        continue;
      }
      el.style.minHeight = b.h + 'px';
      // Update label / body for non-pin blocks
      if (b.type !== 'pin') {
        const nm = el.querySelector('.block-name'); if (nm) nm.textContent = b.label;
        let body = el.querySelector('.block-body');
        if (b.desc) {
          if (!body) { body = document.createElement('div'); body.className='block-body'; el.appendChild(body); }
          body.textContent = b.desc.length>80 ? b.desc.slice(0,80)+'…' : b.desc;
        } else { if (body) body.remove(); }
      }
    }
  }

  _buildBlockEl(b) {
    const def = BLOCK_DEFS[b.type];
    const el  = document.createElement('div');

    if (b.type === 'pin') {
      /* ── Pin: a small draggable circle with one center port ── */
      el.className = 'flow-block pin';
      el.id        = 'block-'+b.id;
      el.dataset.id   = b.id;
      el.dataset.type = 'pin';
      el.innerHTML = `<div class="pin-body"></div>
        <div class="port center" data-port="center"></div>`;
      return el;
    }

    if (b.type === 'data') {
      /* ── Data Block: an editable table grid (rows/cols/split). ── */
      _ensureDataTable(b);
      el.className    = 'flow-block data';
      el.id           = 'block-'+b.id;
      el.dataset.id   = b.id;
      el.dataset.type = 'data';
      // Corner handles only — the edge midpoints carry connection ports.
      const handles = ['nw','ne','se','sw']
        .map(d => `<div class="flow-handle h-${d}" data-dir="${d}"></div>`).join('');
      el.innerHTML = `
        <div class="flow-table"></div>
        <div class="port top"    data-port="top"   ></div>
        <div class="port bottom" data-port="bottom"></div>
        <div class="port left"   data-port="left"  ></div>
        <div class="port right"  data-port="right" ></div>
        ${handles}`;
      return el;
    }

    el.className = 'flow-block ' + b.type;
    el.id        = 'block-'+b.id;
    el.dataset.id   = b.id;
    el.dataset.type = b.type;
    el.style.borderColor = def.color + '55';
    el.innerHTML = `
      <div class="block-header" style="border-bottom-color:${def.color}22;">
        <i class="block-icon ti ${def.icon}" style="color:${def.color};"></i>
        <span class="block-name">${b.label}</span>
        ${b.type==='process' ? `<button class="block-drill" title="Open stack"><i class="ti ti-arrow-right"></i></button>` : ''}
      </div>
      ${b.desc ? `<div class="block-body">${b.desc.length>80?b.desc.slice(0,80)+'…':b.desc}</div>` : ''}
      <div class="port top"    data-port="top"   ></div>
      <div class="port bottom" data-port="bottom"></div>
      <div class="port left"   data-port="left"  ></div>
      <div class="port right"  data-port="right" ></div>`;
    return el;
  }

  _wireBlockEl(el, b) {
    const id = b.id;

    // Drill button (process only)
    const drillBtn = el.querySelector('.block-drill');
    if (drillBtn) {
      drillBtn.addEventListener('mousedown', e => { e.stopPropagation(); e.preventDefault(); });
      drillBtn.addEventListener('click', e => {
        e.stopPropagation();
        const block = this.blocks.find(x => x.id===id);
        if (block && this.onOpenStack) this.onOpenStack(block);
      });
    }

    // Data-block table: resize handles re-flow the grid.
    el.querySelectorAll('.flow-handle').forEach(h => {
      h.addEventListener('mousedown', e => this._startResize(e, id, h.dataset.dir));
    });

    // Mousedown — select + group drag
    el.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      if (e.target.closest('.port') || e.target.closest('.block-drill')) return;
      if (e.target.closest('.flow-handle') || e.target.closest('.flow-tdiv')) return;  // resize / column drag
      if (this._editCell && this._editCell.block.id === id) return;                    // editing a cell
      e.stopPropagation();

      const block = this.blocks.find(x => x.id===id); if (!block) return;

      if (e.shiftKey) {
        if (this.selected.has(id)) this.selected.delete(id); else this.selected.add(id);
      } else {
        if (!this.selected.has(id)) { this.selected.clear(); this.selected.add(id); }
      }
      this._refreshSelection();
      if (this.onSelect) this.onSelect(this.blocks.find(x => x.id===id)||null);

      const selIds = [...this.selected];
      const origins = {};
      selIds.forEach(sid => { const sb = this.blocks.find(x => x.id===sid); if (sb) origins[sid]={x:sb.x,y:sb.y}; });

      const startMx = e.clientX, startMy = e.clientY;
      let moved = false, snapshottedForUndo = false;

      const onMove = ev => {
        const dx = (ev.clientX-startMx)/this.zoom;
        const dy = (ev.clientY-startMy)/this.zoom;
        if (!moved && (Math.abs(dx)>2||Math.abs(dy)>2)) {
          moved = true;
          if (!snapshottedForUndo) { this._pushHistory(); snapshottedForUndo=true; }
        }
        if (!moved) return;
        const snap = v => Math.round(v/GRID)*GRID;
        selIds.forEach(sid => {
          const sb = this.blocks.find(x => x.id===sid); if (!sb||!origins[sid]) return;
          sb.x = snap(origins[sid].x+dx); sb.y = snap(origins[sid].y+dy);
          const domEl = document.getElementById('block-'+sid);
          if (domEl) { domEl.style.left=sb.x+'px'; domEl.style.top=sb.y+'px'; }
        });
        this._renderConns();
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        if (moved) this._fireChange();
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });

    // Context menu
    el.addEventListener('contextmenu', e => {
      e.preventDefault(); e.stopPropagation();
      this._ctxBlockId = id;
      if (!this.selected.has(id)) { this.selected.clear(); this.selected.add(id); this._refreshSelection(); }
      this._showCtxMenu(e.clientX, e.clientY, id);
    });

    // Double-click — open stack (process only)
    el.addEventListener('dblclick', e => {
      e.stopPropagation();
      const block = this.blocks.find(x => x.id===id);
      if (block?.type==='process' && this.onOpenStack) this.onOpenStack(block);
    });

    // Ports — connection dragging
    el.querySelectorAll('.port').forEach(portEl => {
      portEl.addEventListener('mousedown', e => {
        e.stopPropagation(); e.preventDefault();
        const fromPort = portEl.dataset.port;
        const block    = this.blocks.find(x => x.id===id); if (!block) return;
        const p1   = this._portCenter(block, fromPort);
        const line = svgEl('path', { class: 'conn-line preview', d: `M${p1.x},${p1.y} L${p1.x},${p1.y}` });
        this.svg.appendChild(line);

        const onMove = ev => {
          const pos = this._clientToCanvas(ev.clientX, ev.clientY);
          line.setAttribute('d', this._pathBetween(p1.x, p1.y, pos.x, pos.y));
        };
        const onUp = ev => {
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          line.remove();
          // Check if we dropped on a port OR on a pin body (pins connect at center)
          const target = document.elementFromPoint(ev.clientX, ev.clientY);
          let toId = null, toPort = null;
          if (target?.classList.contains('port')) {
            const toEl = target.closest('.flow-block');
            toId   = toEl?.dataset.id || null;
            toPort = target.dataset.port;
          } else if (target?.classList.contains('pin-body') || target?.closest?.('.flow-block.pin')) {
            const pinEl = target.closest('.flow-block.pin') || target;
            toId   = pinEl.dataset?.id || null;
            toPort = 'center';
          }
          if (toId && toId !== id) this._addConnection(id, fromPort, toId, toPort);
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      });
    });
  }

  /* ══════════════════════════════════════════════════════════
     DATA-BLOCK TABLES — an editable grid (rows/cols, cell split,
     highlight) inside the data block, mirroring the note flowchart's
     table blocks but styled for the project flowchart. A cell node is
     a leaf {t,hl?} or a column-split {c:[weights], k:[cells]}.
  ══════════════════════════════════════════════════════════ */
  _applyDataGeom(block) {
    const el = document.getElementById('block-' + block.id); if (!el) return;
    block.h = block.table.r.length * ROW_H;     // one fixed bumper per row
    el.style.width  = block.w + 'px';
    el.style.height = block.h + 'px';
    this._layoutTable(block, el);
  }

  _startResize(e, id, dir) {
    if (e.button !== 0) return;
    e.stopPropagation(); e.preventDefault();
    const block = this.blocks.find(x => x.id === id); if (!block) return;
    this._pushHistory();
    const sx = e.clientX;
    const o = { x: block.x, w: block.w };
    const onMove = ev => {
      // Width only — the height is fixed by the row count (each row is a bumper).
      const ddx = (ev.clientX - sx) / this.zoom;
      let x = o.x, w = o.w;
      if (dir.includes('e')) w = o.w + ddx;
      if (dir.includes('w')) { w = o.w - ddx; x = o.x + ddx; }
      if (w < MIN_DATA_W) { if (dir.includes('w')) x = o.x + (o.w - MIN_DATA_W); w = MIN_DATA_W; }
      block.x = snap(x); block.w = snap(w);
      this._applyDataGeom(block);
      this._renderConns();
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      this._fireChange();
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  _layoutTable(block, el) {
    el = el || document.getElementById('block-' + block.id);
    const cont = el && el.querySelector('.flow-table'); if (!cont) return;
    if (this._editCell && this._editCell.block === block) return;   // don't clobber an open editor
    cont.innerHTML = '';
    const T = block.table; if (!T) return;
    const nr = T.r.length;
    const W = block.w, H = nr * ROW_H;
    const csum = T.c.reduce((a, b) => a + b, 0) || 1;
    const rowH = ROW_H;
    const colW = T.c.map(w => W * w / csum);
    const colX = []; { let x = 0; for (const w of colW) { colX.push(x); x += w; } }
    for (let r = 0; r < nr; r++)
      for (let c = 0; c < T.c.length; c++)
        this._renderCellNode(block, T.cells[r][c], { x: colX[c], y: r * rowH, w: colW[c], h: rowH }, [r, c], cont);
    for (let c = 0; c < T.c.length - 1; c++)
      cont.appendChild(this._tableDivider(block, colX[c] + colW[c], 0, H, () => T.c, c, W));
  }

  _renderCellNode(block, node, box, path, cont) {
    if (!node) return;
    if (node.t !== undefined) {
      const cell = document.createElement('div');
      cell.className = 'flow-cell' + (node.hl ? ' hl' : '');
      cell.style.left = box.x + 'px'; cell.style.top = box.y + 'px';
      cell.style.width = box.w + 'px'; cell.style.height = box.h + 'px';
      cell.dataset.path = path.join(',');
      cell.innerHTML = `<div class="flow-cell-in">${escapeHtml(node.t)}</div>`;
      cell.addEventListener('dblclick',   e => { e.stopPropagation(); this._beginEditCell(block, path); });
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
        cont.appendChild(this._tableDivider(block, bx, box.y, box.h, () => node.c, i, box.w));
      }
    }
  }

  _tableDivider(block, pos, start, len, getW, index, totalPx) {
    const d = document.createElement('div');
    d.className = 'flow-tdiv';
    d.style.left = pos + 'px'; d.style.top = start + 'px'; d.style.height = len + 'px';
    d.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      e.stopPropagation(); e.preventDefault();
      this._pushHistory();
      const startPos = e.clientX;
      const w = getW();
      const sum = w.reduce((a, b) => a + b, 0) || 1;
      const a0 = w[index], b0 = w[index + 1], minF = sum * 0.04;
      const el = document.getElementById('block-' + block.id);
      const onMove = ev => {
        let dw = ((ev.clientX - startPos) / this.zoom) / totalPx * sum;
        dw = clamp(dw, -(a0 - minF), (b0 - minF));
        w[index] = a0 + dw; w[index + 1] = b0 - dw;
        this._layoutTable(block, el);
      };
      const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); this._fireChange(); };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
    return d;
  }

  _cellHolder(T, path) {
    let arr = T.cells[path[0]], idx = path[1];
    for (let p = 2; p < path.length; p++) { arr = arr[idx].k; idx = path[p]; }
    return { arr, idx };
  }

  _beginEditCell(block, path) {
    const el = document.getElementById('block-' + block.id); if (!el) return;
    const cell = el.querySelector(`.flow-cell[data-path="${path.join(',')}"]`); if (!cell) return;
    const holder = this._cellHolder(block.table, path);
    const node = holder.arr[holder.idx]; if (!node || node.t === undefined) return;
    this._editing = block.id; this._editCell = { block, path };
    cell.classList.add('editing');
    cell.setAttribute('contenteditable', 'plaintext-only');
    cell.textContent = node.t || '';
    cell.focus();
    const range = document.createRange(); range.selectNodeContents(cell); range.collapse(false);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    const onInput = () => { node.t = cell.textContent.replace(/\n/g, ''); };
    const onKey   = e => { e.stopPropagation(); if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); cell.blur(); } };
    const onBlur  = () => {
      cell.removeEventListener('input', onInput); cell.removeEventListener('keydown', onKey); cell.removeEventListener('blur', onBlur);
      node.t = cell.textContent.replace(/\n/g, '');
      cell.removeAttribute('contenteditable'); cell.classList.remove('editing');
      this._editing = null; this._editCell = null;
      this._pushHistory();
      this._layoutTable(block, el);
      this._fireChange();
    };
    cell.addEventListener('input', onInput);
    cell.addEventListener('keydown', onKey);
    cell.addEventListener('blur', onBlur);
  }

  /* ── Cell context menu ── */
  _ensureCellMenu() {
    if (this._cellMenu) return this._cellMenu;
    const menu = document.createElement('div');
    menu.className = 'flow-cell-menu';
    menu.innerHTML = `
      <div class="flow-cm-item" data-op="row">Add row below</div>
      <div class="flow-cm-item" data-op="col">Add column right</div>
      <div class="flow-cm-item" data-op="split">Split cell</div>
      <div class="flow-cm-sep"></div>
      <div class="flow-cm-item" data-op="highlight">Highlight</div>`;
    document.body.appendChild(menu);
    menu.addEventListener('mousedown', e => e.stopPropagation());
    menu.addEventListener('click', e => {
      const it = e.target.closest('[data-op]'); if (!it) return;
      menu.classList.remove('open');
      const t = this._ctxTarget; if (!t) return;
      if      (it.dataset.op === 'row')       this._tableAddRow(t.block, t.path);
      else if (it.dataset.op === 'col')       this._tableAddCol(t.block, t.path);
      else if (it.dataset.op === 'split')     this._tableSplit(t.block, t.path);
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
    const h = this._cellHolder(block.table, path); const node = h.arr[h.idx];
    const hlItem = menu.querySelector('[data-op="highlight"]');
    if (hlItem) hlItem.textContent = (node && node.hl) ? 'Remove highlight' : 'Highlight';
    menu.style.left = clamp(x, 0, window.innerWidth  - 170) + 'px';
    menu.style.top  = clamp(y, 0, window.innerHeight - 140) + 'px';
    menu.classList.add('open');
  }

  /* ── Table operations ── */
  _tableAddRow(block, path) {
    const T = block.table, r = path[0];
    this._pushHistory();
    T.cells.splice(r + 1, 0, T.c.map(() => ({ t: '' })));
    T.r.splice(r + 1, 0, T.r[r]);
    this._applyDataGeom(block);   // recomputes height = rows × bumper
    this._renderConns(); this._fireChange();
  }
  _tableAddCol(block, path) {
    const T = block.table, c = path[1], old = T.c.length;
    this._pushHistory();
    for (let r = 0; r < T.cells.length; r++) T.cells[r].splice(c + 1, 0, { t: '' });
    T.c.splice(c + 1, 0, T.c[c]);
    block.w = snap(block.w * (old + 1) / old);
    this._applyDataGeom(block); this._renderConns(); this._fireChange();
  }
  _tableSplit(block, path) {
    const holder = this._cellHolder(block.table, path);
    const node = holder.arr[holder.idx];
    if (!node || node.t === undefined) return;
    this._pushHistory();
    holder.arr[holder.idx] = { c: [1, 1], k: [{ t: node.t || '' }, { t: '' }] };
    this._layoutTable(block); this._fireChange();
  }
  _tableToggleHighlight(block, path) {
    const holder = this._cellHolder(block.table, path);
    const node = holder.arr[holder.idx];
    if (!node || node.t === undefined) return;
    this._pushHistory();
    node.hl = !node.hl;
    this._layoutTable(block); this._fireChange();
  }

  _addConnection(fromId, fromPort, toId, toPort) {
    const dup = this.connections.find(c =>
      c.fromId===fromId && c.fromPort===fromPort && c.toId===toId && c.toPort===toPort);
    if (dup) return;
    this._pushHistory();
    this.connections.push({ id: uid(), fromId, fromPort, toId, toPort });
    this._renderConns(); this._fireChange();
  }

  /* ── Connection rendering ───────────────────────────────
     Each connection gets:
     1. A visible styled path (thin amber line)
     2. A wide invisible hit-path on top for easy clicking
     3. On hover of hit-path: the visible line turns red
        and a small × appears at the midpoint to delete it.
  ─────────────────────────────────────────────────────── */
  _renderConns() {
    this.svg.innerHTML = '';
    for (const c of this.connections) {
      const from = this.blocks.find(b => b.id===c.fromId);
      const to   = this.blocks.find(b => b.id===c.toId);
      if (!from || !to) continue;

      const p1 = this._portCenter(from, c.fromPort);
      const p2 = this._portCenter(to,   c.toPort);
      const d  = this._pathBetween(p1.x, p1.y, p2.x, p2.y);

      // Group so hover state on hit-path affects visible line
      const g = svgEl('g', { class: 'conn-group' });

      // Visible line
      const visPath = svgEl('path', { class: 'conn-line', d });
      g.appendChild(visPath);

      // Arrowhead
      const dx = p2.x-p1.x, dy = p2.y-p1.y, len = Math.sqrt(dx*dx+dy*dy)||1;
      const ux = dx/len, uy = dy/len, ax = p2.x-ux*8, ay = p2.y-uy*8;
      const arrow = svgEl('polygon', {
        class: 'conn-arrow',
        points: `${p2.x},${p2.y} ${ax-uy*4},${ay+ux*4} ${ax+uy*4},${ay-ux*4}`,
      });
      g.appendChild(arrow);

      // Delete × at midpoint (shown on hover)
      const mx = (p1.x+p2.x)/2, my = (p1.y+p2.y)/2;
      const deleteBtn = svgEl('g', { class: 'conn-delete-btn', transform: `translate(${mx},${my})` });
      deleteBtn.appendChild(svgEl('circle', { r: '7', fill: '#1e1c15', stroke: '#cc4444', 'stroke-width': '1' }));
      const xLine1 = svgEl('line', { x1: '-3', y1: '-3', x2: '3', y2: '3', stroke: '#cc4444', 'stroke-width': '1.5', 'stroke-linecap': 'round' });
      const xLine2 = svgEl('line', { x1: '3',  y1: '-3', x2: '-3', y2: '3', stroke: '#cc4444', 'stroke-width': '1.5', 'stroke-linecap': 'round' });
      deleteBtn.appendChild(xLine1); deleteBtn.appendChild(xLine2);
      deleteBtn.style.cursor = 'pointer';
      deleteBtn.style.opacity = '0';
      g.appendChild(deleteBtn);

      // Wide invisible hit area
      const hitPath = svgEl('path', { class: 'conn-hit', d, fill: 'none', stroke: 'transparent', 'stroke-width': '16', cursor: 'pointer' });
      g.appendChild(hitPath);

      // Hover: show × and redden visible line
      g.addEventListener('mouseenter', () => {
        visPath.classList.add('conn-line-hover');
        arrow.classList.add('conn-line-hover');
        deleteBtn.style.opacity = '1';
      });
      g.addEventListener('mouseleave', () => {
        visPath.classList.remove('conn-line-hover');
        arrow.classList.remove('conn-line-hover');
        deleteBtn.style.opacity = '0';
      });

      // Click on hit-path or delete button — remove connection
      const doDelete = () => {
        this._pushHistory();
        this.connections = this.connections.filter(x => x.id !== c.id);
        this._renderConns(); this._fireChange();
      };
      hitPath.addEventListener('click', doDelete);
      deleteBtn.addEventListener('click', e => { e.stopPropagation(); doDelete(); });

      this.svg.appendChild(g);
    }
  }

  /* ── Port center ─────────────────────────────────────── */
  _portCenter(block, port) {
    // Pins always connect at their center
    if (block.type === 'pin') {
      return { x: block.x + block.w/2, y: block.y + block.h/2 };
    }

    // Use the actual rendered height from the DOM — blocks grow when
    // description text is added, but block.h stays at the original value.
    const domEl = document.getElementById('block-' + block.id);
    const actualH = domEl ? domEl.offsetHeight : block.h;

    const cx = block.x + block.w/2;
    const cy = block.y + actualH/2;
    return {
      top:    { x: cx,                y: block.y           },
      bottom: { x: cx,                y: block.y + actualH },
      left:   { x: block.x,           y: cy                },
      right:  { x: block.x + block.w, y: cy                },
      center: { x: cx,                y: cy                },
    }[port] || { x: cx, y: cy };
  }

  _pathBetween(x1, y1, x2, y2) {
    const mx = (x1+x2)/2;
    return `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
  }

  _applyTransform() {
    const t = `translate(${this.panX}px,${this.panY}px) scale(${this.zoom})`;
    this.canvas.style.transform = t; this.svg.style.transform = t;
    if (this.onZoomChange) this.onZoomChange(this.getZoomPercent());
  }

  _clientToCanvas(cx, cy) {
    const rect = this.wrap.getBoundingClientRect();
    return { x: (cx-rect.left-this.panX)/this.zoom, y: (cy-rect.top-this.panY)/this.zoom };
  }

  _setSelection(ids) {
    this.selected.clear();
    ids.forEach(id => this.selected.add(id));
    this._refreshSelection();
    const first = this.blocks.find(b => b.id===ids[0]);
    if (this.onSelect) this.onSelect(first||null);
  }

  _showCtxMenu(mx, my, blockId) {
    const menu  = document.getElementById('block-ctx');
    const block = this.blocks.find(b => b.id===blockId);
    if (!menu || !block) return;
    const openItem = document.getElementById('bctx-open');
    if (openItem) openItem.style.display = block.type==='process' ? 'flex' : 'none';
    menu.style.left = clamp(mx, 0, window.innerWidth -140) + 'px';
    menu.style.top  = clamp(my, 0, window.innerHeight-100) + 'px';
    menu.classList.add('open');
  }

  _fireChange() { if (this.onBlockChange) this.onBlockChange(); }

  /* ══════════════════════════════════════════════════════════
     CANVAS-LEVEL EVENTS
  ══════════════════════════════════════════════════════════ */

  _initEvents() {
    const wrap = this.wrap;

    this._targetPanX = this.panX;
    this._targetPanY = this.panY;
    this._rafPan     = null;

    const PAN_SPEED = 1.4, LERP = 0.18;
    const tickPan = () => {
      const dx = this._targetPanX - this.panX, dy = this._targetPanY - this.panY;
      if (Math.abs(dx)<0.2 && Math.abs(dy)<0.2) {
        this.panX=this._targetPanX; this.panY=this._targetPanY;
        this._rafPan=null; this._applyTransform(); this._renderConns(); return;
      }
      this.panX+=dx*LERP; this.panY+=dy*LERP;
      this._applyTransform(); this._renderConns();
      this._rafPan = requestAnimationFrame(tickPan);
    };

    wrap.addEventListener('wheel', e => {
      e.preventDefault();
      if (e.ctrlKey) {
        const rect = wrap.getBoundingClientRect();
        const mx = e.clientX-rect.left, my = e.clientY-rect.top;
        const before = this.zoom;
        this.zoom = clamp(this.zoom+(e.deltaY<0?ZOOM_STEP:-ZOOM_STEP), MIN_ZOOM, MAX_ZOOM);
        this.panX = mx-(mx-this.panX)*(this.zoom/before);
        this.panY = my-(my-this.panY)*(this.zoom/before);
        this._targetPanX=this.panX; this._targetPanY=this.panY;
        this._applyTransform(); this._renderConns();
      } else {
        let raw = e.deltaY;
        if (e.deltaMode===1) raw*=20;
        if (e.deltaMode===2) raw*=400;
        const amount = raw * PAN_SPEED;
        if (e.shiftKey) this._targetPanX -= amount;
        else            this._targetPanY -= amount;
        if (!this._rafPan) this._rafPan = requestAnimationFrame(tickPan);
      }
    }, { passive: false });

    wrap.addEventListener('mousedown', e => {
      if (e.button===1) { e.preventDefault(); return; }
      if (e.button!==0) return;
      if (e.target.closest('.flow-block')) return;
      e.preventDefault();
      this._startRubberBand(e);
    });

    document.addEventListener('keydown', e => {
      const ae  = document.activeElement;
      const tag = ae?.tagName?.toLowerCase();
      // Bail when focus is in any editable field — including CodeMirror, which
      // is a contenteditable <div>, not a textarea. Otherwise the canvas would
      // hijack Ctrl+C/V from the live-preview editors (bugfix 3).
      if (tag==='input'||tag==='textarea') return;
      if (ae && (ae.isContentEditable || ae.closest('.cm-editor'))) return;
      if ((e.ctrlKey||e.metaKey) && e.key==='z' && !e.shiftKey) { e.preventDefault(); this.undo(); return; }
      if ((e.ctrlKey||e.metaKey) && (e.key==='y'||(e.key==='z'&&e.shiftKey))) { e.preventDefault(); this.redo(); return; }
      if ((e.ctrlKey||e.metaKey) && e.key==='c') { e.preventDefault(); this.copy(); return; }
      if ((e.ctrlKey||e.metaKey) && e.key==='v') { e.preventDefault(); this.paste(); return; }
      if (e.key==='Delete'||e.key==='Backspace') { e.preventDefault(); this.deleteSelected(); }
      if (e.key==='Escape') this.clearSelection();
      if (e.key==='+'||e.key==='=') this.zoomIn();
      if (e.key==='-') this.zoomOut();
      if (e.key==='0') this.zoomFit();
    });
  }

  _startRubberBand(e) {
    const wrap = this.wrap;
    const rect = wrap.getBoundingClientRect();
    const sx = e.clientX-rect.left, sy = e.clientY-rect.top;
    const band = document.createElement('div');
    band.className = 'select-band';
    band.style.cssText = `left:${sx}px;top:${sy}px;width:0;height:0;`;
    wrap.appendChild(band);

    const onMove = ev => {
      const mx=ev.clientX-rect.left, my=ev.clientY-rect.top;
      band.style.left=Math.min(mx,sx)+'px'; band.style.top=Math.min(my,sy)+'px';
      band.style.width=Math.abs(mx-sx)+'px'; band.style.height=Math.abs(my-sy)+'px';
    };
    const onUp = ev => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      const bRect = band.getBoundingClientRect(); band.remove();
      if (bRect.width<4&&bRect.height<4) { this.clearSelection(); return; }
      const hit = [];
      for (const b of this.blocks) {
        const bx1=b.x*this.zoom+this.panX+rect.left, by1=b.y*this.zoom+this.panY+rect.top;
        const bx2=bx1+b.w*this.zoom, by2=by1+b.h*this.zoom;
        if (bx2>=bRect.left&&bx1<=bRect.right&&by2>=bRect.top&&by1<=bRect.bottom) hit.push(b.id);
      }
      if (!ev.shiftKey) this.selected.clear();
      hit.forEach(id => this.selected.add(id));
      this._refreshSelection();
      const first = this.blocks.find(b => hit[0]===b.id);
      if (this.onSelect) this.onSelect(first||null);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }
}

window.FlowChart = FlowChart;
})();