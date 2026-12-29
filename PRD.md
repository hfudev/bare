# bare — Product Requirements & Architecture

## 1. Product Vision & Strict Non-Goals

`bare` is a minimalist, fast, macOS-first code editor built to stay small, legible, and hackable from top to bottom. Its core promise is instant per-project context switching in a single window backed by persistent terminal sessions that survive closing and reopening the GUI.

Strict non-goals: zero AI features, zero telemetry or analytics, and zero executable or scripting plugin host.

## 2. Architecture Overview

The repository is a single Cargo workspace paired with a Vite, React, and TypeScript frontend:

- `crates/bare-protocol`: typed NDJSON IPC messages (`Request`, `Response`, `ServerStatus`), framing helpers with a hard size cap, cross-platform local socket endpoint resolution, and blocking client helpers.
- `crates/bare-server`: background daemon that owns the IPC socket and (starting in Step 1) `portable-pty` processes plus VT screen grids and scrollback buffers. Closing or reopening the GUI reconnects to `bare-server` and restores running per-project terminals instantaneously, while switching projects inside one window never kills active shells.
- `crates/bare-cli`: `bare` CLI binary exposing `ping`, `status`, `server start`, and `server stop` (with auto-start when `bare-server` is reachable alongside the binary or on `PATH`).
- `src-tauri/`: thin Tauri v2 shell exposing desktop commands backed by `bare-protocol`.
- `src/`: minimal React + TypeScript UI shell with CSS-variable light/dark theming.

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
- [ ] Upgrade `bare-server` to async multiplexing (`tokio`) for concurrent clients and PTY streams.
- [ ] Implement persistent PTY manager (`portable-pty`) with VT screen grid/scrollback and `cwd` tracking.
- [ ] Add project registration and single-window multi-project switcher UI.
- [ ] Add Canvas terminal renderer attached to `bare-server` streams.
- [ ] Acceptance: switch between 2-3 live projects without killing shells; quit and reopen GUI and restore running terminal screens intact.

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

- **Current step:** Step 0 complete — ready for Step 1.
- **Last commit:** Commit 4 — `docs: add declarative formatter plugin spec to PRD`.
- **Completed:** Full Step 0 skeleton plus declarative formatter plugin PRD spec across 4 linear commits on `main`: initial PRD/roadmap (Commit 1), Rust workspace with `bare-protocol`, `bare-server`, and `bare-cli` (Commit 2), Tauri v2 (`src-tauri/`) + Vite/React/TypeScript frontend (`src/`) with light/dark CSS-variable theme, 3-pane layout placeholder, live `bare-server` status bar (`Ping` / `Refresh`), and graceful browser-preview fallback (Commit 3), and PRD update expanding the declarative plugin spec to `Theme`, `LSP`, and `Formatter` (`stdin -> stdout`) with explicit format-on-save precedence (Commit 4).
- **Verified checks (Step 0, Commit 3; Commit 4 is docs-only):**
  - `cargo test --workspace` — passed (5 `bare-protocol` unit tests + 2 `bare-server` IPC lifecycle integration tests; 0 failed).
  - `cargo clippy --workspace --all-targets -- -D warnings` — passed cleanly.
  - `pnpm exec tsc --noEmit && pnpm build` — passed cleanly (`dist/index.html`, CSS, JS built in 213ms).
  - `cargo build --workspace` — passed cleanly (built `target/debug/bare`, `target/debug/bare-server`, `target/debug/bare-desktop`).
  - Isolated CLI smoke test (`BARE_SOCKET=/tmp/bare-smoke-4797.sock`) — `bare server start`, `bare status --json`, `bare status`, `bare ping`, and `bare server stop` succeeded; socket file removed and daemon PID 4818 exited.
- **Known notes:** `src-tauri/icons/icon.png` is a valid 64x64 8-bit RGBA placeholder icon; `src-tauri/gen/schemas/` is generated at build time and gitignored. Installed toolchain: `rustc 1.100.1`, `cargo 1.100.1`, `node v26.15.1`, `pnpm 12.31.0`.
- **Exact next step:** Begin Step 1 — add `tokio` async multiplexing inside `crates/bare-server`, build the persistent PTY manager (`portable-pty`) with VT screen grid/scrollback and `cwd` tracking, extend `bare-protocol` with project and terminal session messages/events, and wire up the single-window multi-project switcher and Canvas terminal renderer in `src/`.
