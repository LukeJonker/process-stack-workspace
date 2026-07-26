# Releasing Process Stack Workspace

## One-time setup

1. Create a **public** GitHub repository called `process-stack-workspace` under the `LukeJonker` account.
2. Push the code:
   ```
   git init
   git add .
   git commit -m "Initial release"
   git remote add origin https://github.com/LukeJonker/process-stack-workspace.git
   git push -u origin main
   ```
   (`.gitignore` already keeps your personal workspace folders, notes, and build
   output out of the repo.)
4. Create a GitHub personal access token with the `repo` scope
   (github.com → Settings → Developer settings → Fine-grained or classic token).

## Publishing a release

1. Bump `version` in `package.json` (e.g. `1.0.0` → `1.0.1`). Users only see
   updates when the version number increases.
2. Build and upload:
   ```
   $env:GH_TOKEN = "<your token>"
   npm run release
   ```
   This builds the installer and uploads it to a **draft** GitHub release.
3. Open the repo's Releases page and press **Publish** on the draft.

## What users experience

- They download `Process Stack Workspace Setup <version>.exe` from your
  Releases page and run it — no admin rights needed. It installs per-user and
  creates a Start-menu entry they can pin to the taskbar.
- On launch the installed app checks your Releases for a newer version,
  downloads it in the background, and installs it the next time they quit.
- **Updates never touch user data.** Notes/workspaces live wherever the user
  chose them, and app settings live in `%APPDATA%\Process Stack Workspace`;
  an update only replaces the program files.
- The build is unsigned, so the first download shows a Windows SmartScreen
  warning ("More info" → "Run anyway"). Code-signing certificates make that
  go away but cost money — fine to skip while the audience is small.

## Local test build (no upload)

```
npm run dist
```

The installer lands in `dist\`.

## Notes

- The Network section's tagging engine (`tagnet/`) ships with the installer,
  but it needs Python + Ollama on the user's machine; without them the app
  still runs and the Network section simply reports the engine as offline.
- Built-in packages (Math, Tasks, Agentic) ship with the app and are toggled in
  Settings → Packages. **Third-party packages** are downloadable: users install
  them from a GitHub repo or a local archive in that same page. See `PACKAGES.md`
  for the package format and `examples/hello-package/` for a working template.
