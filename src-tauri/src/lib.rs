mod formatter;
mod lsp;
#[cfg(target_os = "macos")]
mod macos;
mod plugins;
mod workspace;

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bare_protocol::frame::{read_frame_async, write_frame_async};
use bare_protocol::{
    Endpoint, ProjectInfo, Request, Response, ServerStatus, TerminalInfo, TerminalSnapshot,
    client::{self, ClientError},
};
use interprocess::local_socket::tokio::Stream as TokioStream;
use interprocess::local_socket::traits::tokio::Stream as _;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_dialog::DialogExt;
use tokio::io::BufReader;
use tokio::sync::oneshot;

const TERMINAL_SNAPSHOT_EVENT: &str = "bare://terminal-snapshot";
const LSP_DIAGNOSTICS_EVENT: &str = "bare://lsp-diagnostics";
const OPEN_TARGET_EVENT: &str = "bare://open-target";

struct PluginState(Mutex<plugins::PluginRegistry>);

/// Latency measurement returned to the frontend by [`ping_server`].
#[derive(Debug, Clone, Serialize)]
pub struct PingResponse {
    pub ok: bool,
    pub latency_ms: f64,
}

/// Holds the single active `SubscribeTerminal` background task so switching tabs or projects
/// cancels the previous socket stream immediately.
#[derive(Default)]
struct SubscriptionState {
    task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

async fn run_blocking<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(Endpoint) -> Result<T, String> + Send + 'static,
{
    let endpoint = Endpoint::resolve().map_err(|err| err.to_string())?;
    tauri::async_runtime::spawn_blocking(move || task(endpoint))
        .await
        .map_err(|err| format!("IPC worker failed: {err}"))?
}

/// Runs a blocking IPC call directly and only auto-starts `bare-server` when connection fails.
///
/// Avoiding a pre-flight `Status` check keeps interactive typing and tab switches snappy.
fn with_server<T, F>(endpoint: &Endpoint, mut op: F) -> Result<T, String>
where
    F: FnMut(&Endpoint) -> Result<T, ClientError>,
{
    match op(endpoint) {
        Ok(value) => Ok(value),
        Err(ClientError::Connect { .. }) => {
            client::ensure_server(endpoint).map_err(|err| err.to_string())?;
            op(endpoint).map_err(|err| err.to_string())
        }
        Err(err) => Err(err.to_string()),
    }
}

/// Ensures `bare-server` is running (auto-starting a sibling binary if needed) and returns status.
#[tauri::command]
async fn ensure_server() -> Result<ServerStatus, String> {
    run_blocking(|endpoint| client::ensure_server(&endpoint).map_err(|err| err.to_string())).await
}

/// Returns live status from `bare-server`, starting it first if not yet running.
#[tauri::command]
async fn server_status() -> Result<ServerStatus, String> {
    run_blocking(|endpoint| client::ensure_server(&endpoint).map_err(|err| err.to_string())).await
}

/// Measures a live `Ping`/`Pong` round trip against `bare-server`.
#[tauri::command]
async fn ping_server() -> Result<PingResponse, String> {
    run_blocking(|endpoint| {
        client::ensure_server(&endpoint).map_err(|err| err.to_string())?;
        let started = Instant::now();
        client::ping(&endpoint).map_err(|err| err.to_string())?;
        Ok(PingResponse {
            ok: true,
            latency_ms: started.elapsed().as_secs_f64() * 1000.0,
        })
    })
    .await
}

#[tauri::command]
async fn list_projects() -> Result<Vec<ProjectInfo>, String> {
    run_blocking(|endpoint| with_server(&endpoint, client::list_projects)).await
}

#[tauri::command]
async fn open_project(root_path: String) -> Result<ProjectInfo, String> {
    run_blocking(move |endpoint| with_server(&endpoint, |ep| client::open_project(ep, &root_path)))
        .await
}

#[tauri::command]
async fn close_project(project_id: String, kill_terminals: bool) -> Result<(), String> {
    run_blocking(move |endpoint| {
        with_server(&endpoint, |ep| {
            client::close_project(ep, &project_id, kill_terminals)
        })
    })
    .await
}

#[tauri::command]
async fn pick_project_folder(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = oneshot::channel();
    app.dialog()
        .file()
        .set_title("Open Project Folder")
        .pick_folder(move |selected| {
            let path = selected.map(|entry| entry.to_string());
            let _ = tx.send(path);
        });
    rx.await.map_err(|err| err.to_string())
}

#[tauri::command]
async fn list_terminals(project_id: String) -> Result<Vec<TerminalInfo>, String> {
    run_blocking(move |endpoint| with_server(&endpoint, |ep| client::list_terminals(ep, &project_id)))
        .await
}

#[tauri::command]
async fn create_terminal(
    project_id: String,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
) -> Result<TerminalInfo, String> {
    run_blocking(move |endpoint| {
        with_server(&endpoint, |ep| {
            client::create_terminal(ep, &project_id, cols, rows, cwd.clone())
        })
    })
    .await
}

#[tauri::command]
async fn kill_terminal(terminal_id: String) -> Result<(), String> {
    run_blocking(move |endpoint| with_server(&endpoint, |ep| client::kill_terminal(ep, &terminal_id)))
        .await
}

#[tauri::command]
async fn set_active_terminal(project_id: String, terminal_id: String) -> Result<(), String> {
    run_blocking(move |endpoint| {
        with_server(&endpoint, |ep| {
            client::set_active_terminal(ep, &project_id, &terminal_id)
        })
    })
    .await
}

#[tauri::command]
async fn send_terminal_input(terminal_id: String, data: String) -> Result<(), String> {
    run_blocking(move |endpoint| {
        with_server(&endpoint, |ep| {
            client::send_terminal_input(ep, &terminal_id, &data)
        })
    })
    .await
}

#[tauri::command]
async fn resize_terminal(terminal_id: String, cols: u16, rows: u16) -> Result<(), String> {
    run_blocking(move |endpoint| {
        with_server(&endpoint, |ep| {
            client::resize_terminal(ep, &terminal_id, cols, rows)
        })
    })
    .await
}

#[tauri::command]
async fn get_terminal_snapshot(
    terminal_id: String,
    scroll_offset: Option<usize>,
    since_seq: Option<u64>,
) -> Result<Option<TerminalSnapshot>, String> {
    let offset = scroll_offset.unwrap_or(0);
    run_blocking(move |endpoint| {
        with_server(&endpoint, |ep| {
            client::get_terminal_snapshot(ep, &terminal_id, offset, since_seq)
        })
    })
    .await
}

/// Replaces the active `bare-server` snapshot stream with a subscription for `terminal_id`.
///
/// Passing `None` cancels the current stream cleanly when no terminal is visible.
#[tauri::command]
async fn subscribe_terminal(
    app: AppHandle,
    state: State<'_, SubscriptionState>,
    terminal_id: Option<String>,
    scroll_offset: Option<usize>,
) -> Result<(), String> {
    if let Some(previous) = state
        .task
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .take()
    {
        previous.abort();
    }

    let Some(terminal_id) = terminal_id else {
        return Ok(());
    };
    let offset = scroll_offset.unwrap_or(0);
    let endpoint = Endpoint::resolve().map_err(|err| err.to_string())?;

    let handle = tauri::async_runtime::spawn(async move {
        let _ = run_snapshot_stream(app, endpoint, terminal_id, offset).await;
    });
    *state
        .task
        .lock()
        .unwrap_or_else(|poison| poison.into_inner()) = Some(handle);
    Ok(())
}

async fn run_snapshot_stream(
    app: AppHandle,
    endpoint: Endpoint,
    terminal_id: String,
    scroll_offset: usize,
) -> Result<(), String> {
    let stream = match connect_tokio(&endpoint).await {
        Ok(stream) => stream,
        Err(_) => {
            let ep = endpoint.clone();
            tauri::async_runtime::spawn_blocking(move || client::ensure_server(&ep))
                .await
                .map_err(|err| err.to_string())?
                .map_err(|err| err.to_string())?;
            connect_tokio(&endpoint).await?
        }
    };

    let mut reader = BufReader::new(&stream);
    let mut writer = &stream;
    write_frame_async(
        &mut writer,
        &Request::SubscribeTerminal {
            terminal_id,
            scroll_offset,
        },
    )
    .await
    .map_err(|err| err.to_string())?;

    while let Some(frame) = read_frame_async::<_, Response>(&mut reader)
        .await
        .map_err(|err| err.to_string())?
    {
        match frame {
            Response::TerminalSnapshot(snapshot) => {
                if app.emit(TERMINAL_SNAPSHOT_EVENT, snapshot).is_err() {
                    break;
                }
            }
            Response::Error { .. } => break,
            _ => {}
        }
    }

    Ok(())
}

async fn connect_tokio(endpoint: &Endpoint) -> Result<TokioStream, String> {
    let name = endpoint.to_name().map_err(|err| err.to_string())?;
    TokioStream::connect(name)
        .await
        .map_err(|err| err.to_string())
}

fn activate_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        macos::activate_main_window(app);
    }
    #[cfg(not(target_os = "macos"))]
    {
        use tauri::Manager;
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

/// Keeps a background subscription to `bare-server` so `bare .` and `bare file:line:col` route
/// directly into this window (reconnecting cleanly if the daemon restarts).
async fn run_gui_handoff_listener(app: AppHandle) {
    loop {
        let Ok(endpoint) = Endpoint::resolve() else {
            tokio::time::sleep(Duration::from_secs(1)).await;
            continue;
        };
        let stream = match connect_tokio(&endpoint).await {
            Ok(stream) => stream,
            Err(_) => {
                let ep = endpoint.clone();
                let _ = tauri::async_runtime::spawn_blocking(move || client::ensure_server(&ep))
                    .await;
                tokio::time::sleep(Duration::from_millis(500)).await;
                continue;
            }
        };

        let mut reader = BufReader::new(&stream);
        let mut writer = &stream;
        if write_frame_async(&mut writer, &Request::SubscribeGuiEvents)
            .await
            .is_err()
        {
            tokio::time::sleep(Duration::from_secs(1)).await;
            continue;
        }

        while let Ok(Some(frame)) = read_frame_async::<_, Response>(&mut reader).await {
            if let Response::OpenTarget(target) = frame {
                activate_window(&app);
                let _ = app.emit(OPEN_TARGET_EVENT, target);
            }
        }

        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

#[tauri::command]
async fn list_directory(
    root_path: String,
    rel_path: String,
) -> Result<Vec<workspace::FileEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || workspace::list_directory(&root_path, &rel_path))
        .await
        .map_err(|err| format!("workspace worker failed: {err}"))?
}

#[tauri::command]
async fn list_project_files(
    root_path: String,
    limit: Option<usize>,
) -> Result<Vec<workspace::ProjectFile>, String> {
    tauri::async_runtime::spawn_blocking(move || workspace::list_project_files(&root_path, limit))
        .await
        .map_err(|err| format!("workspace worker failed: {err}"))?
}

#[tauri::command]
async fn search_project_text(
    root_path: String,
    query: String,
    case_sensitive: Option<bool>,
    max_results: Option<usize>,
) -> Result<workspace::SearchResponse, String> {
    let sensitive = case_sensitive.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        workspace::search_project_text(&root_path, &query, sensitive, max_results)
    })
    .await
    .map_err(|err| format!("workspace worker failed: {err}"))?
}

#[tauri::command]
async fn read_file_text(path: String) -> Result<workspace::FileReadResult, String> {
    tauri::async_runtime::spawn_blocking(move || workspace::read_file_text(&path))
        .await
        .map_err(|err| format!("workspace worker failed: {err}"))?
}

#[tauri::command]
async fn write_file_text(path: String, content: String) -> Result<workspace::FileMeta, String> {
    tauri::async_runtime::spawn_blocking(move || workspace::write_file_text(&path, &content))
        .await
        .map_err(|err| format!("workspace worker failed: {err}"))?
}

#[tauri::command]
async fn stat_file_change(
    path: String,
    known_mtime_ms: Option<u64>,
    known_hash: Option<String>,
) -> Result<workspace::FileChangeStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        workspace::stat_file_change(&path, known_mtime_ms, known_hash.as_deref())
    })
    .await
    .map_err(|err| format!("workspace worker failed: {err}"))?
}

#[tauri::command]
async fn get_editor_settings() -> Result<formatter::EditorSettings, String> {
    tauri::async_runtime::spawn_blocking(formatter::load_settings)
        .await
        .map_err(|err| format!("settings worker failed: {err}"))
}

#[tauri::command]
async fn ensure_settings_file() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(formatter::ensure_settings_file)
        .await
        .map_err(|err| format!("settings worker failed: {err}"))?
}

#[tauri::command]
async fn list_plugins(state: State<'_, PluginState>) -> Result<plugins::PluginRegistry, String> {
    Ok(state
        .0
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clone())
}

#[tauri::command]
async fn reload_plugins(state: State<'_, PluginState>) -> Result<plugins::PluginRegistry, String> {
    let loaded = tauri::async_runtime::spawn_blocking(plugins::load_plugins)
        .await
        .map_err(|err| format!("plugin loader failed: {err}"))?;
    *state.0.lock().unwrap_or_else(|poison| poison.into_inner()) = loaded.clone();
    Ok(loaded)
}

#[tauri::command]
async fn set_editor_theme(theme: Option<String>) -> Result<formatter::EditorSettings, String> {
    tauri::async_runtime::spawn_blocking(move || formatter::save_theme_setting(theme))
        .await
        .map_err(|err| format!("settings worker failed: {err}"))?
}

#[tauri::command]
async fn lsp_did_open(
    plugin_state: State<'_, PluginState>,
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    path: String,
    language: String,
    content: String,
    project_root: Option<String>,
) -> Result<(), String> {
    let plugin = plugin_state
        .0
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .find_lsp(&language, &path)
        .cloned();
    let Some(plugin) = plugin else {
        return Ok(());
    };
    lsp_state
        .did_open(&plugin, &path, &language, &content, project_root.as_deref())
        .await
}

#[tauri::command]
async fn lsp_did_change(
    plugin_state: State<'_, PluginState>,
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    path: String,
    language: String,
    content: String,
    project_root: Option<String>,
) -> Result<(), String> {
    let plugin = plugin_state
        .0
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .find_lsp(&language, &path)
        .cloned();
    let Some(plugin) = plugin else {
        return Ok(());
    };
    lsp_state
        .did_change(&plugin, &path, &language, &content, project_root.as_deref())
        .await
}

#[tauri::command]
async fn lsp_did_save(
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    path: String,
    content: String,
) -> Result<(), String> {
    lsp_state.did_save(&path, &content);
    Ok(())
}

#[tauri::command]
async fn lsp_did_close(
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    path: String,
) -> Result<(), String> {
    lsp_state.did_close(&path);
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn lsp_hover(
    plugin_state: State<'_, PluginState>,
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    path: String,
    language: String,
    content: String,
    line: u32,
    col: u32,
    project_root: Option<String>,
) -> Result<Option<lsp::LspHover>, String> {
    let plugin = plugin_state
        .0
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .find_lsp(&language, &path)
        .cloned();
    let Some(plugin) = plugin else {
        return Ok(None);
    };
    lsp_state
        .hover(
            &plugin,
            &path,
            &language,
            &content,
            line,
            col,
            project_root.as_deref(),
        )
        .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn lsp_completion(
    plugin_state: State<'_, PluginState>,
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    path: String,
    language: String,
    content: String,
    line: u32,
    col: u32,
    project_root: Option<String>,
) -> Result<Vec<lsp::LspCompletionItem>, String> {
    let plugin = plugin_state
        .0
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .find_lsp(&language, &path)
        .cloned();
    let Some(plugin) = plugin else {
        return Ok(Vec::new());
    };
    lsp_state
        .completion(
            &plugin,
            &path,
            &language,
            &content,
            line,
            col,
            project_root.as_deref(),
        )
        .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn lsp_goto_definition(
    plugin_state: State<'_, PluginState>,
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    path: String,
    language: String,
    content: String,
    line: u32,
    col: u32,
    project_root: Option<String>,
) -> Result<Option<lsp::LspLocation>, String> {
    let plugin = plugin_state
        .0
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .find_lsp(&language, &path)
        .cloned();
    let Some(plugin) = plugin else {
        return Ok(None);
    };
    lsp_state
        .goto_definition(
            &plugin,
            &path,
            &language,
            &content,
            line,
            col,
            project_root.as_deref(),
        )
        .await
}

#[tauri::command]
async fn format_document(
    plugin_state: State<'_, PluginState>,
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    path: String,
    language: String,
    content: String,
    project_root: Option<String>,
    version: u64,
) -> Result<formatter::FormatResult, String> {
    let registry = plugin_state
        .0
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clone();
    Ok(formatter::format_document(
        &registry,
        Some(lsp_state.inner().as_ref()),
        &path,
        &language,
        content,
        project_root.as_deref(),
        version,
    )
    .await)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(SubscriptionState::default())
        .manage(PluginState(Mutex::new(plugins::load_plugins())))
        .setup(|app| {
            use tauri::Manager;
            #[cfg(target_os = "macos")]
            {
                let menu = macos::build_menu(app.handle())?;
                app.set_menu(menu)?;
                app.on_menu_event(|handle, event| {
                    macos::handle_menu_event(handle, event.id().as_ref());
                });
            }
            let handle = app.handle().clone();
            let sink: lsp::DiagnosticsSink = Arc::new(move |event| {
                let _ = handle.emit(LSP_DIAGNOSTICS_EVENT, event);
            });
            app.manage(Arc::new(lsp::LspManager::new(Some(sink))));

            let handoff_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                run_gui_handoff_listener(handoff_handle).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ping_server,
            server_status,
            ensure_server,
            list_projects,
            open_project,
            close_project,
            pick_project_folder,
            list_terminals,
            create_terminal,
            kill_terminal,
            set_active_terminal,
            send_terminal_input,
            resize_terminal,
            get_terminal_snapshot,
            subscribe_terminal,
            list_directory,
            list_project_files,
            search_project_text,
            read_file_text,
            write_file_text,
            stat_file_change,
            get_editor_settings,
            ensure_settings_file,
            set_editor_theme,
            list_plugins,
            reload_plugins,
            lsp_did_open,
            lsp_did_change,
            lsp_did_save,
            lsp_did_close,
            lsp_hover,
            lsp_completion,
            lsp_goto_definition,
            format_document
        ])
        .build(tauri::generate_context!())
        .expect("failed to build bare desktop shell");

    app.run(|handle, event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen {
            has_visible_windows,
            ..
        } = event
        {
            macos::handle_reopen(handle, has_visible_windows);
            return;
        }
        if matches!(event, tauri::RunEvent::Exit) {
            use tauri::Manager;
            if let Some(lsp_manager) = handle.try_state::<Arc<lsp::LspManager>>() {
                let manager = Arc::clone(lsp_manager.inner());
                tauri::async_runtime::block_on(async move {
                    manager.shutdown_all().await;
                });
            }
        }
    });
}
