//! Thin macOS-specific integration layer (native menu bar, Dock reopen, window focus).

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager};

pub const MENU_ACTION_EVENT: &str = "bare://menu-action";

/// Builds the minimalist macOS menu bar while preserving native Edit/clipboard responders.
pub fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let settings = MenuItem::with_id(app, "settings", "Settings…", true, Some("Cmd+,"))?;
    let app_menu = Submenu::with_items(
        app,
        "Bare",
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &PredefinedMenuItem::separator(app)?,
            &settings,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;

    let open_folder = MenuItem::with_id(
        app,
        "open-folder",
        "Open Project Folder…",
        true,
        Some("Cmd+Shift+O"),
    )?;
    let quick_open = MenuItem::with_id(app, "quick-open", "Quick Open…", true, Some("Cmd+P"))?;
    let save = MenuItem::with_id(app, "save", "Save", true, Some("Cmd+S"))?;
    let close_tab = MenuItem::with_id(app, "close-tab", "Close Tab", true, Some("Cmd+W"))?;
    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &open_folder,
            &quick_open,
            &PredefinedMenuItem::separator(app)?,
            &save,
            &close_tab,
        ],
    )?;

    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;

    let search_project = MenuItem::with_id(
        app,
        "search-project",
        "Find in Project",
        true,
        Some("Cmd+Shift+F"),
    )?;
    let new_terminal = MenuItem::with_id(
        app,
        "new-terminal",
        "New Terminal",
        true,
        Some("Cmd+Shift+T"),
    )?;
    let focus_terminal = MenuItem::with_id(
        app,
        "focus-terminal",
        "Focus Terminal",
        true,
        Some("Cmd+`"),
    )?;
    let focus_editor =
        MenuItem::with_id(app, "focus-editor", "Focus Editor", true, Some("Cmd+E"))?;
    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &search_project,
            &PredefinedMenuItem::separator(app)?,
            &new_terminal,
            &focus_terminal,
            &focus_editor,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;

    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;

    Menu::with_items(
        app,
        &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu],
    )
}

/// Forwards custom macOS menu item selections to the React shell.
pub fn handle_menu_event(app: &AppHandle, id: &str) {
    let action = match id {
        "settings" | "open-folder" | "quick-open" | "save" | "close-tab" | "search-project"
        | "new-terminal" | "focus-terminal" | "focus-editor" => id,
        _ => return,
    };
    let _ = app.emit(MENU_ACTION_EVENT, action);
}

/// Unminimizes, shows, and brings the main window to the foreground.
pub fn activate_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Restores the main window when the user clicks the Dock icon.
pub fn handle_reopen(app: &AppHandle, _has_visible_windows: bool) {
    activate_main_window(app);
}
