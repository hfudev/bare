mod formatter;
mod lsp;
#[cfg(target_os = "macos")]
mod macos;
mod plugins;
mod workspace;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bare_protocol::frame::{read_frame_async, write_frame_async};
use bare_protocol::{
    Endpoint, ProjectInfo, Request, Response, ServerStatus, TerminalInfo,
    client::{self, ClientError},
};
use interprocess::local_socket::tokio::Stream as TokioStream;
use interprocess::local_socket::traits::tokio::Stream as _;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_dialog::DialogExt;
use tokio::io::BufReader;
use tokio::sync::oneshot;

const TERMINAL_SNAPSHOT_EVENT: &str = "bare://terminal-snapshot";
const OPEN_TARGET_EVENT: &str = "bare://open-target";
const LSP_DIAGNOSTICS_EVENT: &str = "bare://lsp-diagnostics";

struct PluginState(Mutex<plugins::PluginRegistry>);

impl PluginState {
    fn snapshot(&self) -> plugins::PluginRegistry {
        self.0
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone()
    }

    fn replace(&self, next: plugins::PluginRegistry) {
        *self.0.lock().unwrap_or_else(|poison| poison.into_inner()) = next;
    }

    fn find_lsp(&self, language: &str, path: &str) -> Option<plugins::LspPlugin> {
        self.0
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .find_lsp(language, path)
            .cloned()
    }
}

async fn spawn_worker<T, F>(label: &str, task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|err| format!("{label} worker failed: {err}"))?
}

/// Holds the single active `SubscribeTerminal` background task and a monotonic generation so
/// switching tabs or projects atomically cancels the previous stream and drops stale frames.
struct SubscriptionState {
    task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    generation: Arc<AtomicU64>,
}

impl Default for SubscriptionState {
    fn default() -> Self {
        Self {
            task: Mutex::new(None),
            generation: Arc::new(AtomicU64::new(0)),
        }
    }
}

impl SubscriptionState {
    fn replace<F>(&self, spawn: F) -> u64
    where
        F: FnOnce(u64, Arc<AtomicU64>) -> Option<tauri::async_runtime::JoinHandle<()>>,
    {
        let mut guard = self.task.lock().unwrap_or_else(|poison| poison.into_inner());
        let next_gen = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        if let Some(previous) = guard.take() {
            previous.abort();
        }
        *guard = spawn(next_gen, Arc::clone(&self.generation));
        next_gen
    }

    #[cfg(test)]
    fn current_generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }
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

#[tauri::command]
async fn list_projects() -> Result<Vec<ProjectInfo>, String> {
    run_blocking(|endpoint| with_server(&endpoint, client::list_projects)).await
}

#[tauri::command]
async fn open_project(root_path: String) -> Result<ProjectInfo, String> {
    let expanded = bare_protocol::expand_tilde(root_path.trim())
        .display()
        .to_string();
    run_blocking(move |endpoint| with_server(&endpoint, |ep| client::open_project(ep, &expanded)))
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
async fn clear_terminal(terminal_id: String) -> Result<(), String> {
    run_blocking(move |endpoint| with_server(&endpoint, |ep| client::clear_terminal(ep, &terminal_id)))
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
    let Some(terminal_id) = terminal_id else {
        state.replace(|_, _| None);
        return Ok(());
    };
    let offset = scroll_offset.unwrap_or(0);
    let endpoint = Endpoint::resolve().map_err(|err| err.to_string())?;

    state.replace(|expected_gen, generation| {
        Some(tauri::async_runtime::spawn(async move {
            let _ = run_snapshot_stream(
                app,
                endpoint,
                terminal_id,
                offset,
                expected_gen,
                generation,
            )
            .await;
        }))
    });
    Ok(())
}

fn is_current_generation(generation: &AtomicU64, expected_gen: u64) -> bool {
    generation.load(Ordering::Acquire) == expected_gen
}

async fn run_snapshot_stream(
    app: AppHandle,
    endpoint: Endpoint,
    terminal_id: String,
    scroll_offset: usize,
    expected_gen: u64,
    generation: Arc<AtomicU64>,
) -> Result<(), String> {
    if !is_current_generation(&generation, expected_gen) {
        return Ok(());
    }

    let stream = match connect_tokio(&endpoint).await {
        Ok(stream) => stream,
        Err(_) => {
            let ep = endpoint.clone();
            tauri::async_runtime::spawn_blocking(move || client::ensure_server(&ep))
                .await
                .map_err(|err| err.to_string())?
                .map_err(|err| err.to_string())?;
            if !is_current_generation(&generation, expected_gen) {
                return Ok(());
            }
            connect_tokio(&endpoint).await?
        }
    };

    if !is_current_generation(&generation, expected_gen) {
        return Ok(());
    }

    let mut reader = BufReader::new(&stream);
    let mut writer = &stream;
    write_frame_async(
        &mut writer,
        &Request::SubscribeTerminal {
            terminal_id: terminal_id.clone(),
            scroll_offset,
        },
    )
    .await
    .map_err(|err| err.to_string())?;

    while let Some(frame) = read_frame_async::<_, Response>(&mut reader)
        .await
        .map_err(|err| err.to_string())?
    {
        if !is_current_generation(&generation, expected_gen) {
            break;
        }
        match frame {
            Response::TerminalSnapshot(snapshot) => {
                if snapshot.terminal_id != terminal_id {
                    continue;
                }
                if !is_current_generation(&generation, expected_gen) {
                    break;
                }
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
        let ep = endpoint.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || client::ensure_server(&ep)).await;
        let stream = match connect_tokio(&endpoint).await {
            Ok(stream) => stream,
            Err(_) => {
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
    spawn_worker("workspace", move || workspace::list_directory(&root_path, &rel_path)).await
}

#[tauri::command]
async fn list_project_files(
    root_path: String,
    limit: Option<usize>,
) -> Result<Vec<workspace::ProjectFile>, String> {
    spawn_worker("workspace", move || workspace::list_project_files(&root_path, limit)).await
}

#[tauri::command]
async fn search_project_text(
    root_path: String,
    query: String,
    case_sensitive: Option<bool>,
    use_regex: Option<bool>,
    include_glob: Option<String>,
    max_results: Option<usize>,
) -> Result<workspace::SearchResponse, String> {
    let sensitive = case_sensitive.unwrap_or(false);
    let regex_mode = use_regex.unwrap_or(false);
    spawn_worker("workspace", move || {
        workspace::search_project_text(
            &root_path,
            &query,
            sensitive,
            regex_mode,
            include_glob.as_deref(),
            max_results,
        )
    })
    .await
}

#[tauri::command]
async fn read_file_text(path: String) -> Result<workspace::FileReadResult, String> {
    spawn_worker("workspace", move || workspace::read_file_text(&path)).await
}

#[tauri::command]
async fn write_file_text(path: String, content: String) -> Result<(), String> {
    spawn_worker("workspace", move || workspace::write_file_text(&path, &content)).await
}

#[tauri::command]
async fn create_file(
    root_path: String,
    rel_path: String,
) -> Result<workspace::FileEntry, String> {
    spawn_worker("workspace", move || workspace::create_file(&root_path, &rel_path)).await
}

#[tauri::command]
async fn create_directory(
    root_path: String,
    rel_path: String,
) -> Result<workspace::FileEntry, String> {
    spawn_worker("workspace", move || workspace::create_directory(&root_path, &rel_path)).await
}

#[tauri::command]
async fn rename_path(
    root_path: String,
    old_rel_path: String,
    new_rel_path: String,
) -> Result<workspace::FileEntry, String> {
    spawn_worker("workspace", move || {
        workspace::rename_path(&root_path, &old_rel_path, &new_rel_path)
    })
    .await
}

#[tauri::command]
async fn delete_path(root_path: String, rel_path: String) -> Result<(), String> {
    spawn_worker("workspace", move || workspace::delete_path(&root_path, &rel_path)).await
}

#[tauri::command]
async fn resolve_existing_file(
    raw_path: String,
    base_dir: Option<String>,
) -> Result<Option<String>, String> {
    spawn_worker("workspace", move || {
        Ok(workspace::resolve_existing_file(
            &raw_path,
            base_dir.as_deref(),
        ))
    })
    .await
}

#[tauri::command]
async fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim().to_string();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("only http:// and https:// URLs are supported".into());
    }
    spawn_worker("open_url", move || {
        #[cfg(target_os = "macos")]
        let status = std::process::Command::new("open").arg(&trimmed).status();
        #[cfg(target_os = "windows")]
        let status = std::process::Command::new("cmd")
            .args(["/C", "start", "", &trimmed])
            .status();
        #[cfg(all(unix, not(target_os = "macos")))]
        let status = std::process::Command::new("xdg-open")
            .arg(&trimmed)
            .status();

        let status = status.map_err(|err| format!("failed to open URL: {err}"))?;
        if !status.success() {
            return Err(format!("open URL exited with {status}"));
        }
        Ok(())
    })
    .await
}

#[tauri::command]
async fn get_editor_settings() -> Result<formatter::EditorSettings, String> {
    spawn_worker("settings", || Ok(formatter::load_settings())).await
}

#[tauri::command]
async fn ensure_settings_file() -> Result<String, String> {
    spawn_worker("settings", formatter::ensure_settings_file).await
}

#[tauri::command]
async fn list_plugins(state: State<'_, PluginState>) -> Result<plugins::PluginRegistry, String> {
    Ok(state.snapshot())
}

#[tauri::command]
async fn reload_plugins(
    state: State<'_, PluginState>,
    lsp_state: State<'_, Arc<lsp::LspManager>>,
) -> Result<plugins::PluginRegistry, String> {
    let loaded = spawn_worker("plugin", || Ok(plugins::load_plugins())).await?;
    state.replace(loaded.clone());
    lsp_state.shutdown_all().await;
    Ok(loaded)
}

#[tauri::command]
async fn list_plugin_catalog() -> Result<Vec<bare_protocol::plugins::CatalogItemStatus>, String> {
    spawn_worker("plugin", || {
        let _ = bare_protocol::plugins::ensure_default_language_plugins();
        Ok(bare_protocol::plugins::list_catalog())
    })
    .await
}

#[tauri::command]
async fn doctor_check(
    targets: Option<Vec<String>>,
) -> Result<bare_protocol::plugins::DoctorReport, String> {
    let filter = targets.unwrap_or_default();
    spawn_worker("doctor", move || Ok(bare_protocol::plugins::doctor_check(&filter))).await
}

#[tauri::command]
async fn doctor_fix(
    state: State<'_, PluginState>,
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    targets: Option<Vec<String>>,
) -> Result<bare_protocol::plugins::DoctorReport, String> {
    let filter = targets.unwrap_or_default();
    let report =
        spawn_worker("doctor", move || Ok(bare_protocol::plugins::doctor_fix(&filter))).await?;
    let loaded = spawn_worker("plugin", || Ok(plugins::load_plugins())).await?;
    state.replace(loaded);
    lsp_state.shutdown_all().await;
    Ok(report)
}

#[tauri::command]
async fn install_plugin(
    state: State<'_, PluginState>,
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    target: String,
) -> Result<bare_protocol::plugins::InstallResult, String> {
    let result = spawn_worker("plugin", move || {
        bare_protocol::plugins::install_plugin(&target, true)
    })
    .await?;
    let loaded = spawn_worker("plugin", || Ok(plugins::load_plugins())).await?;
    state.replace(loaded);
    lsp_state.shutdown_all().await;
    Ok(result)
}

#[tauri::command]
async fn remove_plugin(
    state: State<'_, PluginState>,
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    id: String,
) -> Result<bool, String> {
    let removed = spawn_worker("plugin", move || bare_protocol::plugins::remove_plugin(&id)).await?;
    let loaded = spawn_worker("plugin", || Ok(plugins::load_plugins())).await?;
    state.replace(loaded);
    lsp_state.shutdown_all().await;
    Ok(removed)
}

#[tauri::command]
async fn set_editor_theme(theme: Option<String>) -> Result<formatter::EditorSettings, String> {
    spawn_worker("settings", move || formatter::save_theme_setting(theme)).await
}

#[tauri::command]
async fn set_word_wrap(word_wrap: bool) -> Result<formatter::EditorSettings, String> {
    spawn_worker("settings", move || formatter::save_word_wrap_setting(word_wrap)).await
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
    let Some(plugin) = plugin_state.find_lsp(&language, &path) else {
        return Ok(());
    };
    let doc = lsp::DocContext {
        path: &path,
        language: &language,
        content: &content,
        project_root: project_root.as_deref(),
    };
    lsp_state.did_open(&plugin, &doc).await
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
    let Some(plugin) = plugin_state.find_lsp(&language, &path) else {
        return Ok(());
    };
    let doc = lsp::DocContext {
        path: &path,
        language: &language,
        content: &content,
        project_root: project_root.as_deref(),
    };
    lsp_state.did_change(&plugin, &doc).await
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
async fn lsp_goto_definition(
    plugin_state: State<'_, PluginState>,
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    path: String,
    language: String,
    content: String,
    line: u32,
    col: u32,
    project_root: Option<String>,
) -> Result<Vec<lsp::LspLocation>, String> {
    let Some(plugin) = plugin_state.find_lsp(&language, &path) else {
        return Ok(Vec::new());
    };
    let doc = lsp::DocContext {
        path: &path,
        language: &language,
        content: &content,
        project_root: project_root.as_deref(),
    };
    lsp_state.goto_definition(&plugin, &doc, line, col).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn lsp_goto_implementation(
    plugin_state: State<'_, PluginState>,
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    path: String,
    language: String,
    content: String,
    line: u32,
    col: u32,
    project_root: Option<String>,
) -> Result<Vec<lsp::LspLocation>, String> {
    let Some(plugin) = plugin_state.find_lsp(&language, &path) else {
        return Ok(Vec::new());
    };
    let doc = lsp::DocContext {
        path: &path,
        language: &language,
        content: &content,
        project_root: project_root.as_deref(),
    };
    lsp_state.goto_implementation(&plugin, &doc, line, col).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn lsp_find_references(
    plugin_state: State<'_, PluginState>,
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    path: String,
    language: String,
    content: String,
    line: u32,
    col: u32,
    project_root: Option<String>,
) -> Result<Vec<lsp::LspLocation>, String> {
    let Some(plugin) = plugin_state.find_lsp(&language, &path) else {
        return Ok(Vec::new());
    };
    let doc = lsp::DocContext {
        path: &path,
        language: &language,
        content: &content,
        project_root: project_root.as_deref(),
    };
    lsp_state.find_references(&plugin, &doc, line, col).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn lsp_call_hierarchy(
    plugin_state: State<'_, PluginState>,
    lsp_state: State<'_, Arc<lsp::LspManager>>,
    path: String,
    language: String,
    content: String,
    line: u32,
    col: u32,
    project_root: Option<String>,
) -> Result<Option<lsp::LspCallHierarchy>, String> {
    let Some(plugin) = plugin_state.find_lsp(&language, &path) else {
        return Ok(None);
    };
    let doc = lsp::DocContext {
        path: &path,
        language: &language,
        content: &content,
        project_root: project_root.as_deref(),
    };
    lsp_state.call_hierarchy(&plugin, &doc, line, col).await
}

#[tauri::command]
async fn format_document(
    plugin_state: State<'_, PluginState>,
    path: String,
    language: String,
    content: String,
    project_root: Option<String>,
    version: u64,
) -> Result<formatter::FormatResult, String> {
    let registry = plugin_state.snapshot();
    Ok(formatter::format_document(
        &registry,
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
            let diag_handle = app.handle().clone();
            let diag_sink: lsp::DiagnosticsSink = Arc::new(move |payload| {
                let _ = diag_handle.emit(LSP_DIAGNOSTICS_EVENT, payload);
            });
            app.manage(Arc::new(lsp::LspManager::with_diagnostics_sink(Some(
                diag_sink,
            ))));

            let handoff_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                run_gui_handoff_listener(handoff_handle).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ensure_server,
            list_projects,
            open_project,
            close_project,
            pick_project_folder,
            list_terminals,
            create_terminal,
            kill_terminal,
            clear_terminal,
            set_active_terminal,
            send_terminal_input,
            resize_terminal,
            subscribe_terminal,
            list_directory,
            list_project_files,
            search_project_text,
            read_file_text,
            write_file_text,
            create_file,
            create_directory,
            rename_path,
            delete_path,
            resolve_existing_file,
            open_external_url,
            get_editor_settings,
            ensure_settings_file,
            set_editor_theme,
            set_word_wrap,
            list_plugins,
            reload_plugins,
            list_plugin_catalog,
            doctor_check,
            doctor_fix,
            install_plugin,
            remove_plugin,
            lsp_did_open,
            lsp_did_change,
            lsp_did_save,
            lsp_did_close,
            lsp_goto_definition,
            lsp_goto_implementation,
            lsp_find_references,
            lsp_call_hierarchy,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn subscription_replace_advances_generation_and_aborts_previous_task() {
        let state = SubscriptionState::default();
        assert_eq!(state.current_generation(), 0);

        let (cancelled_tx, cancelled_rx) = oneshot::channel::<()>();
        struct DropSignal(Option<oneshot::Sender<()>>);
        impl Drop for DropSignal {
            fn drop(&mut self) {
                if let Some(tx) = self.0.take() {
                    let _ = tx.send(());
                }
            }
        }

        let mut captured_gen_1 = 0;
        let gen_1 = state.replace(|expected_gen, generation| {
            captured_gen_1 = expected_gen;
            assert!(is_current_generation(&generation, expected_gen));
            let signal = DropSignal(Some(cancelled_tx));
            Some(tauri::async_runtime::spawn(async move {
                let _signal = signal;
                std::future::pending::<()>().await;
            }))
        });
        assert_eq!(gen_1, 1);
        assert_eq!(captured_gen_1, 1);

        let mut gen_1_arc = None;
        let gen_2 = state.replace(|expected_gen, generation| {
            assert_eq!(expected_gen, 2);
            assert!(is_current_generation(&generation, 2));
            assert!(!is_current_generation(&generation, gen_1));
            gen_1_arc = Some(generation);
            Some(tauri::async_runtime::spawn(async move {
                std::future::pending::<()>().await;
            }))
        });
        assert_eq!(gen_2, 2);
        assert_eq!(state.current_generation(), 2);
        tokio::time::timeout(Duration::from_secs(1), cancelled_rx)
            .await
            .expect("previous task should abort promptly")
            .expect("drop signal sender should fire");
        assert!(!is_current_generation(
            gen_1_arc.as_ref().expect("captured arc"),
            gen_1
        ));

        let gen_3 = state.replace(|_, _| None);
        assert_eq!(gen_3, 3);
        assert_eq!(state.current_generation(), 3);
        assert!(!is_current_generation(
            gen_1_arc.as_ref().expect("captured arc"),
            gen_2
        ));
    }

    #[tokio::test]
    async fn subscription_replace_none_aborts_active_task_and_invalidates_generation() {
        let state = SubscriptionState::default();
        let (done_tx, done_rx) = oneshot::channel::<()>();
        struct DropNotify(Option<oneshot::Sender<()>>);
        impl Drop for DropNotify {
            fn drop(&mut self) {
                if let Some(tx) = self.0.take() {
                    let _ = tx.send(());
                }
            }
        }

        let mut shared_gen = None;
        let notify = DropNotify(Some(done_tx));
        let active_gen = state.replace(|_expected_gen, generation| {
            shared_gen = Some(Arc::clone(&generation));
            Some(tauri::async_runtime::spawn(async move {
                let _notify = notify;
                std::future::pending::<()>().await;
            }))
        });

        let cleared_gen = state.replace(|_, _| None);
        assert!(cleared_gen > active_gen);
        assert!(!is_current_generation(
            shared_gen.as_ref().expect("shared generation"),
            active_gen
        ));
        tokio::time::timeout(Duration::from_secs(1), done_rx)
            .await
            .expect("clearing subscription should abort active task")
            .expect("drop notify sender should fire");
    }
}
