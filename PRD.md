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

Plugins live under `~/.config/bare/plugins/` and are strictly limited to two declarative categories with zero code execution:

- **Theme plugins** (`~/.config/bare/plugins/themes/`): JSON palette files defining UI and syntax colors, optionally compatible with VS Code `colors` and `tokenColors` keys.
- **Language / LSP plugins** (`~/.config/bare/plugins/languages/<name>/plugin.toml`): TOML manifests declaring language IDs, file extensions, LSP server command/args/`initializationOptions`/env lookup, optional syntax grammar (TextMate `.tmLanguage.json`), and an optional external formatter command.

## 4. Format-on-Save Design

Format-on-save follows a deterministic priority order:

1. External CLI formatter (`stdin -> stdout`) when configured for the file's language, guarded by a document version check so stale formatter output never overwrites newer edits.
2. LSP `textDocument/formatting` fallback when no external CLI formatter is configured.
3. Baseline whitespace hygiene controlled by settings: `trimTrailingWhitespace` and `insertFinalNewline`.

## 5. Step-by-Step Roadmap & Checklist

### Step 0 — Skeleton & Daemon IPC
- [x] Initial `PRD.md`, `.gitignore`, and concise `README.md` (Commit 1).
- [x] Root Cargo workspace with `bare-protocol`, `bare-server`, and `bare-cli` (Commit 2).
- [x] `bare-server` safe stale-socket handling, `Ping`/`Status`/`Shutdown`, and lifecycle integration test.
- [x] `bare` CLI subcommands (`ping`, `status`, `server start`, `server stop`) with sibling daemon auto-start.
- [ ] Tauri v2 + Vite/React/TypeScript desktop shell with 3-pane placeholder layout and live `bare-server` status bar (Commit 3).
- [ ] Full Step 0 verification (`cargo test`, `cargo clippy`, `tsc`, `vite build`, `cargo build`, isolated CLI smoke test).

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
- [ ] External CLI format-on-save with document version guard, `trimTrailingWhitespace`, and `insertFinalNewline`.

### Step 3 — Declarative Plugins & Unified LSP Client
- [ ] Load declarative `Theme` JSON plugins from `~/.config/bare/plugins/themes/`.
- [ ] Load declarative `Language / LSP` `plugin.toml` manifests from `~/.config/bare/plugins/languages/`.
- [ ] Implement unified Rust LSP client supporting completion, hover, go-to-definition, diagnostics, and `textDocument/formatting` fallback.

### Step 4 — CLI Handoff, Keymap Polish & Bundling
- [ ] Support `bare .` and `bare file:line:col` single-instance handoff to the running GUI window.
- [ ] Polish `Mod` keymap defaults and macOS-native ergonomics inside the thin `#[cfg(target_os = "macos")]` layer.
- [ ] Produce a clean macOS `.app` bundle via Tauri bundling.

## 6. Current Status / Agent Handoff

- **Current step:** Step 0 (in progress).
- **Last commit:** Commit 2 — `feat: scaffold Rust workspace with bare-protocol, bare-server, and bare-cli`.
- **Completed:** PRD/README/`.gitignore` (Commit 1), plus root Cargo workspace with `bare-protocol` (typed NDJSON messages, capped framing helpers, Unix 104-byte-safe endpoint resolution, blocking client with daemon auto-start), `bare-server` (safe stale-socket recovery, `Ping`/`Status`/`Shutdown`, clean unlink on shutdown), and `bare-cli` (`bare ping`, `bare status [--json]`, `bare server start|stop`).
- **Verified checks:** `cargo test --workspace` (5 `bare-protocol` unit tests + 2 `bare-server` IPC lifecycle integration tests passed) and `cargo clippy --workspace --all-targets -- -D warnings` (clean).
- **Known notes:** Repo on `main`; installed toolchain is `rustc 1.100.1`, `cargo 1.100.1`, `node v26.15.1`, `pnpm 12.31.0`.
- **Exact next step:** Commit 3 — add `src-tauri` to the workspace and scaffold the Tauri v2 + Vite/React/TypeScript desktop shell with a 3-pane placeholder layout and live `bare-server` IPC status bar, then run full Step 0 verification.
