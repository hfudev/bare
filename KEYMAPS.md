# Bare Keymaps & Feature Reference

`Mod` maps to **`Cmd` (`⌘`)** on macOS and **`Ctrl`** on Windows / Linux.
`Alt` maps to **`Option` (`⌥`)** on macOS.

## Global & Window

| Feature | Shortcut / Entry |
| --- | --- |
| Open settings (`settings.json`) | `Mod+,` |
| Quick open file (supports `:line` / `file:line:col`) | `Mod+P` |
| Find in project | `Mod+Shift+F` |
| Toggle left sidebar | Toolbar `Sidebar` button (no shortcut) |
| Toggle bottom terminal panel | `Ctrl+Shift+~` / Toolbar `Terminal` button |
| Zoom font size in / out / reset (`10–22px`) | `Mod+=` / `Mod+-` / `Mod+0` |
| Close window | `Mod+Shift+W` |

## Projects & Layout

| Feature | Shortcut / Entry |
| --- | --- |
| Switch to project / repo group 1–9 | `Mod+1..9` |
| Switch to previous / next open project or worktree (wrap) | `Mod+↑` / `Mod+↓` |
| Expand/collapse multi-worktree repo and jump to worktree | Sidebar repo chevron / worktree row click |
| Resize sidebar width / terminal height | Drag splitter (double-click to reset) |

When a Git repository has more than one selectable worktree, all linked worktrees group under one collapsible sidebar node showing each worktree's name and branch (or detached short SHA). Clicking a worktree switches the file tree, Quick Open, Project Search, LSP, Formatter, and terminals immediately to that worktree without creating duplicate sidebar rows. Single-worktree repos and non-git directories remain flat.

## Editor & Tabs

| Feature | Shortcut / Entry |
| --- | --- |
| Format & save | `Mod+S` |
| Close active tab (prompts if unsaved; middle-click tab to close) | `Mod+W` |
| Reopen last closed tab | `Mod+Shift+T` |
| Switch to previous / next tab (contextual) | `Mod+Alt+←` / `Mod+Alt+→` |
| Find / replace in file | `Mod+F` / `Mod+Alt+F` |
| Next / previous match | `Mod+G` / `Mod+Shift+G` |
| Select next occurrence (multi-cursor) | `Mod+D` |
| Toggle line comment | `Mod+/` |
| Move line up / down | `Alt+↑` / `Alt+↓` |
| Copy line up / down | `Shift+Alt+↑` / `Shift+Alt+↓` |
| Undo / redo / select all | `Mod+Z` / `Mod+Shift+Z` / `Mod+A` |
| Code folding | Gutter arrows / CodeMirror fold keys |
| Toggle word wrap | Editor right-click menu or `wordWrap` in `settings.json` (no shortcut) |
| Cursor & language indicator | Top-right badge (`Ln, Col · <lang>`) |
| Restore open tabs on restart | Automatic (per project) |

## LSP Navigation

| Feature | Shortcut / Entry |
| --- | --- |
| Go to definition (multi-result opens drawer) | `Mod+B`, `Mod+Click`, editor right-click |
| Go to implementation | `Mod+Shift+B`, editor right-click |
| Find all references | Editor right-click menu only |
| Call hierarchy (callers & callees) | Editor right-click menu only |
| Navigate jump history back / forward | `Mod+[` / `Mod+]` |

## Terminal (when focused)

| Feature | Shortcut / Entry |
| --- | --- |
| New terminal tab | `Mod+T` |
| Close active terminal tab (or middle-click tab) | `Mod+W` |
| Switch to terminal 1–9 | `Mod+Shift+1..9` |
| Switch to previous / next terminal tab | `Mod+Alt+←` / `Mod+Alt+→` |
| Clear terminal | `Cmd+K` (macOS) |
| Scrollback | `Shift+PageUp/Down`, `Cmd+Home/End/PageUp/Down` |
| Line / word motion & deletion | `Cmd+←/→/Backspace/Delete`, `Alt+←/→/Backspace/Delete` |
| Open `file:line:col` or `http(s)://` URL | `Mod+Click` |

## File Tree (when focused)

| Feature | Shortcut / Entry |
| --- | --- |
| Move selection up / down | `↑` / `↓` |
| Expand folder / move to child | `→` |
| Collapse folder / move to parent | `←` |
| Open file / toggle folder | `Enter` |
| Switch `Files` ↔ `Search` tab | `Mod+Alt+←` / `Mod+Alt+→` |

## Context Menus

- **Editor**: Go to Definition, Go to Implementation, Find All References, Call Hierarchy, Toggle Word Wrap, Copy, Paste.
- **File Tree**: New File, New Folder, Rename, Delete, Copy Relative Path.
- **Editor Tabs**: Close, Close Others, Close Saved, Copy Relative Path.
