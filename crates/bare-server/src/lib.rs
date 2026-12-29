//! Minimalist background daemon for `bare`.
//!
//! Step 0 uses synchronous `std::io` over `interprocess` local sockets to keep the protocol and
//! daemon lifecycle easy to follow. Step 1 will introduce async multiplexing for persistent PTYs.

use std::fs;
use std::io::{self, BufReader};
use std::path::PathBuf;
use std::time::Instant;

use bare_protocol::frame::{read_frame, write_frame};
use bare_protocol::{Endpoint, EndpointError, Request, Response, ServerStatus};
use interprocess::local_socket::{ListenerOptions, prelude::*};
use thiserror::Error;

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

/// Binds the local socket listener after safely removing any stale Unix socket file.
pub fn bind_listener(endpoint: &Endpoint) -> Result<LocalSocketListener, ServerError> {
    #[cfg(unix)]
    if let Some(path) = endpoint.filesystem_path() {
        prepare_unix_socket_path(endpoint, path)?;
    }

    let name = endpoint.to_name()?;
    ListenerOptions::new()
        .name(name)
        .reclaim_name(true)
        .create_sync()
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
            if LocalSocketStream::connect(name).is_ok() {
                return Err(ServerError::AlreadyRunning(endpoint.display_path()));
            }
            fs::remove_file(path)?;
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(ServerError::Io(err)),
    }

    Ok(())
}

/// Runs the blocking IPC accept loop until a client sends [`Request::Shutdown`].
pub fn run_server(endpoint: Endpoint) -> Result<(), ServerError> {
    let started_at = Instant::now();
    let mut listener = Some(bind_listener(&endpoint)?);

    loop {
        let stream = match listener
            .as_ref()
            .expect("listener stays live until shutdown")
            .accept()
        {
            Ok(stream) => stream,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(ServerError::Io(err)),
        };

        if handle_connection(stream, &endpoint, started_at, &mut listener) {
            break;
        }
    }

    Ok(())
}

/// Processes a single framed request and returns `true` when the server should exit.
fn handle_connection(
    stream: LocalSocketStream,
    endpoint: &Endpoint,
    started_at: Instant,
    listener: &mut Option<LocalSocketListener>,
) -> bool {
    let mut reader = BufReader::new(stream);
    let request = match read_frame::<_, Request>(&mut reader) {
        Ok(Some(req)) => req,
        Ok(None) => return false,
        Err(err) => {
            let mut stream = reader.into_inner();
            let _ = write_frame(
                &mut stream,
                &Response::Error {
                    message: err.to_string(),
                },
            );
            return false;
        }
    };

    let mut stream = reader.into_inner();
    match request {
        Request::Ping => {
            let _ = write_frame(&mut stream, &Response::Pong);
            false
        }
        Request::Status => {
            let status = ServerStatus {
                version: env!("CARGO_PKG_VERSION").into(),
                pid: std::process::id(),
                uptime_ms: started_at.elapsed().as_millis() as u64,
                socket_path: endpoint.display_path(),
                project_count: 0,
                terminal_count: 0,
            };
            let _ = write_frame(&mut stream, &Response::Status(status));
            false
        }
        Request::Shutdown => {
            // Drop the listener first so `reclaim_name(true)` unlinks the socket before the client
            // finishes draining the shutdown acknowledgement.
            drop(listener.take());
            #[cfg(unix)]
            if let Some(path) = endpoint.filesystem_path() {
                let _ = fs::remove_file(path);
            }
            let _ = write_frame(&mut stream, &Response::ShuttingDown);
            true
        }
        _ => {
            let _ = write_frame(
                &mut stream,
                &Response::Error {
                    message: "not yet implemented".into(),
                },
            );
            false
        }
    }
}
