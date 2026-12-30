## v0.4.0 (2026-12-30)

### Feat

- **sidebar,git**: add non-blocking Git worktree discovery, hierarchical Git worktree menu, and cached fast file-tree jump
- **ux**: polish theme sync, focus restoration, exited terminal UX, and tab/navigation ergonomics

### Refactor

- **core**: simplify daemon, plugin, LSP, terminal controller, and React shell, and remove dead code, redundant tests, and doc drift

## v0.3.0 (2026-12-30)

### Feat

- **daemon**: auto-restart stale bare-server on update, isolate dev socket, and add `bare server restart`

### Fix

- **terminal**: switch active shell across projects and auto-open default shell on first open
- **lsp**: augment child PATH, prevent duplicate server leaks, and auto-recover crashed servers

## v0.2.0 (2026-12-30)

### Feat

- **plugins,cli**: install default language plugins and add doctor binary installer
- **search**: add regex and file-filter support to project search
- **lsp**: add opt-in LSP diagnostics underlines via lspDiagnostics setting
- **editor,terminal**: add quick-open :line jump, terminal Mod+W close, and Mod+Click links
- **tabs,ui**: add sidebar toggle, tab cycling, reopen tab, tab menu, unsaved guard, and restore
- **editor**: add word wrap toggle, code folding, font zoom, and cursor status
- **workspace**: add file tree create, rename, delete, copy path, and keyboard navigation
- **workspace**: show gitignored files dimmed in tree and surface .env in quick open
- **lsp,editor**: add implementation/references, jump history, and editor context menu
- **plugins**: add YAML, TOML, Shell, and JSON LSPs to built-in catalog
- **editor**: improve YAML/theme highlighting and add legacy language modes
- **ui,terminal**: add resizable panes, terminal toggle, Mod+T, and Mod+Up/Down project switching

## v0.1.1 (2026-12-30)

## v0.1.0 (2026-12-30)

### Feat

- **brew,cli,ci**: add in-repo Homebrew Cask, symlink resolution, and release automation
- **editor**: underline jumpable symbols on Mod+Hover
- **plugins,cli,desktop**: add plugin catalog, downloads, and managed LSP binaries
- **editor**: add Go, C/C++, TOML, Shell, and Dockerfile highlighting
- **protocol,server,desktop**: support ~ home expansion in project paths
- **protocol,server**: expose terminal VT modes and atomic ClearTerminal
- **macos,desktop**: polish Mod keymaps, native macOS layer, and .app bundling
- **cli,server**: add bare . and file:line:col single-instance handoff
- **desktop**: wire declarative themes, grammars, and LSP UI into CodeMirror 6
- **plugins,lsp**: add declarative plugin loader, unified Rust LSP client, and 3-tier formatter
- **editor**: add CodeMirror 6 editor, file tree, quick open, and search UI
- **desktop**: add gitignore-aware workspace, search, and CLI formatter backend
- **desktop**: add multi-project switcher and hand-rolled Canvas terminal
- **server,cli**: implement async bare-server with persistent portable-pty terminals
- **protocol**: add project and terminal session IPC messages
- scaffold Tauri v2 + Vite React TypeScript desktop shell
- scaffold Rust workspace with bare-protocol, bare-server, and bare-cli

### Fix

- **server**: sanitize PTY locale/TERM_PROGRAM env and answer XTVERSION
- **terminal**: keep Canvas input focused and answer VT device queries

### Refactor

- **editor,plugins,styles**: simplify disk sync, formatters, toolbar, and CSS
- **desktop,lsp**: slim LSP to definition/call-hierarchy and drop unused chrome
- **desktop,terminal**: switch to DOM terminal viewport and simplify keymaps
- update dependencies to latest and remove dead/duplicate code
