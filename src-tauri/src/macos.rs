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
        None::<&str>,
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

    let select_all = MenuItem::with_id(app, "select-all", "Select All", true, Some("Cmd+A"))?;
    let search_project = MenuItem::with_id(
        app,
        "search-project",
        "Find in Project",
        true,
        Some("Cmd+Shift+F"),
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
            &select_all,
            &PredefinedMenuItem::separator(app)?,
            &search_project,
        ],
    )?;

    let close_window = MenuItem::with_id(
        app,
        "close-window",
        "Close Window",
        true,
        Some("Cmd+Shift+W"),
    )?;
    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
            &close_window,
        ],
    )?;

    Menu::with_items(app, &[&app_menu, &file_menu, &edit_menu, &window_menu])
}

/// Forwards custom macOS menu item selections to the React shell.
pub fn handle_menu_event(app: &AppHandle, id: &str) {
    if id == "close-window" {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.close();
        }
        return;
    }
    let action = match id {
        "settings" | "open-folder" | "quick-open" | "save" | "close-tab" | "select-all"
        | "search-project" => id,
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
