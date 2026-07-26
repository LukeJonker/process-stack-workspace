/* Scratchpad — minimal example package.
   The host calls this file once at load with `LEPackages` in scope. Register a
   section: mount(area, sidebar, api) builds the UI; api.storage reads/writes a
   per-package JSON file in the current workspace (so the package is just
   another writer into the file bank, never into program logic). */
LEPackages.register({
  async mount(area, sidebar, api) {
    sidebar.innerHTML =
      '<div class="sidebar-section-label"><i class="ti ti-note"></i> SCRATCHPAD</div>' +
      '<div class="settings-hint" style="padding:10px 12px;">A single scratch note, saved into this workspace as <code>.pkg-scratchpad.json</code>.</div>';

    area.style.padding = '18px';
    const ta = document.createElement('textarea');
    ta.style.cssText = 'width:100%;height:calc(100% - 40px);background:#15140c;color:#c5bba6;border:1px solid #3a3730;border-radius:6px;padding:12px;font-family:Consolas,monospace;font-size:13px;resize:none;';
    ta.placeholder = 'Type anything… it saves automatically.';
    const status = document.createElement('div');
    status.style.cssText = 'color:#6b6457;font-size:11px;padding:8px 2px;';
    area.appendChild(ta); area.appendChild(status);

    const saved = await api.storage.get();
    ta.value = (saved && saved.text) || '';

    let t = null;
    ta.addEventListener('input', () => {
      status.textContent = 'saving…';
      clearTimeout(t);
      t = setTimeout(async () => {
        const ok = await api.storage.set({ text: ta.value });
        status.textContent = ok ? 'saved' : 'open a workspace to save';
      }, 400);
    });
  },
});
