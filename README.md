# bare

A minimalist, macOS-first code editor with persistent daemon-backed terminals, declarative-only plugins, zero AI features, zero telemetry, and no scripting plugin host.

## Layout

- `crates/bare-protocol`: shared IPC message types, NDJSON framing, cross-platform local socket endpoint resolution, and client helpers.
- `crates/bare-server`: async background daemon owning persistent `portable-pty` + `vt100` terminal sessions and CLI-to-GUI handoff routing.
- `crates/bare-cli`: `bare` CLI (`bare .`, `bare file:line:col`, `ping`, `status`, `projects`, `open`, `server start`, `server stop`).
- `src-tauri/`: Tauri v2 desktop wrapper with `.gitignore`-aware workspace/search, declarative plugin loader (themes, LSP, external CLI formatters), navigation-only Rust LSP client (definition & call hierarchy), 2-tier CLI formatter, and a thin `#[cfg(target_os = "macos")]` layer.
- `src/`: Vite, React, and TypeScript UI with CodeMirror 6 and a lightweight DOM terminal viewport (`TerminalView.tsx`).

## CLI & Key Shortcuts

- `bare .` / `bare path/to/file.rs:42:7`: opens the directory or file in the running GUI window (auto-starting `bare-server` and launching the app if needed).
- `Mod+,` settings, `Mod+1..9` switch project (and its default terminal), `Mod+Shift+1..9` switch terminal within the project.
- `Mod+P` quick open, `Mod+S` format & save, `Mod+W` close tab, `Mod+Shift+W` close window.
- `Mod+F` / `Mod+Alt+F` find & replace in file, `Mod+Shift+F` find in project, `Mod+G` / `Mod+Shift+G` next/previous match, `Mod+D` / `Alt+Click` multi-cursor, `F12` / `Mod+Click` go to definition, `Shift+F12` call hierarchy (callers & callees).
- Terminal: `Cmd+K` clear, `Cmd+Left/Right` line start/end, `Cmd+Backspace/Delete` kill to line start/end, `Alt+Left/Right/Backspace/Delete` word motion/delete, `Cmd+Up/Down/Home/End/PageUp/PageDown` scrollback.

## Development, Bundling & Verification

```sh
pnpm install
pnpm dev
pnpm build
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo build --workspace
pnpm run bundle:macos
```

## Downloads (GitHub Actions)

The **Build & Bundle** workflow (`.github/workflows/build.yml`) builds downloadable macOS artifacts (`Bare-macos-arm64.dmg` and `Bare-macos-arm64.tar.gz`) on every push/PR to `main`, on `v*` tags (attached to a GitHub Release alongside `x64`), and on manual **Run workflow** dispatch (with an optional `build_intel` toggle).

Bundles are ad-hoc signed rather than notarized. On first launch after downloading, clear Gatekeeper quarantine once if macOS blocks opening:

```sh
xattr -cr /Applications/Bare.app
```

Declarative plugins live under `~/.config/bare/plugins/` (`themes/*.json`, `languages/<name>/plugin.toml`, `formatters/<name>/plugin.toml`) with managed binaries under `~/.config/bare/bin/`. Install curated languages (`go`, `rust`, `python`, `typescript`, `cpp`), themes (`catppuccin-mocha`, `tokyo-night`, `github-light`), or remote `.toml`/`.json` URLs via `bare plugin list|install|remove` or the in-app **Plugins** dialog. See [PRD.md](PRD.md) for the full architecture and spec.
