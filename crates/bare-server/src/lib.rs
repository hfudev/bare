//! Async background daemon for `bare`, multiplexing IPC clients and persistent PTY sessions.

pub mod state;
pub mod terminal;
pub mod vt;

use std::env;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bare_protocol::frame::{read_frame_async, write_frame_async};
use bare_protocol::{
    Endpoint, EndpointError, PROTOCOL_VERSION, Request, Response, ServerStatus,
};
use interprocess::local_socket::tokio::{Listener as TokioListener, Stream as TokioStream};
use interprocess::local_socket::traits::tokio::Listener as _;
use interprocess::local_socket::{ListenerOptions, Stream as SyncStream, prelude::*};
use thiserror::Error;
use tokio::io::{AsyncReadExt, BufReader};
use tokio::sync::{mpsc, oneshot, watch};

use crate::state::ServerState;

/// Coalesces rapid PTY output bursts into ~60fps snapshot frames for streaming clients.
const STREAM_THROTTLE: Duration = Duration::from_millis(16);

#[derive(Debug, Error)]
pub enum ServerError {
    #[error(transparent)]
    Endpoint(#[from] EndpointError),
    #[error("bare-server is already running at {0}")]
    AlreadyRunning(String),
    #[error("refusing to overwrite non-socket file at {0}")]
    NonSocketExists(PathBuf),
    #[error("server I/O error: {0}")]
    Io(#[from] io::Error),
}

struct ShutdownRequest {
    listener_dropped: oneshot::Sender<()>,
    ack_flushed: oneshot::Receiver<()>,
}

#[derive(Debug, Clone)]
struct ServerIdentity {
    binary_fingerprint: Option<String>,
    executable_path: Option<String>,
    binary_mtime_ms: Option<u64>,
}

impl ServerIdentity {
    fn capture() -> Self {
        let executable = env::current_exe()
            .ok()
            .map(|p| fs::canonicalize(&p).unwrap_or(p));
        let binary_fingerprint = executable
            .as_deref()
            .and_then(|p| bare_protocol::client::binary_fingerprint(p).ok());
        let binary_mtime_ms = executable
            .as_deref()
            .and_then(bare_protocol::client::file_mtime_ms);
        let executable_path = executable.map(|p| p.display().to_string());
        Self {
            binary_fingerprint,
            executable_path,
            binary_mtime_ms,
        }
    }
}

/// Binds the async local socket listener after safely removing any stale Unix socket file.
pub fn bind_listener(endpoint: &Endpoint) -> Result<TokioListener, ServerError> {
    #[cfg(unix)]
    if let Some(path) = endpoint.filesystem_path() {
        prepare_unix_socket_path(endpoint, path)?;
    }

    let name = endpoint.to_name()?;
    ListenerOptions::new()
        .name(name)
        .reclaim_name(true)
        .create_tokio()
        .map_err(|err| {
            if err.kind() == io::ErrorKind::AddrInUse {
                ServerError::AlreadyRunning(endpoint.display_path())
            } else {
                ServerError::Io(err)
            }
        })
}

#[cfg(unix)]
fn prepare_unix_socket_path(endpoint: &Endpoint, path: &std::path::Path) -> Result<(), ServerError> {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};

    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
        && !parent.exists()
    {
        fs::create_dir_all(parent)?;
        // Restrict only directories we create ourselves; never alter permissions on `/tmp`.
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))?;
    }

    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if !meta.file_type().is_socket() {
                return Err(ServerError::NonSocketExists(path.to_path_buf()));
            }
            // Only remove an existing socket if probing confirms no live server is listening.
            let name = endpoint.to_name()?;
            if SyncStream::connect(name).is_ok() {
                return Err(ServerError::AlreadyRunning(endpoint.display_path()));
            }
            fs::remove_file(path)?;
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(ServerError::Io(err)),
    }

    Ok(())
}

/// Runs the async IPC accept loop until a client sends [`Request::Shutdown`].
pub async fn run_server(endpoint: Endpoint) -> Result<(), ServerError> {
    let started_at = Instant::now();
    let identity = Arc::new(ServerIdentity::capture());
    let mut listener = Some(bind_listener(&endpoint)?);
    let state = Arc::new(ServerState::load(&endpoint));
    let (shutdown_tx, mut shutdown_rx) = mpsc::channel::<ShutdownRequest>(1);
    let (stop_watch_tx, stop_watch_rx) = watch::channel(false);

    let pending_shutdown = loop {
        tokio::select! {
            accepted = listener.as_ref().expect("listener stays live until shutdown").accept() => {
                let stream = match accepted {
                    Ok(stream) => stream,
                    Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                    Err(err) => return Err(ServerError::Io(err)),
                };

                let endpoint = endpoint.clone();
                let identity = Arc::clone(&identity);
                let state = Arc::clone(&state);
                let shutdown_tx = shutdown_tx.clone();
                let stop_rx = stop_watch_rx.clone();

                tokio::spawn(async move {
                    handle_connection(
                        stream,
                        endpoint,
                        started_at,
                        identity,
                        state,
                        shutdown_tx,
                        stop_rx,
                    )
                    .await;
                });
            }
            req = shutdown_rx.recv() => {
                break req;
            }
        }
    };

    // Drop the listener and unlink the socket before replying so clients observe clean teardown
    // as soon as they finish draining `ShuttingDown`.
    drop(listener.take());
    #[cfg(unix)]
    if let Some(path) = endpoint.filesystem_path() {
        let _ = fs::remove_file(path);
    }

    let _ = stop_watch_tx.send(true);
    state.kill_all_terminals();

    if let Some(req) = pending_shutdown {
        let _ = req.listener_dropped.send(());
        let _ = tokio::time::timeout(Duration::from_secs(2), req.ack_flushed).await;
    }

    Ok(())
}

async fn handle_connection(
    stream: TokioStream,
    endpoint: Endpoint,
    started_at: Instant,
    identity: Arc<ServerIdentity>,
    state: Arc<ServerState>,
    shutdown_tx: mpsc::Sender<ShutdownRequest>,
    mut stop_rx: watch::Receiver<bool>,
) {
    // `&TokioStream` implements both AsyncRead and AsyncWrite in interprocess 2.4, avoiding the
    // deprecated `.split()` API.
    let mut reader = BufReader::new(&stream);
    let mut writer = &stream;

    let request = match read_frame_async::<_, Request>(&mut reader).await {
        Ok(Some(req)) => req,
        Ok(None) => return,
        Err(err) => {
            let _ = write_frame_async(
                &mut writer,
                &Response::Error {
                    message: err.to_string(),
                },
            )
            .await;
            return;
        }
    };

    match request {
        Request::Shutdown => {
            let (dropped_tx, dropped_rx) = oneshot::channel();
            let (ack_tx, ack_rx) = oneshot::channel();
            if shutdown_tx
                .send(ShutdownRequest {
                    listener_dropped: dropped_tx,
                    ack_flushed: ack_rx,
                })
                .await
                .is_ok()
            {
                let _ = dropped_rx.await;
                let _ = write_frame_async(&mut writer, &Response::ShuttingDown).await;
                let _ = ack_tx.send(());
            } else {
                let _ = write_frame_async(&mut writer, &Response::ShuttingDown).await;
            }
        }
        Request::SubscribeTerminal {
            terminal_id,
            scroll_offset,
        } => {
            stream_terminal(
                &mut reader,
                &mut writer,
                state,
                terminal_id,
                scroll_offset,
                &mut stop_rx,
            )
            .await;
        }
        Request::SubscribeGuiEvents => {
            stream_gui_events(&mut reader, &mut writer, state, &mut stop_rx).await;
        }
        other => {
            let response = dispatch_request(other, &endpoint, started_at, &identity, &state);
            let _ = write_frame_async(&mut writer, &response).await;
        }
    }
}

fn dispatch_request(
    request: Request,
    endpoint: &Endpoint,
    started_at: Instant,
    identity: &ServerIdentity,
    state: &ServerState,
) -> Response {
    match request {
        Request::Ping => Response::Pong,
        Request::Status => {
            let (project_count, terminal_count) = state.counts();
            Response::Status(ServerStatus {
                version: env!("CARGO_PKG_VERSION").into(),
                pid: std::process::id(),
                uptime_ms: started_at.elapsed().as_millis() as u64,
                socket_path: endpoint.display_path(),
                project_count,
                terminal_count,
                protocol_version: PROTOCOL_VERSION,
                binary_fingerprint: identity.binary_fingerprint.clone(),
                executable_path: identity.executable_path.clone(),
                binary_mtime_ms: identity.binary_mtime_ms,
            })
        }
        Request::ListProjects => Response::Projects {
            projects: state.list_projects(),
        },
        Request::OpenProject { root_path } => match state.open_project(&root_path) {
            Ok(project) => Response::Project(project),
            Err(err) => error_response(err),
        },
        Request::CloseProject {
            project_id,
            kill_terminals,
        } => match state.close_project(&project_id, kill_terminals) {
            Ok(()) => Response::Ok,
            Err(err) => error_response(err),
        },
        Request::CreateTerminal {
            project_id,
            cols,
            rows,
            cwd,
        } => match state.create_terminal(&project_id, cols, rows, cwd.as_deref()) {
            Ok(terminal) => Response::Terminal(terminal),
            Err(err) => error_response(err),
        },
        Request::ListTerminals { project_id } => match state.list_terminals(&project_id) {
            Ok(terminals) => Response::Terminals { terminals },
            Err(err) => error_response(err),
        },
        Request::KillTerminal { terminal_id } => match state.kill_terminal(&terminal_id) {
            Ok(()) => Response::Ok,
            Err(err) => error_response(err),
        },
        Request::ClearTerminal { terminal_id } => match state.get_terminal(&terminal_id) {
            Ok(session) => {
                session.clear();
                Response::Ok
            }
            Err(err) => error_response(err),
        },
        Request::SetActiveTerminal {
            project_id,
            terminal_id,
        } => match state.set_active_terminal(&project_id, &terminal_id) {
            Ok(()) => Response::Ok,
            Err(err) => error_response(err),
        },
        Request::TerminalInput { terminal_id, data } => match state.get_terminal(&terminal_id) {
            Ok(session) => match session.write_input(&data) {
                Ok(()) => Response::Ok,
                Err(err) => error_response(err),
            },
            Err(err) => error_response(err),
        },
        Request::TerminalResize {
            terminal_id,
            cols,
            rows,
        } => match state.get_terminal(&terminal_id) {
            Ok(session) => match session.resize(cols, rows) {
                Ok(()) => Response::Ok,
                Err(err) => error_response(err),
            },
            Err(err) => error_response(err),
        },
        Request::TerminalSnapshot {
            terminal_id,
            scroll_offset,
            since_seq,
        } => match state.get_terminal(&terminal_id) {
            Ok(session) => {
                let seq = session.seq();
                if since_seq == Some(seq) {
                    Response::SnapshotUnchanged { terminal_id, seq }
                } else {
                    Response::TerminalSnapshot(session.snapshot(scroll_offset))
                }
            }
            Err(err) => error_response(err),
        },
        Request::HandoffOpen { target } => {
            let gui_connected = state.handoff_open(target);
            Response::HandoffAccepted { gui_connected }
        }
        Request::Shutdown | Request::SubscribeTerminal { .. } | Request::SubscribeGuiEvents => {
            unreachable!("handled before dispatch_request")
        }
    }
}

async fn stream_terminal<R, W>(
    reader: &mut R,
    writer: &mut W,
    state: Arc<ServerState>,
    terminal_id: String,
    scroll_offset: usize,
    stop_rx: &mut watch::Receiver<bool>,
) where
    R: AsyncReadExt + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let session = match state.get_terminal(&terminal_id) {
        Ok(session) => session,
        Err(err) => {
            let _ = write_frame_async(writer, &error_response(err)).await;
            return;
        }
    };

    let mut seq_rx = session.subscribe();
    let _ = seq_rx.borrow_and_update();

    if write_frame_async(writer, &Response::TerminalSnapshot(session.snapshot(scroll_offset)))
        .await
        .is_err()
    {
        return;
    }

    let mut eof_buf = [0u8; 16];
    loop {
        if *stop_rx.borrow() || session.is_removed() {
            break;
        }

        tokio::select! {
            changed = stop_rx.changed() => {
                if changed.is_err() || *stop_rx.borrow() {
                    break;
                }
            }
            read_result = reader.read(&mut eof_buf) => {
                if matches!(read_result, Ok(0) | Err(_)) {
                    break;
                }
            }
            changed = seq_rx.changed() => {
                if changed.is_err() {
                    break;
                }
                // Wait one frame interval so bursty PTY output coalesces into a single snapshot.
                tokio::time::sleep(STREAM_THROTTLE).await;
                let _ = seq_rx.borrow_and_update();
                if session.is_removed() {
                    break;
                }
                let snapshot = session.snapshot(scroll_offset);
                if write_frame_async(writer, &Response::TerminalSnapshot(snapshot))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        }
    }
}

async fn stream_gui_events<R, W>(
    reader: &mut R,
    writer: &mut W,
    state: Arc<ServerState>,
    stop_rx: &mut watch::Receiver<bool>,
) where
    R: AsyncReadExt + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let (_guard, pending, mut handoff_rx) = state.attach_gui_subscriber();
    for target in pending {
        if write_frame_async(writer, &Response::OpenTarget(target))
            .await
            .is_err()
        {
            return;
        }
    }

    let mut eof_buf = [0u8; 16];
    loop {
        if *stop_rx.borrow() {
            break;
        }

        tokio::select! {
            changed = stop_rx.changed() => {
                if changed.is_err() || *stop_rx.borrow() {
                    break;
                }
            }
            read_result = reader.read(&mut eof_buf) => {
                if matches!(read_result, Ok(0) | Err(_)) {
                    break;
                }
            }
            received = handoff_rx.recv() => {
                match received {
                    Ok(target) => {
                        if write_frame_async(writer, &Response::OpenTarget(target))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
}

fn error_response(err: impl std::fmt::Display) -> Response {
    Response::Error {
        message: err.to_string(),
    }
}
