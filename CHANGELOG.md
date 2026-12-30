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
