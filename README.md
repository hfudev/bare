# bare

A minimalist, macOS-first code editor with persistent daemon-backed terminals, declarative-only plugins, zero AI features, zero telemetry, and no scripting plugin host.

## Layout

- `crates/bare-protocol`: shared IPC message types, NDJSON framing, cross-platform local socket endpoint resolution, and client helpers.
- `crates/bare-server`: async background daemon owning persistent `portable-pty` + `vt100` terminal sessions and CLI-to-GUI handoff routing.
- `crates/bare-cli`: `bare` CLI (`bare .`, `bare file:line:col`, `ping`, `status`, `projects`, `open`, `server start|stop|restart`, `plugin list|install|remove`, `doctor [--install]`).
- `src-tauri/`: Tauri v2 desktop wrapper with `.gitignore`-aware workspace/search, declarative plugin loader (themes, LSP, external CLI formatters), navigation-only Rust LSP client (definition, implementation, references, call hierarchy, opt-in diagnostics), 2-tier CLI formatter, and a thin `#[cfg(target_os = "macos")]` layer.
- `src/`: Vite, React, and TypeScript UI with CodeMirror 6 and a lightweight DOM terminal viewport (`TerminalView.tsx`).

## CLI & Key Shortcuts

- `bare .` / `bare path/to/file.rs:42:7`: opens the directory or file in the running GUI window (auto-starting or auto-restarting a stale `bare-server` and launching the app if needed). Use `bare server restart` to restart the daemon manually. When a newer/rebuilt app or CLI connects, `bare-server` restarts automatically using binary fingerprint/protocol/version checks (open project metadata persists across restart, while active terminal shells terminate during daemon replacement). Debug/dev builds default to `/tmp/bare-<uid>-dev/server.sock`, isolated from packaged release builds at `/tmp/bare-<uid>/server.sock` (override either with `BARE_SOCKET`).
- `Mod+,` settings, `Mod+1..9` / `Mod+↑/↓` switch project or open worktree, `Mod+Shift+1..9` switch terminal, `Mod+Alt+←/→` switch adjacent tab (editor, sidebar, or terminal). Multi-worktree Git repos group hierarchically in the sidebar for one-click file-tree and workspace switching.
- `Ctrl+Shift+~` toggle terminal panel, `Mod+T` new terminal (when focused), `Mod+W` close active tab/terminal, `Mod+Shift+T` reopen closed tab, `Mod+Shift+W` close window.
- `Mod+P` quick open (`:line` to jump in active file), `Mod+S` format & save, `Mod+F` / `Mod+Alt+F` find & replace in file, `Mod+Shift+F` find in project, `Mod+G` / `Mod+Shift+G` next/previous match, `Mod+D` multi-cursor, `Mod+=` / `Mod+-` / `Mod+0` zoom font size.
- LSP: `Mod+B` / `Mod+Click` go to definition, `Mod+Shift+B` go to implementation, `Mod+[` / `Mod+]` jump back/forward; Find All References and Call Hierarchy via editor right-click menu.
- Terminal: `Cmd+K` clear, `Cmd+←/→/Backspace/Delete` line motion/kill, `Alt+←/→/Backspace/Delete` word motion/delete, `Shift+PageUp/Down` and `Cmd+Home/End/PageUp/Down` scrollback, `Mod+Click` open `file:line:col` or URL.

See [KEYMAPS.md](KEYMAPS.md) for the complete keymap, context menu, and sidebar button reference.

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

## Install & Downloads (Homebrew / GitHub Actions)

On macOS, install via the in-repo Homebrew Cask (places `Bare.app` in `/Applications`, links the `bare` CLI onto `PATH`, and strips the ad-hoc quarantine attribute in `postflight_steps`):

```sh
brew tap hfudev/bare https://github.com/hfudev/bare
brew install --cask hfudev/bare/bare
```

The **Build & Bundle** workflow (`.github/workflows/build.yml`) builds downloadable macOS Apple Silicon artifacts (`Bare-macos-arm64.dmg` and `Bare-macos-arm64.tar.gz`) on every push/PR to `main`, on manual **Run workflow** dispatch, and on `v*` tags, where it publishes the `arm64` artifacts plus `SHA256SUMS.txt` (with release notes extracted from `CHANGELOG.md`) to a GitHub Release and automatically updates `Casks/bare.rb` on `main`.

Releases use [Commitizen](https://commitizen-tools.github.io/commitizen/) (`.cz.toml`) to bump `Cargo.toml`, `Cargo.lock`, `package.json`, and `src-tauri/tauri.conf.json`, generate `CHANGELOG.md`, and create the `vX.Y.Z` tag. Release either locally with `cz bump && git push --follow-tags`, or directly in GitHub Actions by running the **Release** workflow (`.github/workflows/release.yml`).

Bundles are ad-hoc signed rather than notarized. If you install a DMG/tarball manually instead of via Homebrew, clear Gatekeeper quarantine once on first launch if macOS blocks opening:

```sh
xattr -cr /Applications/Bare.app
```

Declarative plugins live under `~/.config/bare/plugins/` (`themes/*.json`, `languages/<name>/plugin.toml`) with managed binaries under `~/.config/bare/bin/`. All built-in language manifests (`go`, `rust`, `python`, `typescript`, `cpp`, `yaml`, `toml`, `shell`, `json`) are installed automatically on first run (without resurrecting plugins you remove). Run `bare doctor` to check missing LSP/formatter binaries, `bare doctor --install` (or **Plugins → Doctor** in the app) to download them, or manage themes (`catppuccin-mocha`, `tokyo-night`, `github-light`) and remote `.toml`/`.json` URLs via `bare plugin list|install|remove`. See [PRD.md](PRD.md) for the full architecture and spec.
