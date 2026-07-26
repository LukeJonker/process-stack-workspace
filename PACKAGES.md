# Authoring a package

A **package** adds a rail tab with its own section. Note workspace and Networks
are core (built in); everything else can be an installed package. Users add them
in **Settings → Packages → Install from GitHub / Install from file**, and
reorder / re-icon / remove them there.

Installed packages live in `%APPDATA%\Process Stack Workspace\packages\<id>\`,
so they survive app updates. Files a package saves go into the open **workspace**
folder — never into the program — so user data stays in one place.

## Layout

A package is a folder (or a `.zip` / `.tar.gz` of that folder, or a GitHub repo)
with a manifest and an entry script:

```
my-package/
  manifest.json
  index.js
```

### manifest.json

```json
{
  "id": "scratchpad",          // unique, [a-z0-9_-]; also the folder + rail id
  "name": "Scratchpad",        // shown on the rail tab + Settings
  "icon": "ti-note",           // any Tabler icon name (tabler.io/icons)
  "version": "1.0.0",
  "description": "One-line summary shown in Settings.",
  "entry": "index.js"          // the script the host runs
}
```

### entry script

The host runs the entry script once at startup with `LEPackages` in scope. Call
`LEPackages.register({ mount })`:

```js
LEPackages.register({
  // area  – your main content div (right of the sidebar)
  // sidebar – your left sidebar div
  // api   – { workspaceDir, storage:{get,set}, ui:{showMessage,makeEl,icon} }
  async mount(area, sidebar, api) {
    sidebar.innerHTML = '<div class="sidebar-section-label">MY PACKAGE</div>';
    const saved = await api.storage.get();          // reads .pkg-<id>.json
    // …build your UI in `area`…
    await api.storage.set({ any: 'json' });         // writes .pkg-<id>.json
  },
  // optional: called each time the tab is re-shown after the first mount
  onShow() {},
});
```

`mount` runs once (lazily, the first time the tab is opened). `api.storage`
reads/writes a single JSON file `.pkg-<id>.json` in the current workspace.

See `examples/hello-package/` for a complete working example (the Scratchpad).

## Distributing

- **GitHub:** put `manifest.json` + your entry file at the repo root. Users
  install with `owner/repo` (optionally `owner/repo#branch`).
- **File:** `tar -czf my-package.tgz -C my-package .` (or zip the folder) and
  share the archive; users pick it with "Install from file".
