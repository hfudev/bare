use std::time::Instant;

use bare_protocol::{Endpoint, ServerStatus, client};
use serde::Serialize;

/// Latency measurement returned to the frontend by [`ping_server`].
#[derive(Debug, Clone, Serialize)]
pub struct PingResponse {
    pub ok: bool,
    pub latency_ms: f64,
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            ping_server,
            server_status,
            ensure_server
        ])
        .run(tauri::generate_context!())
        .expect("failed to run bare desktop shell");
}
