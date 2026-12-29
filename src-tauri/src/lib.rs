use std::sync::Mutex;
use std::time::Instant;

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(SubscriptionState::default())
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
            subscribe_terminal
        ])
        .run(tauri::generate_context!())
        .expect("failed to run bare desktop shell");
}
