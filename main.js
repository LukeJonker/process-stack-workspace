/* ============================================================
   PROCESS STACK WORKSPACE — main.js
   Electron main process
============================================================ */

const { app, BrowserWindow, ipcMain, dialog, Menu } = require('electron');
const path = require('path');
const fs   = require('fs');
const os   = require('os');
const { spawn } = require('child_process');
const Anthropic = require('@anthropic-ai/sdk');

let mainWindow;
let allowClose = false;   // set once the renderer has flushed the open file on quit
let framed = false;       // whether the current window has the native OS frame
let recreating = false;   // true while swapping the window to toggle the frame

/* ── Window ──────────────────────────────────────────────── */
// `frame` can't be toggled on a live BrowserWindow, so the frame-toggle shortcut
// recreates the window (see 'window-toggle-frame'). opts carries the frame flag
// and the geometry to carry across so the swap is seamless.
function createWindow(opts = {}) {
  framed = !!opts.frame;
  const bw = {
    width:  1400,
    height: 900,
    minWidth:  800,
    minHeight: 600,
    frame:           framed,
    backgroundColor: '#201910',
    webPreferences: {
      nodeIntegration:  true,
      contextIsolation: false,
    },
  };
  if (opts.bounds) { bw.x = opts.bounds.x; bw.y = opts.bounds.y; bw.width = opts.bounds.width; bw.height = opts.bounds.height; }
  mainWindow = new BrowserWindow(bw);
  if (opts.maximized) mainWindow.maximize();   // first launch (and re-maximise after a swap)
  mainWindow.loadFile('index.html');
  allowClose = false;

  // Auto-save the open file before the window actually closes (bugfix 2).
  // Intercept the first close, ask the renderer to flush, and only close
  // once it reports back (or a short safety timeout elapses).
  mainWindow.on('close', (e) => {
    if (allowClose) return;
    e.preventDefault();
    if (mainWindow.webContents.isDestroyed()) { allowClose = true; mainWindow.close(); return; }
    mainWindow.webContents.send('app-before-close');
    setTimeout(() => { allowClose = true; if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close(); }, 1500);
  });
}

/* Toggle the native OS frame by recreating the window in place. The renderer has
   already flushed its saves before asking, and the new window restores the same
   note/view from the session — so the swap preserves state. Geometry is carried
   across so the window stays exactly where it is (ready to FancyZones-snap). */
ipcMain.on('window-toggle-frame', () => {
  if (!mainWindow || recreating) return;
  recreating = true;
  const wasMax = mainWindow.isMaximized();
  const bounds = mainWindow.getBounds();       // current on-screen rect
  const old = mainWindow;
  createWindow({ frame: !framed, bounds: wasMax ? undefined : bounds, maximized: wasMax });
  try { old.destroy(); } catch {}              // destroy() force-closes (no flush prompt)
  recreating = false;
});
ipcMain.handle('window-frame-state', () => framed);

ipcMain.on('app-flush-done', () => {
  allowClose = true;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
});

/* ── Application menu ─────────────────────────────────────────
   The window is frameless so this menu bar is never shown, but
   its accelerators wire up the native clipboard commands so
   Ctrl+C/X/V/A work in every editable field (bugfix 3). Undo/redo
   are intentionally omitted so they don't collide with the
   flowchart's and CodeMirror's own history handling. */
function installAppMenu() {
  const template = [{
    label: 'Edit',
    submenu: [
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { type: 'separator' },
      { role: 'selectAll' },
    ],
  }];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  installAppMenu();
  createWindow({ maximized: true });
  // Auto-update from GitHub Releases (installed builds only). Downloads in the
  // background, notifies, and installs on quit — user data lives in the
  // workspace folders and userData, which an update never touches.
  if (app.isPackaged) {
    try {
      const { autoUpdater } = require('electron-updater');
      autoUpdater.checkForUpdatesAndNotify().catch(() => {});
    } catch {}
  }
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

ipcMain.handle('userdata-path', () => app.getPath('userData'));
ipcMain.handle('app-info', () => ({ packaged: app.isPackaged, version: app.getVersion() }));

/* ── Window controls ─────────────────────────────────────── */
ipcMain.on('window-close',    () => mainWindow.close());
ipcMain.on('window-minimize', () => mainWindow.minimize());
ipcMain.on('window-maximize', () => {
  mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
});

/* ── Workspace folder chooser ────────────────────────────── */
ipcMain.handle('choose-workspace', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title:      'Choose Workspace Folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : result.filePaths[0];
});

/* ── Export a note to PDF ─────────────────────────────────────
   The renderer sends a complete, standalone HTML document. We prompt
   for a save location, write the HTML to a temp file inside the
   workspace (so relative image src resolve), render it in an offscreen
   window, wait for fonts/images, then printToPDF and clean up. */
ipcMain.handle('export-note-pdf', async (_, { html, workspaceDir, defaultName }) => {
  const res = await dialog.showSaveDialog(mainWindow, {
    title: 'Export note as PDF',
    defaultPath: path.join(workspaceDir || app.getPath('documents'), (defaultName || 'note') + '.pdf'),
    filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
  });
  if (res.canceled || !res.filePath) return { ok: false, canceled: true };

  const tmpDir  = workspaceDir && fs.existsSync(workspaceDir) ? workspaceDir : app.getPath('temp');
  const tmpFile = path.join(tmpDir, '.note-export-' + Date.now() + '.html');
  let win = null;
  try {
    fs.writeFileSync(tmpFile, html, 'utf8');
    win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    await win.loadFile(tmpFile);
    // Let the CDN KaTeX webfonts + any images finish before printing.
    try { await win.webContents.executeJavaScript('(document.fonts && document.fonts.ready) ? document.fonts.ready.then(() => true) : true'); } catch {}
    await new Promise(r => setTimeout(r, 250));
    const pdf = await win.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      margins: { marginType: 'custom', top: 0.6, bottom: 0.6, left: 0.6, right: 0.6 },
    });
    fs.writeFileSync(res.filePath, pdf);
    return { ok: true, filePath: res.filePath };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

/* ── GitHub push (REST API via fetch, no extra dependency) ────
   A Personal Access Token is read from claude-config.json (githubToken)
   or github-config.json (token). It needs `repo` scope (classic) or a
   fine-grained token with Contents: read/write. We expose: list repos,
   list a repo directory (for the destination browser), create a repo
   (public/private), and push a set of files as ONE commit via the Git
   Data API (blobs → tree → commit → move ref) so md + images land
   atomically and create-or-update is handled uniformly. */
function readGithubToken(workspaceDir) {
  if (!workspaceDir) return null;
  const tryFile = (name, keys) => {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(workspaceDir, name), 'utf8'));
      for (const k of keys) { const v = typeof cfg[k] === 'string' ? cfg[k].trim() : ''; if (v) return v; }
    } catch {}
    return null;
  };
  return tryFile('claude-config.json', ['githubToken', 'github_token'])
      || tryFile('github-config.json', ['token', 'githubToken']);
}

async function ghFetch(token, method, urlPath, body) {
  const res = await fetch('https://api.github.com' + urlPath, {
    method,
    headers: {
      'Authorization': 'Bearer ' + token,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'process-stack-workspace',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, ok: res.ok, data };
}

function ghErr(r, fallback) {
  if (r && r.status === 401) return 'GitHub rejected the token (401). Check that githubToken in claude-config.json is valid.';
  if (r && r.status === 403) return 'GitHub denied the request (403) — the token may lack the `repo` / Contents:write scope, or you hit a rate limit.';
  const msg = r && r.data && r.data.message;
  return msg ? ('GitHub: ' + msg) : (fallback || 'GitHub request failed.');
}

ipcMain.handle('github-list-repos', async (_, { workspaceDir }) => {
  const token = readGithubToken(workspaceDir);
  if (!token) return { ok: false, error: 'No GitHub token. Add "githubToken": "ghp_..." to claude-config.json in your workspace.' };
  try {
    const r = await ghFetch(token, 'GET', '/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member');
    if (!r.ok) return { ok: false, error: ghErr(r) };
    const repos = (r.data || []).map(x => ({
      fullName: x.full_name, name: x.name, defaultBranch: x.default_branch || 'main',
      private: !!x.private, canPush: !x.permissions || x.permissions.push !== false,
    }));
    return { ok: true, repos };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('github-list-dir', async (_, { workspaceDir, repo, path: dirPath, branch }) => {
  const token = readGithubToken(workspaceDir);
  if (!token) return { ok: false, error: 'No GitHub token configured.' };
  try {
    const p = (dirPath || '').replace(/^\/+|\/+$/g, '');
    const enc = encodeURIComponent(p).replace(/%2F/g, '/');
    const url = `/repos/${repo}/contents${enc ? '/' + enc : ''}` + (branch ? `?ref=${encodeURIComponent(branch)}` : '');
    const r = await ghFetch(token, 'GET', url);
    if (r.status === 404) return { ok: true, entries: [] };   // empty repo or new folder
    if (!r.ok) return { ok: false, error: ghErr(r) };
    const list = Array.isArray(r.data) ? r.data : [];
    const entries = list.map(e => ({ name: e.name, type: e.type, path: e.path }))
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    return { ok: true, entries };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('github-create-repo', async (_, { workspaceDir, name, private: isPrivate }) => {
  const token = readGithubToken(workspaceDir);
  if (!token) return { ok: false, error: 'No GitHub token configured.' };
  try {
    const r = await ghFetch(token, 'POST', '/user/repos', { name, private: !!isPrivate, auto_init: true });
    if (!r.ok) return { ok: false, error: ghErr(r) };
    const x = r.data;
    return { ok: true, repo: { fullName: x.full_name, name: x.name, defaultBranch: x.default_branch || 'main', private: !!x.private, canPush: true } };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('github-push', async (_, { workspaceDir, repo, branch, files, message }) => {
  const token = readGithubToken(workspaceDir);
  if (!token) return { ok: false, error: 'No GitHub token configured.' };
  if (!Array.isArray(files) || !files.length) return { ok: false, error: 'Nothing to push.' };
  try {
    // 1. base commit on the branch
    const refR = await ghFetch(token, 'GET', `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
    if (!refR.ok) return { ok: false, error: ghErr(refR, `Branch "${branch}" not found.`) };
    const baseSha = refR.data.object.sha;
    // 2. base tree
    const commitR = await ghFetch(token, 'GET', `/repos/${repo}/git/commits/${baseSha}`);
    if (!commitR.ok) return { ok: false, error: ghErr(commitR) };
    const baseTree = commitR.data.tree.sha;
    // 3. blobs
    const treeItems = [];
    for (const f of files) {
      const blobR = await ghFetch(token, 'POST', `/repos/${repo}/git/blobs`, { content: f.contentBase64, encoding: 'base64' });
      if (!blobR.ok) return { ok: false, error: ghErr(blobR, 'Failed to upload ' + f.path) };
      treeItems.push({ path: f.path.replace(/^\/+/, ''), mode: '100644', type: 'blob', sha: blobR.data.sha });
    }
    // 4. new tree
    const treeR = await ghFetch(token, 'POST', `/repos/${repo}/git/trees`, { base_tree: baseTree, tree: treeItems });
    if (!treeR.ok) return { ok: false, error: ghErr(treeR) };
    // 5. commit
    const newCommitR = await ghFetch(token, 'POST', `/repos/${repo}/git/commits`, { message: message || 'Update from Process Stack', tree: treeR.data.sha, parents: [baseSha] });
    if (!newCommitR.ok) return { ok: false, error: ghErr(newCommitR) };
    // 6. move the branch ref
    const updR = await ghFetch(token, 'PATCH', `/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, { sha: newCommitR.data.sha });
    if (!updR.ok) return { ok: false, error: ghErr(updR) };
    const primary = treeItems[0].path;
    return { ok: true, htmlUrl: `https://github.com/${repo}/blob/${branch}/${primary.split('/').map(encodeURIComponent).join('/')}`, commitSha: newCommitR.data.sha };
  } catch (e) { return { ok: false, error: e.message }; }
});

/* ── Code runner (child_process; Option A) ───────────────────
   Runs a code file's saved source with the local interpreter and streams
   output back. Python is run through a tiny bootstrap that captures
   matplotlib figures (Agg backend) to PNGs and emits \x00PLOT:<path>\x00
   sentinels, which we route to the plot panel. Channels:
     code-run-output { reqId, stream:'out'|'err', text }
     code-run-plot   { reqId, path }
     code-run-done   { reqId, exitCode }
     code-run-error  { reqId, message }
   Input: code-run-input { reqId, text } → child stdin. Kill: code-run-abort.
============================================================ */
const activeRuns = new Map();   // reqId → { proc, plotDir, outBuf, tmo }

const PY_BOOTSTRAP =
`import sys, os, runpy
_plotdir = os.environ.get('PLOT_DIR')
try:
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    _n = [0]
    def _save_all():
        try:
            for num in plt.get_fignums():
                p = os.path.join(_plotdir, 'fig_%d.png' % _n[0]); _n[0] += 1
                plt.figure(num).savefig(p, dpi=110, bbox_inches='tight')
                sys.stdout.write('\\x00PLOT:' + p + '\\x00\\n'); sys.stdout.flush()
            plt.close('all')
        except Exception:
            pass
    plt.show = lambda *a, **k: _save_all()
    import atexit; atexit.register(_save_all)
except Exception:
    pass
runpy.run_path(os.environ['USER_FILE'], run_name='__main__')
`;

function _emitRunChunk(reqId, send) {
  const r = activeRuns.get(reqId); if (!r) return;
  const SENT = /\x00PLOT:(.*?)\x00/g;
  let s = r.outBuf, out = '', i = 0, m;
  while ((m = SENT.exec(s)) !== null) { out += s.slice(i, m.index); send('code-run-plot', { reqId, path: m[1] }); i = m.index + m[0].length; }
  let rem = s.slice(i);
  const partial = rem.lastIndexOf('\x00');          // keep a possibly-incomplete trailing sentinel
  if (partial >= 0) { out += rem.slice(0, partial); r.outBuf = rem.slice(partial); }
  else              { out += rem; r.outBuf = ''; }
  if (out) send('code-run-output', { reqId, stream: 'out', text: out });
}

function _endRun(reqId) {
  const r = activeRuns.get(reqId); if (!r) return;
  if (r.tmo) clearTimeout(r.tmo);
  if (r.imgPoll) clearInterval(r.imgPoll);
  activeRuns.delete(reqId);
  // Leave plot PNGs in the temp dir for the renderer to display; the OS cleans temp.
}

const IMG_RE = /\.(png|jpe?g|svg|gif|webp)$/i;

// Snapshot image files (name → mtimeMs) in the run cwd, so we can tell which
// images the program newly writes.
function _snapshotImages(dir) {
  const m = new Map();
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!IMG_RE.test(f)) continue;
      try { m.set(f, fs.statSync(path.join(dir, f)).mtimeMs); } catch {}
    }
  } catch {}
  return m;
}

// Emit code-run-plot for any image in the run cwd that is new or newer than the
// pre-run snapshot (images the running program wrote). `seen` avoids duplicates.
function _scanNewImages(entry, send, reqId) {
  const dir = entry.cwd; if (!dir) return;
  let files;
  try { files = fs.readdirSync(dir); } catch { return; }
  for (const f of files) {
    if (!IMG_RE.test(f)) continue;
    const fp = path.join(dir, f);
    let mt; try { mt = fs.statSync(fp).mtimeMs; } catch { continue; }
    const before = entry.imgSnapshot.get(f);
    if (before !== undefined && mt <= before) continue;   // unchanged pre-existing file
    if (entry.imgSeen.get(f) === mt) continue;             // already emitted this version
    entry.imgSeen.set(f, mt);
    send('code-run-plot', { reqId, path: fp });
  }
}

ipcMain.on('code-run-start', (event, { reqId, workspaceDir, language, srcPath, code, timeoutMs }) => {
  const send = (ch, d) => { if (!event.sender.isDestroyed()) event.sender.send(ch, d); };
  try {
    const lang = (language === 'javascript') ? 'javascript' : 'python';
    const plotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pscode-'));
    // Run a saved source file, or (for note code cells) raw code written to a
    // temp file inside the plot dir.
    let userFile = srcPath;
    if (!userFile && typeof code === 'string') {
      userFile = path.join(plotDir, 'cell.' + (lang === 'javascript' ? 'js' : 'py'));
      fs.writeFileSync(userFile, code);
    }
    const env = { ...process.env, PLOT_DIR: plotDir, USER_FILE: userFile, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' };
    let cmd, args;
    if (lang === 'python') {
      const boot = path.join(plotDir, '_run.py');
      fs.writeFileSync(boot, PY_BOOTSTRAP);
      cmd = 'python'; args = ['-u', boot];
    } else {
      cmd = 'node'; args = [userFile];
    }
    const cwd = (workspaceDir && fs.existsSync(workspaceDir)) ? workspaceDir : process.cwd();
    const proc = spawn(cmd, args, { cwd, env, windowsHide: true });
    const entry = { proc, plotDir, outBuf: '', tmo: null, cwd, imgSnapshot: _snapshotImages(cwd), imgSeen: new Map(), imgPoll: null };
    activeRuns.set(reqId, entry);

    entry.tmo = setTimeout(() => {
      send('code-run-output', { reqId, stream: 'err', text: '\n[timed out after ' + Math.round((timeoutMs || 30000) / 1000) + 's — process killed]\n' });
      try { proc.kill(); } catch {}
    }, Math.max(1000, timeoutMs || 30000));

    // Surface image files the program writes to the run cwd (JS visuals, saved
    // figures) live-ish while it runs, and once more on close.
    entry.imgPoll = setInterval(() => _scanNewImages(entry, send, reqId), 800);

    proc.stdout.on('data', d => { entry.outBuf += d.toString('utf8'); _emitRunChunk(reqId, send); });
    proc.stderr.on('data', d => send('code-run-output', { reqId, stream: 'err', text: d.toString('utf8') }));
    proc.on('error', e => { send('code-run-error', { reqId, message: e.message + (e.code === 'ENOENT' ? ` — is "${cmd}" installed and on PATH?` : '') }); _endRun(reqId); });
    proc.on('close', code => {
      if (entry.outBuf) { send('code-run-output', { reqId, stream: 'out', text: entry.outBuf.replace(/\x00PLOT:.*?\x00/g, '') }); entry.outBuf = ''; }
      _scanNewImages(entry, send, reqId);
      send('code-run-done', { reqId, exitCode: code });
      _endRun(reqId);
    });
  } catch (e) {
    send('code-run-error', { reqId, message: e.message });
  }
});

ipcMain.on('code-run-input', (_, { reqId, text }) => {
  const r = activeRuns.get(reqId);
  if (r && r.proc && r.proc.stdin && r.proc.stdin.writable) { try { r.proc.stdin.write(text); } catch {} }
});
ipcMain.on('code-run-abort', (_, { reqId }) => {
  const r = activeRuns.get(reqId);
  if (r && r.proc) { try { r.proc.kill(); } catch {} }
});

/* ── File I/O ────────────────────────────────────────────── */

// List all .stack.json files in the workspace
ipcMain.handle('list-stacks', async (_, workspaceDir) => {
  try {
    const files = fs.readdirSync(workspaceDir);
    return files.filter(f => f.endsWith('.stack.json'));
  } catch { return []; }
});

// List all .note.json files in the workspace
ipcMain.handle('list-notes', async (_, workspaceDir) => {
  try {
    const files = fs.readdirSync(workspaceDir);
    return files.filter(f => f.endsWith('.note.json'));
  } catch { return []; }
});

// List all .code.json files in the workspace
ipcMain.handle('list-code', async (_, workspaceDir) => {
  try {
    const files = fs.readdirSync(workspaceDir);
    return files.filter(f => f.endsWith('.code.json'));
  } catch { return []; }
});

// List all .stream.json files in the workspace (agentic loop streams)
ipcMain.handle('list-streams', async (_, workspaceDir) => {
  try {
    const files = fs.readdirSync(workspaceDir);
    return files.filter(f => f.endsWith('.stream.json'));
  } catch { return []; }
});

// List filenames inside a directory (used by the memory subsystem's subfolders)
ipcMain.handle('list-dir', async (_, dirPath) => {
  try { return fs.readdirSync(dirPath); } catch { return []; }
});

// Local embedding via Ollama (memory retrieval). Default endpoint + nomic-embed-text.
// Handles both the older /api/embeddings ({embedding}) and newer ({embeddings:[...]}) shapes.
ipcMain.handle('ollama-embed', async (_, { text, model }) => {
  try {
    const res = await fetch('http://127.0.0.1:11434/api/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model || 'nomic-embed-text', prompt: String(text || '') }),
    });
    if (!res.ok) return { ok: false, error: 'Ollama HTTP ' + res.status };
    const data = await res.json();
    const emb = data.embedding || (Array.isArray(data.embeddings) ? data.embeddings[0] : null);
    if (!Array.isArray(emb)) return { ok: false, error: 'No embedding in response' };
    return { ok: true, embedding: emb };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
});

/* ── Screenshot transcription (Ctrl+Shift+S popup in the renderer) ──
   One-shot vision request: the image files are read here and sent to either
   Claude Sonnet (workspace API key) or a local Ollama vision model. */
ipcMain.handle('transcribe-screenshots', async (_, { workspaceDir, provider, files, system, prompt, ollamaModel } = {}) => {
  const paths = (files || []).filter(f => { try { return fs.existsSync(f); } catch { return false; } });
  if (!paths.length) return { ok: false, error: 'No screenshots to transcribe.' };
  const mediaTypeOf = (f) => /\.png$/i.test(f) ? 'image/png' : /\.webp$/i.test(f) ? 'image/webp' : 'image/jpeg';
  try {
    if (provider === 'ollama') {
      const images = paths.map(f => fs.readFileSync(f).toString('base64'));
      const res = await fetch('http://127.0.0.1:11434/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: ollamaModel || 'llama3.2-vision',
          stream: false,
          messages: [
            { role: 'system', content: system || '' },
            { role: 'user', content: prompt || 'Transcribe these screenshots.', images },
          ],
        }),
      });
      if (!res.ok) return { ok: false, error: 'Ollama HTTP ' + res.status + ' — is a vision model (' + (ollamaModel || 'llama3.2-vision') + ') installed?' };
      const data = await res.json();
      const text = data && data.message && data.message.content;
      if (!text) return { ok: false, error: 'Empty response from Ollama.' };
      return { ok: true, text };
    }
    // Claude Sonnet
    const apiKey = readApiKey(workspaceDir);
    if (!apiKey) return { ok: false, error: 'No API key configured (Settings → API keys).' };
    const client = new Anthropic({ apiKey });
    const content = paths.map(f => ({
      type: 'image',
      source: { type: 'base64', media_type: mediaTypeOf(f), data: fs.readFileSync(f).toString('base64') },
    }));
    content.push({ type: 'text', text: prompt || 'Transcribe these screenshots.' });
    const msg = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 8192,
      system: system || undefined,
      messages: [{ role: 'user', content }],
    });
    const text = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    if (!text) return { ok: false, error: 'Empty response from Claude.' };
    return { ok: true, text, usage: msg.usage, model: 'claude-sonnet-4-6' };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
});

/* ── tagnet sidecar bridge (Network section) ─────────────────
   Shells out to the local `tagnet` Python package (LLM tagging + tag-
   correlation similarity, Ollama-backed). Per-workspace data lives in
   <workspaceDir>/.tagnet. Every call passes --json; we parse the last JSON
   line of stdout. The exact-string-fallback warning is written to stderr and
   must NOT be treated as failure.
============================================================ */
// Packaged builds ship tagnet in resources/ (a spawn cwd can't live inside the
// asar archive); dev runs it straight from the repo.
const TAGNET_CWD = app.isPackaged
  ? path.join(process.resourcesPath, 'tagnet')
  : path.join(__dirname, 'tagnet');   // dir containing the `tagnet` package

function tagnetDataDir(workspaceDir) {
  return path.join(workspaceDir, '.tagnet');
}

function runTagnet(workspaceDir, args, stdinData, timeoutMs) {
  return new Promise((resolve) => {
    if (!workspaceDir || !fs.existsSync(workspaceDir)) {
      resolve({ ok: false, error: 'Open a workspace first — the network is stored per workspace.' });
      return;
    }
    if (!fs.existsSync(TAGNET_CWD)) {
      resolve({ ok: false, error: 'tagnet package not found next to the app.' });
      return;
    }
    const env = { ...process.env, TAGNET_DATA: tagnetDataDir(workspaceDir),
                  PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' };
    let proc;
    try {
      proc = spawn('python', ['-m', 'tagnet', '--json', ...args],
                   { cwd: TAGNET_CWD, env, windowsHide: true });
    } catch (e) {
      resolve({ ok: false, error: (e && e.message) || String(e) });
      return;
    }
    let out = '', err = '', done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const tmo = timeoutMs ? setTimeout(() => {
      try { proc.kill(); } catch {}
      finish({ ok: false, error: `tagnet timed out after ${Math.round(timeoutMs / 1000)}s`, stderr: err });
    }, timeoutMs) : null;

    proc.stdout.on('data', d => out += d.toString('utf8'));
    proc.stderr.on('data', d => err += d.toString('utf8'));
    proc.on('error', e => {
      if (tmo) clearTimeout(tmo);
      finish({ ok: false, error: e.message + (e.code === 'ENOENT' ? ' — is "python" installed and on PATH?' : ''), stderr: err });
    });
    proc.on('close', code => {
      if (tmo) clearTimeout(tmo);
      let data = null;
      const lines = out.trim().split('\n').filter(Boolean);
      if (lines.length) { try { data = JSON.parse(lines[lines.length - 1]); } catch {} }
      if (code !== 0 && (!data || (data && data.error))) {
        finish({ ok: false, error: (data && data.error) || err.trim() || ('tagnet exited ' + code), stderr: err, data });
      } else {
        finish({ ok: true, data, stderr: err });
      }
    });
    if (stdinData != null) { try { proc.stdin.write(stdinData); } catch {} }
    try { proc.stdin.end(); } catch {}
  });
}

// Generic invoke: renderer passes the argv tail + optional stdin.
ipcMain.handle('tagnet-run', async (_, { workspaceDir, args, stdin, timeoutMs } = {}) =>
  runTagnet(workspaceDir, args || [], stdin != null ? String(stdin) : null, timeoutMs || 0));

// Convenience: probe Ollama reachability + configured models.
ipcMain.handle('tagnet-ping', async (_, { workspaceDir } = {}) =>
  runTagnet(workspaceDir, ['ping'], null, 8000));

/* ── Cubicle terminal ────────────────────────────────────────
   Open a real external console window in a folder, optionally running a
   command (e.g. `claude`). We write a tiny launcher .bat so paths with spaces
   and the `cd` are handled robustly, then `start` a new cmd window on it. */
ipcMain.handle('launch-terminal', async (_, { dir, command } = {}) => {
  try {
    if (!dir || !fs.existsSync(dir)) return { ok: false, error: 'folder not found' };
    const bat = path.join(dir, '_cubicle-launch.bat');
    fs.writeFileSync(bat, `@echo off\r\ncd /d "%~dp0"\r\n${command || ''}\r\n`);
    // New console window; /k keeps it open after the command exits.
    // NOTE: `start`'s FIRST quoted token is the window TITLE — it must be a
    // quoted "" (an empty title) or `start` treats the next word as the program
    // to run ("Windows cannot find 'Cubicle'"). Use verbatim args so the quotes
    // survive and paths with spaces stay intact.
    const argline = `/c start "Cubicle" cmd /k "${bat}"`;
    const proc = spawn('cmd', [argline], { cwd: dir, detached: true, windowsHide: false, windowsVerbatimArguments: true });
    proc.unref();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Run one shell command in a folder, buffered (the Cmd tab's simple console).
ipcMain.handle('shell-exec', async (_, { dir, command } = {}) => {
  return new Promise(resolve => {
    if (!command || !String(command).trim()) { resolve({ ok: false, error: 'empty command' }); return; }
    const cwd = (dir && fs.existsSync(dir)) ? dir : process.cwd();
    let proc;
    try { proc = spawn(String(command), { cwd, shell: true, windowsHide: true }); }
    catch (e) { resolve({ ok: false, error: e.message }); return; }
    let out = '', err = '';
    const tmo = setTimeout(() => { try { proc.kill(); } catch {} }, 30000);
    proc.stdout.on('data', d => out += d.toString('utf8'));
    proc.stderr.on('data', d => err += d.toString('utf8'));
    proc.on('error', e => { clearTimeout(tmo); resolve({ ok: false, error: e.message }); });
    proc.on('close', code => { clearTimeout(tmo); resolve({ ok: true, stdout: out, stderr: err, code }); });
  });
});

/* ── Downloadable packages ───────────────────────────────────
   Non-core rail packages live in <userData>/packages/<id>/, each a folder with
   a manifest.json ({id,name,icon,version,entry}) + an entry JS file that
   registers itself with the renderer. Installed here (not in the install dir)
   so they survive app updates. Install sources: a local .zip/.tgz, or a GitHub
   repo (its tarball). Extraction shells to `tar` (bundled on Windows 10+), so
   no zip dependency is needed. ============================================ */
function packagesDir() {
  const d = path.join(app.getPath('userData'), 'packages');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function downloadFile(url, destPath, redirects = 0) {
  const https = require('https');
  return new Promise((resolve, reject) => {
    if (redirects > 6) return reject(new Error('too many redirects'));
    https.get(url, { headers: { 'User-Agent': 'process-stack-workspace' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(downloadFile(res.headers.location, destPath, redirects + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const out = fs.createWriteStream(destPath);
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve(destPath)));
      out.on('error', reject);
    }).on('error', reject);
  });
}

function extractArchive(archivePath, destDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(destDir, { recursive: true });
    // Windows 10+ bundles bsdtar, which auto-detects .zip and .tar.gz.
    const proc = spawn('tar', ['-xf', archivePath, '-C', destDir], { windowsHide: true });
    let err = '';
    proc.stderr.on('data', d => err += d.toString());
    proc.on('error', reject);
    proc.on('close', code => code === 0 ? resolve(destDir) : reject(new Error('tar failed: ' + (err.trim() || code))));
  });
}

// Find the directory containing a manifest.json (top level, or one level down
// as in a GitHub tarball's `repo-branch/` wrapper).
function findManifestDir(root) {
  if (fs.existsSync(path.join(root, 'manifest.json'))) return root;
  for (const name of fs.readdirSync(root)) {
    const p = path.join(root, name);
    if (fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, 'manifest.json'))) return p;
  }
  return null;
}

function readManifest(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    if (!m || !m.id || !m.entry) return null;
    // Only accept a safe, flat id (used as a folder name and a rail id).
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(m.id)) return null;
    return m;
  } catch { return null; }
}

// Move an extracted package (the dir holding manifest.json) into packages/<id>,
// replacing any previous install.
function installFromDir(srcDir) {
  const m = readManifest(srcDir);
  if (!m) throw new Error('no valid manifest.json (needs id + entry)');
  if (!fs.existsSync(path.join(srcDir, m.entry))) throw new Error('entry file "' + m.entry + '" missing');
  const dest = path.join(packagesDir(), m.id);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(srcDir, dest, { recursive: true });
  return m;
}

ipcMain.handle('packages-list', () => {
  const out = [];
  try {
    for (const id of fs.readdirSync(packagesDir())) {
      const dir = path.join(packagesDir(), id);
      if (!fs.statSync(dir).isDirectory()) continue;
      const m = readManifest(dir);
      if (m) out.push(m);
    }
  } catch {}
  return out;
});

// Return a package's entry JS source so the renderer can run it.
ipcMain.handle('packages-entry-src', (_, id) => {
  try {
    const dir = path.join(packagesDir(), id);
    const m = readManifest(dir);
    if (!m) return { ok: false, error: 'not installed' };
    return { ok: true, id, dir, src: fs.readFileSync(path.join(dir, m.entry), 'utf8') };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('packages-remove', (_, id) => {
  try {
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(id || '')) return { ok: false, error: 'bad id' };
    fs.rmSync(path.join(packagesDir(), id), { recursive: true, force: true });
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Install from a local .zip/.tgz the user picks (or a given path).
ipcMain.handle('packages-install-file', async (_, filePath) => {
  try {
    if (!filePath) {
      const r = await dialog.showOpenDialog(mainWindow, {
        title: 'Install package', properties: ['openFile'],
        filters: [{ name: 'Package archive', extensions: ['zip', 'tgz', 'gz', 'tar'] }],
      });
      if (r.canceled || !r.filePaths[0]) return { ok: false, cancelled: true };
      filePath = r.filePaths[0];
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-'));
    try {
      await extractArchive(filePath, tmp);
      const dir = findManifestDir(tmp);
      if (!dir) return { ok: false, error: 'no manifest.json in archive' };
      const m = installFromDir(dir);
      return { ok: true, manifest: m };
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  } catch (e) { return { ok: false, error: e.message }; }
});

// Install from a GitHub repo: downloads its default-branch tarball.
ipcMain.handle('packages-install-github', async (_, { owner, repo, ref } = {}) => {
  try {
    owner = String(owner || '').trim(); repo = String(repo || '').trim();
    if (!owner || !repo) return { ok: false, error: 'need owner and repo' };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-'));
    try {
      const tgz = path.join(tmp, 'pkg.tar.gz');
      const branch = (ref || '').trim();
      const url = branch
        ? `https://codeload.github.com/${owner}/${repo}/tar.gz/${branch}`
        : `https://api.github.com/repos/${owner}/${repo}/tarball`;
      await downloadFile(url, tgz);
      const ex = path.join(tmp, 'ex');
      await extractArchive(tgz, ex);
      const dir = findManifestDir(ex);
      if (!dir) return { ok: false, error: 'repo has no manifest.json at its root' };
      const m = installFromDir(dir);
      return { ok: true, manifest: m };
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  } catch (e) { return { ok: false, error: e.message }; }
});

// Read a file (stack JSON or markdown)
ipcMain.handle('read-file', async (_, filePath) => {
  try {
    return { ok: true, content: fs.readFileSync(filePath, 'utf8') };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Write a file
ipcMain.handle('write-file', async (_, filePath, content) => {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Read a binary file as a base64 string (used to upload note images to GitHub)
ipcMain.handle('read-file-base64', async (_, filePath) => {
  try {
    return { ok: true, base64: fs.readFileSync(filePath).toString('base64') };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Write a binary file from a base64 string (used for flowchart image sidecars)
ipcMain.handle('write-file-base64', async (_, filePath, base64) => {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(base64, 'base64'));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Delete a file
ipcMain.handle('delete-file', async (_, filePath) => {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Delete a directory and everything in it (used when deleting a network/cubicle,
// which discards its isolated notes).
ipcMain.handle('delete-dir', async (_, dirPath) => {
  try {
    if (dirPath && fs.existsSync(dirPath)) fs.rmSync(dirPath, { recursive: true, force: true });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Rename/move a file
ipcMain.handle('rename-file', async (_, oldPath, newPath) => {
  try {
    fs.mkdirSync(path.dirname(newPath), { recursive: true });
    fs.renameSync(oldPath, newPath);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

/* ── Claude chat (streaming) ─────────────────────────────────
   The renderer sends { reqId, workspaceDir, note, history, question,
   thinking }. We read the API key from claude-config.json in the
   workspace, then stream the response back over per-request channels:
     claude-chat-delta { reqId, type: 'text'|'thinking', text }
     claude-chat-done  { reqId }
     claude-chat-error { reqId, message }
   Abort is requested via the 'claude-chat-abort' channel.
============================================================ */
const CHAT_MODEL   = 'claude-sonnet-4-6';   // hardcoded for v1 — see DEFERRED.md
const CHAT_MAXTOK  = 8192;
const CHAT_SYSTEM  =
  'You are a helpful assistant embedded in a note-taking app. ' +
  "The user's current note is provided below as context. Answer their " +
  'questions about it, or help them think through and develop it. When the ' +
  'note is empty or unrelated to the question, just answer the question directly.';

// Response-length slider → an extra directive appended to the current user turn
// (see claude-chat-start). Index 2 (Standard) is intentionally absent so it
// sends nothing (the unadulterated default). Riding on the live turn keeps it
// out of every cached prefix, so changing the slider never busts a cache.
const CHAT_LENGTH_INSTRUCTIONS = {
  0: 'Answer as concisely as possible — a sentence or two at most, only the essential point. No preamble.',
  1: 'Keep your answer concise and to the point; prefer brevity over completeness.',
  3: 'Give a thorough, detailed answer that fully develops the relevant points.',
  4: 'Give a very detailed, comprehensive answer: explain your reasoning in depth, cover edge cases, and include examples where helpful.',
};

const activeStreams = new Map();   // reqId → stream (for abort)

function readApiKey(workspaceDir) {
  if (!workspaceDir) return null;
  try {
    const raw = fs.readFileSync(path.join(workspaceDir, 'claude-config.json'), 'utf8');
    const cfg = JSON.parse(raw);
    const key = (cfg.apiKey || '').trim();
    return key || null;
  } catch { return null; }
}

/* ── Credentials (Settings → API keys) ──────────────────────
   Read/write the Claude API key + GitHub token in the workspace's
   claude-config.json, preserving any other keys already in the file. */
ipcMain.handle('get-credentials', (_, workspaceDir) => {
  const out = { apiKey: '', githubToken: '', ollamaModel: '', ollamaHost: '', claudeEnabled: false, ollamaEnabled: false };
  if (!workspaceDir) return out;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(workspaceDir, 'claude-config.json'), 'utf8'));
    if (typeof cfg.apiKey === 'string')      out.apiKey = cfg.apiKey;
    if (typeof cfg.githubToken === 'string') out.githubToken = cfg.githubToken;
    if (typeof cfg.ollamaModel === 'string') out.ollamaModel = cfg.ollamaModel;
    if (typeof cfg.ollamaHost === 'string')  out.ollamaHost = cfg.ollamaHost;
    out.claudeEnabled = !!cfg.claudeEnabled;
    out.ollamaEnabled = !!cfg.ollamaEnabled;
  } catch {}
  return out;
});

ipcMain.handle('save-credentials', (_, { workspaceDir, apiKey, githubToken, ollamaModel, ollamaHost, claudeEnabled, ollamaEnabled } = {}) => {
  if (!workspaceDir) return { ok: false, error: 'Open a workspace first — credentials are stored per workspace.' };
  const file = path.join(workspaceDir, 'claude-config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (typeof apiKey === 'string')       cfg.apiKey = apiKey.trim();
  if (typeof githubToken === 'string')  cfg.githubToken = githubToken.trim();
  if (typeof ollamaModel === 'string')  cfg.ollamaModel = ollamaModel.trim();
  if (typeof ollamaHost === 'string')   cfg.ollamaHost = ollamaHost.trim();
  if (typeof claudeEnabled === 'boolean') cfg.claudeEnabled = claudeEnabled;
  if (typeof ollamaEnabled === 'boolean') cfg.ollamaEnabled = ollamaEnabled;
  try { fs.writeFileSync(file, JSON.stringify(cfg, null, 2)); return { ok: true }; }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.on('claude-chat-start', async (event, payload) => {
  const { reqId, workspaceDir, note, history, question, thinking, length } = payload;
  const send = (channel, data) => {
    if (!event.sender.isDestroyed()) event.sender.send(channel, data);
  };

  const apiKey = readApiKey(workspaceDir);
  if (!apiKey) {
    send('claude-chat-error', {
      reqId,
      message: 'No API key configured. Create claude-config.json in your workspace folder with {"apiKey": "sk-ant-..."}.',
    });
    return;
  }

  try {
    const client = new Anthropic({ apiKey });

    const system = [
      { type: 'text', text: CHAT_SYSTEM },
      {
        type: 'text',
        text: 'CURRENT NOTE:\n\n' + (note && note.trim() ? note : '(the note is currently empty)'),
        cache_control: { type: 'ephemeral' },
      },
    ];

    // Cache the conversation prefix too: tag the last prior turn as a cache
    // breakpoint so earlier turns are read from cache (~0.1x input price) instead
    // of being re-billed in full on every turn. The growing history is the
    // dominant cost in a long chat. The note already holds its own breakpoint,
    // so this uses 2 of the 4 allowed. (Prefixes under the model's minimum just
    // aren't cached — no harm to short chats.)
    const hist = Array.isArray(history) ? history : [];
    const messages = hist.map((m, i) => (
      i === hist.length - 1 && m.content
        ? { role: m.role, content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }] }
        : { role: m.role, content: m.content }
    ));

    // The length directive rides on the current turn (not system) so toggling
    // the slider never invalidates the note or history caches.
    const lengthInstr = CHAT_LENGTH_INSTRUCTIONS[length];
    messages.push({ role: 'user', content: lengthInstr ? question + '\n\n' + lengthInstr : question });

    const params = { model: CHAT_MODEL, max_tokens: CHAT_MAXTOK, system, messages };
    if (thinking) params.thinking = { type: 'adaptive', display: 'summarized' };

    const stream = client.messages.stream(params);
    activeStreams.set(reqId, stream);

    for await (const ev of stream) {
      if (ev.type === 'content_block_delta') {
        if (ev.delta.type === 'text_delta') {
          send('claude-chat-delta', { reqId, type: 'text', text: ev.delta.text });
        } else if (ev.delta.type === 'thinking_delta') {
          send('claude-chat-delta', { reqId, type: 'thinking', text: ev.delta.thinking });
        }
      }
    }

    const finalChat = await stream.finalMessage();
    send('claude-chat-done', { reqId, usage: finalChat ? finalChat.usage : null, model: CHAT_MODEL });
  } catch (e) {
    // Abort surfaces as an error; flag it so the renderer can treat it gently.
    const aborted = e && (e.name === 'AbortError' || /abort/i.test(e.message || ''));
    send('claude-chat-error', { reqId, message: e.message || String(e), aborted: !!aborted });
  } finally {
    activeStreams.delete(reqId);
  }
});

ipcMain.on('claude-chat-abort', (_, { reqId }) => {
  const stream = activeStreams.get(reqId);
  if (stream) { try { stream.abort(); } catch {} }
});

// Expose the main-process system prompts so the Settings page can display them.
ipcMain.handle('get-system-prompts', () => [
  { id: 'chat', name: 'Note chat', model: CHAT_MODEL,
    desc: 'Sent when you chat with Claude about a note (the Claude Chat tab). The note itself is appended as cached context after this.',
    text: CHAT_SYSTEM },
  { id: 'chat-length', name: 'Note chat — length directives', model: CHAT_MODEL,
    desc: 'Appended to your question based on the chat Length slider (index 2 = Standard sends nothing).',
    text: Object.entries(CHAT_LENGTH_INSTRUCTIONS).map(([k, v]) => `[${k}] ${v}`).join('\n\n') },
  { id: 'problems-gen', name: 'Problem-set generation', model: PROBLEMS_MODEL,
    desc: 'Generates the multiple-choice / written-answer questions in the Problem Sets tab. The note is appended as cached context; questions are returned via a tool call.',
    text: PROBLEMS_GEN_SYSTEM },
  { id: 'problems-sol', name: 'Worked solution', model: PROBLEMS_MODEL,
    desc: 'Streams a worked solution for a written-answer question. The note is appended as cached context.',
    text: PROBLEMS_SOL_SYSTEM },
]);

/* ── Problem-set generation (one-shot, structured) ───────────
   The renderer asks for a quiz built from the current note. We force a
   clean, parseable shape with a tool the model must call, then hand the
   parsed questions back in one message:
     claude-problems-result { reqId, ok, items[], usage, model, message }
   `type` is 'mc' (multiple choice) or 'written' (long-answer prompts).
============================================================ */
const PROBLEMS_MODEL  = 'claude-sonnet-4-6';
const PROBLEMS_MAXTOK = 8192;
const PROBLEMS_GEN_SYSTEM =
  'You are an expert tutor and exam writer. You create high-quality study problems grounded strictly in the material the student gives you. ' +
  'Test genuine understanding (not trivia), keep questions unambiguous and self-contained, and base everything on the provided note. ' +
  'Always return your questions by calling the emit_questions tool.';

ipcMain.on('claude-problems-generate', async (event, payload) => {
  const { reqId, workspaceDir, type, note, count, difficulty, focus } = payload;
  const send = (channel, data) => { if (!event.sender.isDestroyed()) event.sender.send(channel, data); };

  const apiKey = readApiKey(workspaceDir);
  if (!apiKey) {
    send('claude-problems-result', { reqId, ok: false, message: 'No API key configured. Create claude-config.json in your workspace folder with {"apiKey": "sk-ant-..."}.' });
    return;
  }

  const n = Math.max(3, Math.min(20, parseInt(count, 10) || 8));
  const isMc = type === 'mc';
  const tool = isMc ? {
    name: 'emit_questions',
    description: 'Return the generated multiple-choice questions.',
    input_schema: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              question:     { type: 'string', description: 'The question stem. May use $…$/$$…$$ LaTeX and markdown.' },
              options:      { type: 'array', items: { type: 'string' }, description: 'Exactly four answer choices.' },
              correctIndex: { type: 'integer', description: 'Zero-based index (0–3) of the correct option.' },
              explanation:  { type: 'string', description: 'A short explanation of why the correct option is right.' },
            },
            required: ['question', 'options', 'correctIndex', 'explanation'],
          },
        },
      },
      required: ['questions'],
    },
  } : {
    name: 'emit_questions',
    description: 'Return the generated written-answer questions.',
    input_schema: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string', description: 'A written-answer / long-form question or exercise. May use $…$/$$…$$ LaTeX and markdown.' },
            },
            required: ['question'],
          },
        },
      },
      required: ['questions'],
    },
  };

  const diffLine = (difficulty && difficulty !== 'Mixed')
    ? `Target difficulty: ${difficulty}.`
    : 'Mix the difficulty across the set, from straightforward recall to harder synthesis.';
  const focusLine = (focus && focus.trim()) ? `Concentrate the questions on: ${focus.trim()}.` : '';
  const kind = isMc
    ? `${n} multiple-choice questions, each with exactly four options and one correct answer`
    : `${n} written-answer (long-form) questions or exercises that require worked, explanatory answers`;

  const system = [
    { type: 'text', text: PROBLEMS_GEN_SYSTEM },
    {
      type: 'text',
      text: 'STUDY NOTE:\n\n' + (note && note.trim() ? note : '(the note is currently empty — generate reasonable questions on the apparent topic, or, if nothing is discernible, return an empty list)'),
      cache_control: { type: 'ephemeral' },
    },
  ];
  const userText = `Create ${kind} based on the study note above. ${diffLine} ${focusLine}`.replace(/\s+/g, ' ').trim()
    + (isMc ? ' For each, give a brief explanation of the correct answer.' : '');

  try {
    const client = new Anthropic({ apiKey });
    const msg = await client.messages.create({
      model: PROBLEMS_MODEL,
      max_tokens: PROBLEMS_MAXTOK,
      system,
      tools: [tool],
      tool_choice: { type: 'tool', name: 'emit_questions' },
      messages: [{ role: 'user', content: userText }],
    });

    const block = (msg.content || []).find(b => b.type === 'tool_use');
    let items = block && block.input && Array.isArray(block.input.questions) ? block.input.questions : [];
    if (isMc) {
      // Keep only well-formed MC items (4 options + an in-range correct index).
      items = items.filter(it => it && typeof it.question === 'string' && Array.isArray(it.options) && it.options.length >= 2)
        .map(it => {
          const options = it.options.slice(0, 4);
          let ci = Number.isInteger(it.correctIndex) ? it.correctIndex : 0;
          if (ci < 0 || ci >= options.length) ci = 0;
          return { question: it.question, options, correctIndex: ci, explanation: it.explanation || '' };
        });
    } else {
      items = items.filter(it => it && typeof it.question === 'string' && it.question.trim())
        .map(it => ({ question: it.question }));
    }

    send('claude-problems-result', { reqId, ok: true, items, usage: msg.usage || null, model: PROBLEMS_MODEL });
  } catch (e) {
    send('claude-problems-result', { reqId, ok: false, message: e.message || String(e) });
  }
});

/* ── Worked-solution streaming (for one written question) ────
   Channels mirror the chat ones:
     claude-problems-solution-delta { reqId, text }
     claude-problems-solution-done  { reqId, usage, model }
     claude-problems-solution-error { reqId, message }
============================================================ */
const PROBLEMS_SOL_SYSTEM =
  'You are an expert tutor. The student is working through a question generated from their study note (provided below as context). ' +
  'Give a clear, complete worked solution: show the reasoning step by step, then state the final answer. ' +
  'Use markdown and $…$/$$…$$ LaTeX for any mathematics. Be rigorous but concise.';

ipcMain.on('claude-problems-solution-start', async (event, payload) => {
  const { reqId, workspaceDir, note, question } = payload;
  const send = (channel, data) => { if (!event.sender.isDestroyed()) event.sender.send(channel, data); };

  const apiKey = readApiKey(workspaceDir);
  if (!apiKey) {
    send('claude-problems-solution-error', { reqId, message: 'No API key configured. Create claude-config.json in your workspace folder with {"apiKey": "sk-ant-..."}.' });
    return;
  }

  try {
    const client = new Anthropic({ apiKey });
    const system = [
      { type: 'text', text: PROBLEMS_SOL_SYSTEM },
      { type: 'text', text: 'STUDY NOTE:\n\n' + (note && note.trim() ? note : '(the note is empty)'), cache_control: { type: 'ephemeral' } },
    ];
    const stream = client.messages.stream({
      model: PROBLEMS_MODEL,
      max_tokens: PROBLEMS_MAXTOK,
      system,
      messages: [{ role: 'user', content: 'Give a full worked solution to this question:\n\n' + (question || '') }],
    });
    activeStreams.set(reqId, stream);

    for await (const ev of stream) {
      if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
        send('claude-problems-solution-delta', { reqId, text: ev.delta.text });
      }
    }
    const final = await stream.finalMessage();
    send('claude-problems-solution-done', { reqId, usage: final ? final.usage : null, model: PROBLEMS_MODEL });
  } catch (e) {
    const aborted = e && (e.name === 'AbortError' || /abort/i.test(e.message || ''));
    send('claude-problems-solution-error', { reqId, message: e.message || String(e), aborted: !!aborted });
  } finally {
    activeStreams.delete(reqId);
  }
});

/* ── Supervised Claude looping (streaming) ───────────────────
   The renderer owns the loop: it sends ONE iteration at a time as a
   complete { system, messages } turn and we stream the model's reply
   back. The renderer accumulates the reply into its growing stream,
   parses tool calls (future), injects results / a continue nudge, and
   fires the next iteration. Payload:
     { reqId, workspaceDir, model, system, messages, maxTokens, thinking }
   Channels mirror the chat ones:
     claude-loop-delta { reqId, type: 'text'|'thinking', text }
     claude-loop-done  { reqId, stopReason }
     claude-loop-error { reqId, message, aborted }
   Abort via 'claude-loop-abort'.
============================================================ */
ipcMain.on('claude-loop-iterate', async (event, payload) => {
  const { reqId, workspaceDir, model, system, messages, maxTokens, thinking } = payload;
  const send = (channel, data) => {
    if (!event.sender.isDestroyed()) event.sender.send(channel, data);
  };

  const apiKey = readApiKey(workspaceDir);
  if (!apiKey) {
    send('claude-loop-error', {
      reqId,
      message: 'No API key configured. Create claude-config.json in your workspace folder with {"apiKey": "sk-ant-..."}.',
    });
    return;
  }

  try {
    const client = new Anthropic({ apiKey });

    const sys = [];
    if (system && system.trim()) {
      sys.push({ type: 'text', text: system, cache_control: { type: 'ephemeral' } });
    }

    const params = {
      model: model || 'claude-sonnet-4-6',
      max_tokens: Math.max(64, Math.min(8192, maxTokens || 1024)),
      messages: Array.isArray(messages) ? messages : [],
    };
    if (sys.length) params.system = sys;
    if (thinking) params.thinking = { type: 'adaptive', display: 'summarized' };
    // Auto-cache the growing prefix so each iteration re-reads prior turns at
    // cache-read price (~0.1x) instead of full input price, within the TTL.
    params.cache_control = { type: 'ephemeral' };

    const stream = client.messages.stream(params);
    activeStreams.set(reqId, stream);

    for await (const ev of stream) {
      if (ev.type === 'content_block_delta') {
        if (ev.delta.type === 'text_delta') {
          send('claude-loop-delta', { reqId, type: 'text', text: ev.delta.text });
        } else if (ev.delta.type === 'thinking_delta') {
          send('claude-loop-delta', { reqId, type: 'thinking', text: ev.delta.thinking });
        }
      }
    }

    const final = await stream.finalMessage();
    send('claude-loop-done', { reqId, stopReason: final ? final.stop_reason : null, usage: final ? final.usage : null, model: payload.model });
  } catch (e) {
    const aborted = e && (e.name === 'AbortError' || /abort/i.test(e.message || ''));
    send('claude-loop-error', { reqId, message: e.message || String(e), aborted: !!aborted });
  } finally {
    activeStreams.delete(reqId);
  }
});

ipcMain.on('claude-loop-abort', (_, { reqId }) => {
  const stream = activeStreams.get(reqId);
  if (stream) { try { stream.abort(); } catch {} }
});
