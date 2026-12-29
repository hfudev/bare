use std::env;
use std::io::{self, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use interprocess::local_socket::prelude::*;
use thiserror::Error;

use crate::endpoint::{Endpoint, EndpointError, SOCKET_ENV_VAR};
use crate::frame::{FrameError, read_frame, write_frame};
use crate::message::{Request, Response, ServerStatus};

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

/// Locates `bare-server` next to the current executable or on `PATH`.
pub fn find_server_binary() -> Result<PathBuf, ClientError> {
    let bin_name = format!("bare-server{}", env::consts::EXE_SUFFIX);
    let mut searched = Vec::new();

    if let Ok(exe) = env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let sibling = dir.join(&bin_name);
        if sibling.is_file() {
            return Ok(sibling);
        }
        searched.push(sibling.display().to_string());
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
