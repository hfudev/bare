# bare — Product Requirements & Architecture

## 1. Product Vision & Strict Non-Goals

`bare` is a minimalist, fast, macOS-first code editor built to stay small, legible, and hackable from top to bottom. Its core promise is instant per-project context switching in a single window backed by persistent terminal sessions that survive closing and reopening the GUI.

Strict non-goals: zero AI features, zero telemetry or analytics, and zero executable or scripting plugin host.

## 2. Architecture Overview

The repository is a single Cargo workspace paired with a Vite, React, and TypeScript frontend:

- `crates/bare-protocol`: typed NDJSON IPC messages (`Request`, `Response`, `ServerStatus`, `ProjectInfo`, `TerminalInfo`, and run-length-encoded `TerminalSnapshot` types), framing helpers with a 4 MiB hard cap, cross-platform local socket endpoint resolution, and blocking client helpers.
- `crates/bare-server`: background daemon that owns the IPC socket and (in Step 1) `portable-pty` processes parsed through `vt100` (chosen over heavier VT crates for pure-Rust simplicity, zero GUI dependencies, and readability) with ~2000-line scrollback and a lightweight OSC 7 `cwd` tracker. Closing or reopening the GUI reconnects to `bare-server` and restores running per-project terminals instantaneously, while switching projects inside one window never kills active shells.
- `crates/bare-cli`: `bare` CLI binary exposing `ping`, `status`, `projects`, `open <path>`, `server start`, and `server stop` (with auto-start when `bare-server` is reachable alongside the binary or on `PATH`).
- `src-tauri/`: thin Tauri v2 shell exposing desktop commands backed by `bare-protocol`, native folder selection (`tauri-plugin-dialog`), and a single active `subscribe_terminal` event forwarder (`bare://terminal-snapshot`).
- `src/`: minimal React + TypeScript UI shell with CSS-variable light/dark theming, single-window project switcher (`ProjectSidebar.tsx`), and a hand-rolled Canvas 2D terminal renderer (`TerminalCanvas.tsx`, zero external terminal UI libraries).

Step 0 keeps `bare-server` deliberately simple with synchronous `std::io` over `interprocess` local sockets so the wire protocol and daemon lifecycle are easy to read. Step 1 will introduce `tokio` inside `bare-server` when concurrent PTY I/O and multi-client streaming are required.

Cross-platform core abstractions are built in from Day 1:

- `interprocess` for local IPC (Unix domain sockets on Unix, named pipes on Windows), respecting macOS's 104-byte `sockaddr_un.sun_path` limit by defaulting to `/tmp/bare-<uid>/server.sock` unless `BARE_SOCKET` overrides it.
- `portable-pty` for pseudo-terminals (Step 1).
- `directories` for OS-standard config and data locations (Steps 1-3).
- `Mod` keymap abstraction mapping to `Cmd` on macOS and `Ctrl` elsewhere (Steps 2-4).
- A thin `#[cfg(target_os = "macos")]` layer for macOS window and bundling polish (Step 4).

## 3. Declarative-Only Plugin Spec

Plugins live under `~/.config/bare/plugins/` and are strictly limited to three declarative, zero-script capabilities (`Theme`, `LSP`, and `Formatter`) with no code execution:

- **Theme plugin** (`~/.config/bare/plugins/themes/*.json`): pure JSON palette and token color definitions, optionally compatible with VS Code `colors` and `tokenColors` keys.
- **LSP plugin** (`~/.config/bare/plugins/languages/<name>/plugin.toml`): declarative `[lsp]` block declaring language IDs/extensions, `command`, `args`, `initialization_options`, `root_markers`, and env/venv lookup, plus an optional syntax grammar (TextMate `.tmLanguage.json`).
- **Formatter plugin** (`~/.config/bare/plugins/formatters/<name>/plugin.toml`, or combined inside a language plugin's `plugin.toml`): ultra-simple declarative `[formatter]` block with `languages` / `extensions`, `command`, `args` (supporting a `{file}` placeholder), optional `fix_args`, and optional `timeout_ms` (default `5000`). Uses a fixed `stdin -> stdout` contract only — no temp-file modes, no custom scripts, and no lifecycle hooks.

```toml
[formatter]
languages = ["python"]
extensions = ["py"]
command = "ruff"
args = ["format", "--stdin-filename", "{file}", "-"]
fix_args = ["check", "--fix", "--stdin-filename", "{file}", "-"] # optional
timeout_ms = 5000 # optional (default 5000)
```

## 4. Format-on-Save Design

Format-on-save resolves formatters in a strict precedence order:

1. **User config override**: explicit per-language external CLI formatter (`stdin -> stdout`) configured in user settings.
2. **Installed `Formatter` plugin**: matching declarative `[formatter]` block loaded from `~/.config/bare/plugins/` (`stdin -> stdout`, enforcing `timeout_ms`).
3. **LSP `textDocument/formatting` fallback**: used only when neither user config nor an installed `Formatter` plugin matches the file.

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
- [x] Add Canvas terminal renderer attached to `bare-server` streams.
- [x] Acceptance: switch between 2-3 live projects without killing shells; quit and reopen GUI and restore running terminal screens intact.

### Step 2 — Editor Core & Project Navigation
- [ ] `.gitignore`-aware file tree sidebar (`ignore`).
- [ ] `Mod+P` quick open and project-wide text search (`ignore`).
- [ ] CodeMirror 6 editor with tabs, multi-cursor, basic highlighting, save, and external disk change sync.
- [ ] User-configured external CLI (`stdin -> stdout`) format-on-save with document version guard, `trimTrailingWhitespace`, and `insertFinalNewline` (plugin and LSP layers added in Step 3).

### Step 3 — Declarative Plugins & Unified LSP Client
- [ ] Load declarative `Theme` JSON plugins from `~/.config/bare/plugins/themes/`.
- [ ] Load declarative `LSP` `[lsp]` manifests (plus optional syntax grammar) from `~/.config/bare/plugins/languages/`.
- [ ] Load declarative `Formatter` `[formatter]` manifests from `~/.config/bare/plugins/formatters/` and combined language `plugin.toml` files, wired into format-on-save precedence (user config override > `Formatter` plugin > LSP fallback) with document version guard and `timeout_ms`.
- [ ] Implement unified Rust LSP client supporting completion, hover, go-to-definition, diagnostics, and `textDocument/formatting` fallback.

### Step 4 — CLI Handoff, Keymap Polish & Bundling
- [ ] Support `bare .` and `bare file:line:col` single-instance handoff to the running GUI window.
- [ ] Polish `Mod` keymap defaults and macOS-native ergonomics inside the thin `#[cfg(target_os = "macos")]` layer.
- [ ] Produce a clean macOS `.app` bundle via Tauri bundling.

## 6. Current Status / Agent Handoff

- **Current step:** Step 1 complete — ready for Step 2.
- **Last commit:** `feat(desktop): add multi-project switcher and hand-rolled Canvas terminal`.
- **Completed:** Completed all three linear Step 1 commits on `main`: (1) `c869a19` — `feat(protocol): add project and terminal session IPC messages` (`ProjectInfo`, `TerminalInfo`, typed `TerminalColor`, RLE `TerminalSpan`/`TerminalLine`/`TerminalSnapshot`, `SubscribeTerminal`, 4 MiB cap, blocking helpers, and round-trip tests); (2) `3bc775c` — `feat(server,cli): implement async bare-server with persistent portable-pty terminals` (`tokio` + `interprocess::local_socket::tokio` + `portable-pty` + `vt100` with ~2000-line scrollback, OSC 7 `cwd` tracking, `directories`-backed project registry, ~16ms coalesced streaming, `bare projects`/`bare open`, and multi-project/reconnect integration tests); (3) `feat(desktop): add multi-project switcher and hand-rolled Canvas terminal` (Tauri v2 commands with `tauri-plugin-dialog` picker and single cancellable `subscribe_terminal` event task, `src/lib/bareApi.ts` with browser-preview fallback, `ProjectSidebar.tsx` with `Mod+1..9` and `Mod+Shift+O`, hand-rolled HiDPI `TerminalCanvas.tsx` with ANSI 16/256/RGB, bold/italic/underline/inverse, IME `compositionend`, paste, scrollback, and `ResizeObserver`, `TerminalPanel.tsx` tabs, and 3-pane `App.tsx`).
- **Verified checks (Step 1, Commit 3):**
  - `cargo test --workspace` — passed (6 `bare-protocol` unit tests, 2 `bare-server` `vt` unit tests, 2 `ipc_lifecycle` integration tests, 2 `terminals` PTY integration tests; 0 failed).
  - `cargo clippy --workspace --all-targets -- -D warnings` — passed cleanly.
  - `pnpm exec tsc --noEmit && pnpm build` — passed cleanly (`dist/index.html` 0.44 kB, CSS 11.97 kB, JS 239.36 kB, built in 76ms).
  - `cargo build --workspace` — passed cleanly (built `target/debug/bare`, `target/debug/bare-server`, `target/debug/bare-desktop`).
  - Isolated CLI smoke test (`BARE_SOCKET=/tmp/bare-step1-smoke-50509.sock`) — `bare open /Users/fuhanxi/code/bare`, `bare projects`, `bare status --json` (`project_count: 1`, `terminal_count: 1`, PID 50514), and `bare server stop` succeeded; socket file and sidecar removed and zero `bare-server` processes remained.
- **Known notes:** `src-tauri/icons/icon.png` is a valid 64x64 8-bit RGBA placeholder icon; `src-tauri/gen/schemas/` is generated at build time and gitignored. Isolated `BARE_SOCKET` daemons store project metadata in `<socket_path>.projects.json` so tests and smoke checks do not touch the user's real registry. Installed toolchain: `rustc 1.100.1`, `cargo 1.100.1`, `node v26.15.1`, `pnpm 12.31.0`.
- **Exact next step:** Begin Step 2 — build `.gitignore`-aware file tree sidebar (`ignore`), `Mod+P` quick open and project-wide text search (`ignore`), CodeMirror 6 editor with tabs/multi-cursor/save/external disk change sync replacing the center Editor placeholder in `src/App.tsx`, and user-configured external CLI (`stdin -> stdout`) format-on-save with document version guard, `trimTrailingWhitespace`, and `insertFinalNewline`.
