use std::env;
use std::fs;
use std::io::{self, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use interprocess::local_socket::prelude::*;
use thiserror::Error;

use crate::endpoint::{Endpoint, EndpointError, SOCKET_ENV_VAR};
use crate::frame::{FrameError, read_frame, write_frame};
use crate::message::{
    OpenTarget, ProjectInfo, Request, Response, ServerStatus, TerminalInfo, TerminalSnapshot,
};

const START_TIMEOUT: Duration = Duration::from_secs(3);
const START_POLL_INTERVAL: Duration = Duration::from_millis(25);

#[derive(Debug, Error)]
pub enum ClientError {
    #[error(transparent)]
    Endpoint(#[from] EndpointError),
    #[error("could not connect to bare-server at {path}: {source}")]
    Connect {
        path: String,
        #[source]
        source: io::Error,
    },
    #[error(transparent)]
    Frame(#[from] FrameError),
    #[error("bare-server returned an error: {0}")]
    ServerError(String),
    #[error("bare-server returned an unexpected response")]
    UnexpectedResponse,
    #[error("could not locate bare-server binary ({searched})")]
    ServerBinaryNotFound { searched: String },
    #[error("failed to start bare-server: {0}")]
    ServerStartFailed(String),
}

/// Sends a single request over a fresh IPC connection and reads one response.
pub fn send_request(endpoint: &Endpoint, request: &Request) -> Result<Response, ClientError> {
    let name = endpoint.to_name().map_err(|source| ClientError::Connect {
        path: endpoint.display_path(),
        source,
    })?;
    let mut stream = LocalSocketStream::connect(name).map_err(|source| ClientError::Connect {
        path: endpoint.display_path(),
        source,
    })?;

    write_frame(&mut stream, request)?;
    let mut reader = BufReader::new(stream);
    match read_frame::<_, Response>(&mut reader)? {
        Some(Response::Error { message }) => Err(ClientError::ServerError(message)),
        Some(response) => Ok(response),
        None => Err(ClientError::UnexpectedResponse),
    }
}

/// Verifies that `bare-server` responds to [`Request::Ping`].
pub fn ping(endpoint: &Endpoint) -> Result<(), ClientError> {
    match send_request(endpoint, &Request::Ping)? {
        Response::Pong => Ok(()),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

/// Queries live status from `bare-server`.
pub fn status(endpoint: &Endpoint) -> Result<ServerStatus, ClientError> {
    match send_request(endpoint, &Request::Status)? {
        Response::Status(status) => Ok(status),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

/// Lists all projects currently registered with `bare-server`.
pub fn list_projects(endpoint: &Endpoint) -> Result<Vec<ProjectInfo>, ClientError> {
    match send_request(endpoint, &Request::ListProjects)? {
        Response::Projects { projects } => Ok(projects),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

/// Registers (or returns the existing) project for `root_path`.
pub fn open_project(endpoint: &Endpoint, root_path: &str) -> Result<ProjectInfo, ClientError> {
    match send_request(
        endpoint,
        &Request::OpenProject {
            root_path: root_path.into(),
        },
    )? {
        Response::Project(project) => Ok(project),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

/// Closes a project, optionally terminating all of its active terminals.
pub fn close_project(
    endpoint: &Endpoint,
    project_id: &str,
    kill_terminals: bool,
) -> Result<(), ClientError> {
    match send_request(
        endpoint,
        &Request::CloseProject {
            project_id: project_id.into(),
            kill_terminals,
        },
    )? {
        Response::Ok => Ok(()),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

/// Spawns a persistent terminal session inside `project_id`.
pub fn create_terminal(
    endpoint: &Endpoint,
    project_id: &str,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
) -> Result<TerminalInfo, ClientError> {
    match send_request(
        endpoint,
        &Request::CreateTerminal {
            project_id: project_id.into(),
            cols,
            rows,
            cwd,
        },
    )? {
        Response::Terminal(terminal) => Ok(terminal),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

/// Lists terminal sessions belonging to `project_id`.
pub fn list_terminals(
    endpoint: &Endpoint,
    project_id: &str,
) -> Result<Vec<TerminalInfo>, ClientError> {
    match send_request(
        endpoint,
        &Request::ListTerminals {
            project_id: project_id.into(),
        },
    )? {
        Response::Terminals { terminals } => Ok(terminals),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

/// Terminates and removes a terminal session.
pub fn kill_terminal(endpoint: &Endpoint, terminal_id: &str) -> Result<(), ClientError> {
    match send_request(
        endpoint,
        &Request::KillTerminal {
            terminal_id: terminal_id.into(),
        },
    )? {
        Response::Ok => Ok(()),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

/// Clears scrollback history for a terminal session.
pub fn clear_terminal(endpoint: &Endpoint, terminal_id: &str) -> Result<(), ClientError> {
    match send_request(
        endpoint,
        &Request::ClearTerminal {
            terminal_id: terminal_id.into(),
        },
    )? {
        Response::Ok => Ok(()),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

/// Marks `terminal_id` as the active terminal for `project_id`.
pub fn set_active_terminal(
    endpoint: &Endpoint,
    project_id: &str,
    terminal_id: &str,
) -> Result<(), ClientError> {
    match send_request(
        endpoint,
        &Request::SetActiveTerminal {
            project_id: project_id.into(),
            terminal_id: terminal_id.into(),
        },
    )? {
        Response::Ok => Ok(()),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

/// Writes UTF-8 input bytes (keystrokes or paste data) into a terminal's PTY.
pub fn send_terminal_input(
    endpoint: &Endpoint,
    terminal_id: &str,
    data: &str,
) -> Result<(), ClientError> {
    match send_request(
        endpoint,
        &Request::TerminalInput {
            terminal_id: terminal_id.into(),
            data: data.into(),
        },
    )? {
        Response::Ok => Ok(()),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

/// Resizes a terminal's PTY and VT screen buffer.
pub fn resize_terminal(
    endpoint: &Endpoint,
    terminal_id: &str,
    cols: u16,
    rows: u16,
) -> Result<(), ClientError> {
    match send_request(
        endpoint,
        &Request::TerminalResize {
            terminal_id: terminal_id.into(),
            cols,
            rows,
        },
    )? {
        Response::Ok => Ok(()),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

/// Fetches a terminal snapshot, returning `Ok(None)` when unchanged since `since_seq`.
pub fn get_terminal_snapshot(
    endpoint: &Endpoint,
    terminal_id: &str,
    scroll_offset: usize,
    since_seq: Option<u64>,
) -> Result<Option<TerminalSnapshot>, ClientError> {
    match send_request(
        endpoint,
        &Request::TerminalSnapshot {
            terminal_id: terminal_id.into(),
            scroll_offset,
            since_seq,
        },
    )? {
        Response::TerminalSnapshot(snapshot) => Ok(Some(snapshot)),
        Response::SnapshotUnchanged { .. } => Ok(None),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

/// Sends a CLI open target to `bare-server` and returns whether a GUI window was attached.
pub fn handoff_open(endpoint: &Endpoint, target: &OpenTarget) -> Result<bool, ClientError> {
    match send_request(
        endpoint,
        &Request::HandoffOpen {
            target: target.clone(),
        },
    )? {
        Response::HandoffAccepted { gui_connected } => Ok(gui_connected),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

/// Asks `bare-server` to shut down and waits for it to close the connection.
///
/// Returns `Ok(false)` when no live server is listening at `endpoint`.
pub fn shutdown_and_wait(endpoint: &Endpoint) -> Result<bool, ClientError> {
    let name = endpoint.to_name().map_err(|source| ClientError::Connect {
        path: endpoint.display_path(),
        source,
    })?;
    let mut stream = match LocalSocketStream::connect(name) {
        Ok(stream) => stream,
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
            ) =>
        {
            return Ok(false);
        }
        Err(source) => {
            return Err(ClientError::Connect {
                path: endpoint.display_path(),
                source,
            });
        }
    };

    write_frame(&mut stream, &Request::Shutdown)?;
    let mut reader = BufReader::new(stream);
    match read_frame::<_, Response>(&mut reader)? {
        Some(Response::ShuttingDown) => {
            // Drain until EOF so the daemon finishes dropping its listener and unlinking the socket.
            let mut drain = [0u8; 64];
            while reader
                .read(&mut drain)
                .map_err(FrameError::Io)?
                != 0
            {}
            Ok(true)
        }
        Some(Response::Error { message }) => Err(ClientError::ServerError(message)),
        _ => Err(ClientError::UnexpectedResponse),
    }
}

fn find_sibling_binary(exe: &Path, bin_name: &str) -> Option<PathBuf> {
    if let Ok(resolved) = fs::canonicalize(exe)
        && let Some(dir) = resolved.parent()
    {
        let sibling = dir.join(bin_name);
        if sibling.is_file() {
            return Some(sibling);
        }
    }

    let dir = exe.parent()?;
    let sibling = dir.join(bin_name);
    sibling.is_file().then_some(sibling)
}

/// Locates `bare-server` next to the current executable (following symlinks) or on `PATH`.
pub fn find_server_binary() -> Result<PathBuf, ClientError> {
    let bin_name = format!("bare-server{}", env::consts::EXE_SUFFIX);
    let mut searched = Vec::new();

    if let Ok(exe) = env::current_exe() {
        if let Some(sibling) = find_sibling_binary(&exe, &bin_name) {
            return Ok(sibling);
        }
        searched.push(
            fs::canonicalize(&exe)
                .unwrap_or(exe)
                .parent()
                .map(|dir| dir.join(&bin_name).display().to_string())
                .unwrap_or_else(|| bin_name.clone()),
        );
    }

    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            let candidate = dir.join(&bin_name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
        searched.push("PATH".into());
    }

    Err(ClientError::ServerBinaryNotFound {
        searched: searched.join(", "),
    })
}

/// Spawns `bare-server` detached from the caller's terminal process group.
pub fn spawn_server(endpoint: &Endpoint, binary: &Path) -> Result<Child, ClientError> {
    let mut cmd = Command::new(binary);
    cmd.env(SOCKET_ENV_VAR, endpoint.env_value())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS);
    }

    cmd.spawn()
        .map_err(|err| ClientError::ServerStartFailed(format!("{}: {err}", binary.display())))
}

/// Connects to an existing `bare-server` or auto-starts one and waits until it responds.
pub fn ensure_server(endpoint: &Endpoint) -> Result<ServerStatus, ClientError> {
    if let Ok(live) = status(endpoint) {
        return Ok(live);
    }

    let binary = find_server_binary()?;
    let mut child = spawn_server(endpoint, &binary)?;
    let deadline = Instant::now() + START_TIMEOUT;

    loop {
        if let Ok(live) = status(endpoint) {
            return Ok(live);
        }
        if let Some(exit) = child
            .try_wait()
            .map_err(|err| ClientError::ServerStartFailed(err.to_string()))?
        {
            // Another process may have won the startup race; re-check liveness before failing.
            if let Ok(live) = status(endpoint) {
                return Ok(live);
            }
            return Err(ClientError::ServerStartFailed(format!(
                "bare-server exited early with status {exit}"
            )));
        }
        if Instant::now() >= deadline {
            return Err(ClientError::ServerStartFailed(format!(
                "timed out waiting for bare-server at {}",
                endpoint.display_path()
            )));
        }
        thread::sleep(START_POLL_INTERVAL);
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::symlink;

    use super::*;

    #[test]
    fn finds_sibling_binary_through_symlink() {
        let root = env::temp_dir().join(format!("bare-client-symlink-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let app_dir = root.join("app");
        let bin_dir = root.join("bin");
        fs::create_dir_all(&app_dir).expect("create app dir");
        fs::create_dir_all(&bin_dir).expect("create bin dir");

        let bare = app_dir.join("bare");
        let server = app_dir.join("bare-server");
        fs::write(&bare, "").expect("write bare");
        fs::write(&server, "").expect("write bare-server");

        let link = bin_dir.join("bare");
        symlink(&bare, &link).expect("create symlink");

        let found = find_sibling_binary(&link, "bare-server");
        let expected = fs::canonicalize(&server).expect("canonicalize server");
        assert_eq!(found, Some(expected));

        let _ = fs::remove_dir_all(&root);
    }
}
