# bare — Product Requirements & Architecture

## 1. Product Vision & Strict Non-Goals

`bare` is a minimalist, fast, macOS-first code editor built to stay small, legible, and hackable from top to bottom. Its core promise is instant per-project context switching in a single window backed by persistent terminal sessions that survive closing and reopening the GUI.

Strict non-goals: zero AI features, zero telemetry or analytics, and zero executable or scripting plugin host.

## 2. Architecture Overview

The repository is a single Cargo workspace paired with a Vite, React, and TypeScript frontend:

- `crates/bare-protocol`: typed NDJSON IPC messages (`Request`, `Response`, `ServerStatus`, `ProjectInfo`, `TerminalInfo`, and run-length-encoded `TerminalSnapshot` types), framing helpers with a 4 MiB hard cap, cross-platform local socket endpoint resolution, `expand_tilde`, blocking client helpers, and shared declarative plugin catalog/installer helpers (`plugins`).
- `crates/bare-server`: async `tokio`-multiplexed background daemon owning the IPC socket, persistent `portable-pty` processes parsed through `vt100` (chosen over heavier VT crates for pure-Rust simplicity, zero GUI dependencies, and readability) with ~2000-line scrollback, OSC 7 `cwd` tracking, VT query responses, locale/`TERM_PROGRAM` env sanitization, and CLI-to-GUI handoff routing. Closing or reopening the GUI reconnects to `bare-server` and restores running per-project terminals instantaneously, while switching projects inside one window never kills active shells.
- `crates/bare-cli`: `bare` CLI binary exposing `bare .`, `bare file:line:col`, `ping`, `status`, `projects`, `open <path>`, `server start|stop|restart`, and `plugin list|install|remove` (with auto-start and stale-server auto-restart when `bare-server` is reachable alongside the binary or on `PATH`).
- `src-tauri/`: thin Tauri v2 shell exposing desktop commands backed by `bare-protocol`, native folder selection (`tauri-plugin-dialog`), a single active `subscribe_terminal` event forwarder (`bare://terminal-snapshot`), non-blocking Git worktree discovery (`list_git_worktrees`), `.gitignore`-aware workspace/search, declarative plugin loader, navigation-only Rust LSP client, 2-tier CLI formatter, and a thin `#[cfg(target_os = "macos")]` layer.
- `src/`: minimal React + TypeScript UI shell with CSS-variable light/dark theming, CodeMirror 6 editor, single-window project and hierarchical Git worktree switcher (`ProjectSidebar.tsx`, `worktreeGroups.ts`), cached `FileTree.tsx`, lightweight DOM terminal viewport (`TerminalView.tsx`, zero external terminal UI libraries), `QuickOpenDialog.tsx`, and `PluginsDialog.tsx`.

Cross-platform core abstractions are built in from Day 1:

- `interprocess` for local IPC (Unix domain sockets on Unix, named pipes on Windows), respecting macOS's 104-byte `sockaddr_un.sun_path` limit by defaulting to `/tmp/bare-<uid>/server.sock` in release builds and `/tmp/bare-<uid>-dev/server.sock` in debug builds unless `BARE_SOCKET` overrides it.
- `portable-pty` for pseudo-terminals.
- `directories` for OS-standard config and data locations.
- `Mod` keymap abstraction mapping to `Cmd` on macOS and `Ctrl` elsewhere.
- A thin `#[cfg(target_os = "macos")]` layer for macOS window and bundling polish.

## 3. Declarative-Only Plugin Spec

Plugins live under `~/.config/bare/plugins/` and are strictly limited to three declarative, zero-script capabilities (`Theme`, `LSP`, and `Formatter`) with no code execution:

- **Theme plugin** (`~/.config/bare/plugins/themes/*.json`): pure JSON palette and token color definitions, optionally compatible with VS Code `colors` and `tokenColors` keys.
- **LSP plugin** (`~/.config/bare/plugins/languages/<name>/plugin.toml`): declarative `[lsp]` block declaring language IDs/extensions, `command`, `args`, `initialization_options`, `root_markers`, and env/venv lookup.
- **Formatter plugin** (`~/.config/bare/plugins/languages/<name>/plugin.toml`): ultra-simple declarative `[formatter]` block with `languages` / `extensions`, `command`, `args` (supporting a `{file}` placeholder), and optional `timeout_ms` (default `5000`). Uses a fixed single-pass `stdin -> stdout` contract only — no temp-file modes, no custom scripts, and no lifecycle hooks.

```toml
[formatter]
languages = ["python"]
extensions = ["py"]
command = "ruff"
args = ["format", "--stdin-filename", "{file}", "-"]
timeout_ms = 5000 # optional (default 5000)
```

A built-in curated catalog (`go`, `rust`, `python`, `typescript`, `cpp`, `yaml`, `toml`, `shell`, `json`, `catppuccin-mocha`, `tokyo-night`, `github-light`) and remote `.toml`/`.json` URL downloads are supported via `bare plugin list|install|remove`, `bare doctor [--install]`, and the in-app **Plugins** dialog. All built-in language manifests are auto-seeded once on first run (without resurrecting removed plugins), and managed LSP/formatter binaries are stored under `~/.config/bare/bin/`.

## 4. Format-on-Save Design

Format-on-save resolves formatters in a strict precedence order:

1. **User config override**: explicit per-language external CLI formatter (`stdin -> stdout`) configured in user settings.
2. **Installed `Formatter` plugin**: matching declarative `[formatter]` block loaded from `~/.config/bare/plugins/` (`stdin -> stdout`, enforcing `timeout_ms`).

Every formatting pass is guarded by a document version check so slow runs never overwrite newer edits, alongside baseline whitespace hygiene settings (`trimTrailingWhitespace` and `insertFinalNewline`).

## 5. Step-by-Step Roadmap & Checklist

### Step 0 — Skeleton & Daemon IPC
- [x] Initial `PRD.md`, `.gitignore`, and concise `README.md` (Commit 1).
- [x] Root Cargo workspace with `bare-protocol`, `bare-server`, and `bare-cli` (Commit 2).
- [x] `bare-server` safe stale-socket handling, `Ping`/`Status`/`Shutdown`, and lifecycle integration test.
- [x] `bare` CLI subcommands (`ping`, `status`, `server start`, `server stop`) with sibling daemon auto-start.
- [x] Tauri v2 + Vite/React/TypeScript desktop shell with 3-pane placeholder layout and live `bare-server` status bar (Commit 3).
- [x] Full Step 0 verification (`cargo test`, `cargo clippy`, `tsc`, `vite build`, `cargo build`, isolated CLI smoke test).

### Step 1 — Persistent Terminals & Multi-Project Switcher
- [x] Upgrade `bare-server` to async multiplexing (`tokio`) for concurrent clients and PTY streams.
- [x] Implement persistent PTY manager (`portable-pty`) with VT screen grid/scrollback and `cwd` tracking.
- [x] Add project registration and single-window multi-project switcher UI.
- [x] Add lightweight DOM terminal viewport (`TerminalView.tsx`) attached to `bare-server` streams (replacing the earlier Canvas renderer).
- [x] Acceptance: switch between 2-3 live projects without killing shells; quit and reopen GUI and restore running terminal screens intact.

### Step 2 — Editor Core & Project Navigation
- [x] `.gitignore`-aware file tree sidebar (`ignore`).
- [x] `Mod+P` quick open and project-wide text search (`ignore`).
- [x] CodeMirror 6 editor with tabs, `Mod+D` multi-cursor, built-in highlighting (JS/TS, Rust, Python, Go, C/C++, HTML, CSS, JSON, YAML, Markdown, TOML, Shell, Dockerfile), save, and focus-only silent reload of unmodified tabs.
- [x] 2-tier external CLI (`stdin -> stdout`) format-on-save (`settings.json` > `[formatter]` plugin) with document version guard, `trimTrailingWhitespace`, and `insertFinalNewline`.

### Step 3 — Declarative Plugins & Unified LSP Client
- [x] Load declarative `Theme` JSON plugins from `~/.config/bare/plugins/themes/*.json`.
- [x] Load declarative `LSP` `[lsp]` manifests from `~/.config/bare/plugins/languages/<name>/plugin.toml`.
- [x] Load declarative `Formatter` `[formatter]` manifests from `~/.config/bare/plugins/languages/<name>/plugin.toml`, wired into 2-tier format-on-save precedence (user config override > `Formatter` plugin) with document version guard and `timeout_ms`.
- [x] Provide built-in plugin catalog, remote `.toml`/`.json` URL downloads, and managed binaries under `~/.config/bare/bin/` via `bare plugin list|install|remove` and the in-app **Plugins** dialog.
- [x] Implement navigation-only Rust LSP client (`Mod+B` / `Mod+Click` go to definition with `Mod+Hover` underline, `Mod+Shift+B` implementation, right-click references & call hierarchy, opt-in diagnostics).

### Step 4 — CLI Handoff, Keymap Polish & Bundling
- [x] Support `bare .` and `bare file:line:col` single-instance handoff to the running GUI window.
- [x] Polish minimalist `Mod` keymaps (`Mod+,`, `Mod+1..9`, `Mod+Shift+1..9`, `Mod+P`, `Mod+S`, `Mod+W`, `Mod+Shift+W`, `Mod+F`/`Mod+Alt+F`, `Mod+Shift+F`, `Mod+D`, `Mod+B`/`Mod+Click`, `Mod+Shift+B`) and macOS-native ergonomics inside the thin `#[cfg(target_os = "macos")]` layer.
- [x] Produce a clean self-contained macOS `.app`, `.dmg`, and `.tar.gz` bundle via Tauri bundling (`scripts/bundle-macos.sh`).

## 6. Current Status & Preserved Invariants

- **Status:** Steps 0–4 and `v0.3.0` complete; codebase is clean, modular, and free of AI/telemetry/scripting runtimes.
- **Core invariants:**
  - **Daemon & upgrade safety:** Client handshakes exchange `protocol_version`, `binary_fingerprint`, `executable_path`, and `binary_mtime_ms` in `ServerStatus` so stale `bare-server` daemons restart automatically without restart loops or downgrades (open project metadata persists across restart; active terminal shells terminate during daemon replacement). Debug/dev builds default to `/tmp/bare-<uid>-dev/server.sock`, isolated from release builds at `/tmp/bare-<uid>/server.sock` (override via `BARE_SOCKET`, which keeps project state in `<socket_path>.projects.json`).
  - **Project-scoped terminal switching:** Managed by `TerminalSessionController` and a generation-guarded Tauri `subscribe_terminal` forwarder so stale snapshots never bleed across projects, each project remembers its active tab, and first open creates one deduplicated default shell while respecting explicit close of the last terminal.
  - **Hierarchical Git worktree switching:** `src-tauri/src/git.rs` runs `git -C <path> worktree list --porcelain` with augmented `PATH` and canonicalized paths (silently ignoring non-git directories, missing `git`, bare entries, and prunable/missing worktrees). Multi-worktree repos group hierarchically under one collapsible sidebar node while keeping each worktree as a standard `ProjectInfo` so the cached file tree, Quick Open, Project Search, LSP, Formatter, Editor tabs, and persistent terminals switch cleanly with zero shadow state or duplicate flat entries.
  - **LSP & formatter reliability:** Subprocesses inherit an augmented `PATH` (including login-shell `PATH` under minimal GUI launches). `LspManager` deduplicates concurrent spawns, breaks reader/writer cycles, captures stderr/server errors, and auto-recovers crashed or persistently hung servers.
  - **Declarative-only plugins & format-on-save:** Plugins live under `~/.config/bare/plugins/` with managed binaries in `~/.config/bare/bin/`. Format-on-save enforces strict 2-tier precedence (`settings.json` > `[formatter]` plugin) with a document version guard and whitespace hygiene.
- **Verification commands:** `cargo test --workspace`, `cargo clippy --workspace --all-targets -- -D warnings`, `pnpm test`, `pnpm exec tsc --noEmit && pnpm build`, and `pnpm run bundle:macos`.
