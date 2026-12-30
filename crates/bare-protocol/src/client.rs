use std::env;
use std::fs::{self, File};
use std::io::{self, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, UNIX_EPOCH};

use interprocess::local_socket::prelude::*;
use thiserror::Error;

use crate::endpoint::{Endpoint, EndpointError, SOCKET_ENV_VAR};
use crate::frame::{FrameError, read_frame, write_frame};
use crate::message::{
    OpenTarget, PROTOCOL_VERSION, ProjectInfo, Request, Response, ServerStatus, TerminalInfo,
    TerminalSnapshot,
};

const START_TIMEOUT: Duration = Duration::from_secs(3);
const STOP_TIMEOUT: Duration = Duration::from_secs(3);
const START_POLL_INTERVAL: Duration = Duration::from_millis(25);
const FNV1A_128_OFFSET: u128 = 0x6c62272e07bb014262b821756295c58d;
const FNV1A_128_PRIME: u128 = 0x0000000001000000000000000000013b;

/// Describes what [`ensure_server_detailed`] or [`ensure_server_with_binary`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerAction {
    Reused,
    Started,
    Restarted {
        previous_pid: u32,
        previous_version: String,
    },
}

/// Result returned when ensuring a compatible `bare-server` is running.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnsureServerResult {
    pub status: ServerStatus,
    pub action: ServerAction,
}

/// Identity of the target `bare-server` binary expected by the connecting client.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpectedServer {
    pub version: String,
    pub protocol_version: u32,
    pub executable_path: String,
    pub binary_fingerprint: String,
    pub binary_mtime_ms: Option<u64>,
}

/// Streams a binary in 64 KiB chunks and returns `<byte_len>:<fnv1a_128_hex>`.
pub fn binary_fingerprint(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut buf = [0u8; 64 * 1024];
    let mut hash = FNV1A_128_OFFSET;
    let mut total_len = 0u64;

    loop {
        let read = file.read(&mut buf)?;
        if read == 0 {
            break;
        }
        total_len += read as u64;
        for byte in &buf[..read] {
            hash ^= u128::from(*byte);
            hash = hash.wrapping_mul(FNV1A_128_PRIME);
        }
    }

    Ok(format!("{total_len}:{hash:032x}"))
}

/// Returns a file's modification timestamp in milliseconds since the Unix epoch.
pub fn file_mtime_ms(path: &Path) -> Option<u64> {
    let modified = fs::metadata(path).ok()?.modified().ok()?;
    let elapsed = modified.duration_since(UNIX_EPOCH).ok()?;
    u64::try_from(elapsed.as_millis()).ok()
}

type FingerprintCache = Option<(PathBuf, u64, Option<u64>, String)>;

fn cached_binary_fingerprint(canonical_path: &Path) -> io::Result<String> {
    static CACHE: OnceLock<Mutex<FingerprintCache>> = OnceLock::new();
    let meta = fs::metadata(canonical_path)?;
    let len = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .and_then(|d| u64::try_from(d.as_millis()).ok());

    let mutex = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = mutex.lock()
        && let Some((ref path, cached_len, cached_mtime, ref fp)) = *guard
        && path == canonical_path
        && cached_len == len
        && cached_mtime == mtime_ms
    {
        return Ok(fp.clone());
    }

    let computed = binary_fingerprint(canonical_path)?;
    if let Ok(mut guard) = mutex.lock() {
        *guard = Some((canonical_path.to_path_buf(), len, mtime_ms, computed.clone()));
    }
    Ok(computed)
}

fn expected_server_for_binary(binary: &Path) -> Result<(PathBuf, ExpectedServer), ClientError> {
    let canonical = fs::canonicalize(binary).unwrap_or_else(|_| binary.to_path_buf());
    let fingerprint = cached_binary_fingerprint(&canonical).map_err(|err| {
        ClientError::ServerStartFailed(format!(
            "failed to fingerprint {}: {err}",
            canonical.display()
        ))
    })?;
    let mtime_ms = file_mtime_ms(&canonical);
    let expected = ExpectedServer {
        version: env!("CARGO_PKG_VERSION").to_string(),
        protocol_version: PROTOCOL_VERSION,
        executable_path: canonical.display().to_string(),
        binary_fingerprint: fingerprint,
        binary_mtime_ms: mtime_ms,
    };
    Ok((canonical, expected))
}

/// Parses `major.minor.patch[-pre]` into `(major, minor, patch, is_stable)`.
pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64, bool)> {
    let trimmed = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    let (core, is_stable) = match trimmed.split_once('-') {
        Some((c, _)) => (c, false),
        None => (trimmed, true),
    };
    let core = core.split('+').next().unwrap_or(core);
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch, is_stable))
}

/// Decides whether a live `bare-server` should be restarted to match `expected`.
///
/// Guarantees loop prevention when the live daemon already runs the exact binary fingerprint and
/// refuses to downgrade a newer running protocol or version.
pub fn should_restart_server(live: &ServerStatus, expected: &ExpectedServer) -> bool {
    // Rule 0: identical binary fingerprint means we are already running this exact build.
    if live.binary_fingerprint.as_deref() == Some(expected.binary_fingerprint.as_str()) {
        return false;
    }
    // Rule 1: upgrade older (including legacy 0) protocol versions.
    if live.protocol_version < expected.protocol_version {
        return true;
    }
    // Rule 2: never downgrade newer protocol versions.
    if live.protocol_version > expected.protocol_version {
        return false;
    }
    // Rule 3: semver comparison when protocol versions match.
    match (parse_semver(&expected.version), parse_semver(&live.version)) {
        (Some(exp), Some(cur)) => {
            if exp > cur {
                return true;
            }
            if exp < cur {
                return false;
            }
        }
        _ => {
            if live.version != expected.version {
                return true;
            }
        }
    }
    // Rule 4: same protocol and version, different binary fingerprint.
    if live.binary_fingerprint.is_none() {
        return true;
    }
    if live.executable_path.as_deref() == Some(expected.executable_path.as_str()) {
        return true;
    }
    if live
        .executable_path
        .as_deref()
        .is_some_and(|p| !Path::new(p).exists())
    {
        return true;
    }
    if matches!(
        (expected.binary_mtime_ms, live.binary_mtime_ms),
        (Some(e), Some(l)) if e > l
    ) {
        return true;
    }
    false
}

struct ServerLockGuard {
    _in_process: std::sync::MutexGuard<'static, ()>,
    #[cfg(unix)]
    lock_file: Option<File>,
}

#[cfg(unix)]
impl Drop for ServerLockGuard {
    fn drop(&mut self) {
        if let Some(ref file) = self.lock_file {
            use std::os::unix::io::AsRawFd;
            unsafe {
                libc::flock(file.as_raw_fd(), libc::LOCK_UN);
            }
        }
    }
}

fn acquire_server_lock(endpoint: &Endpoint) -> ServerLockGuard {
    static IN_PROCESS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let in_process = IN_PROCESS_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());

    #[cfg(unix)]
    let lock_file = endpoint.filesystem_path().and_then(|sock_path| {
        use std::fs::OpenOptions;
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::io::AsRawFd;

        if let Some(parent) = sock_path.parent()
            && !parent.as_os_str().is_empty()
            && !parent.exists()
        {
            let _ = fs::create_dir_all(parent);
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
        let lock_path = PathBuf::from(format!("{}.lock", sock_path.display()));
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(lock_path)
            .ok()?;
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) };
        if rc == 0 {
            Some(file)
        } else {
            None
        }
    });

    ServerLockGuard {
        _in_process: in_process,
        #[cfg(unix)]
        lock_file,
    }
}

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

fn cleanup_dead_unix_socket(endpoint: &Endpoint) {
    #[cfg(unix)]
    if let Some(path) = endpoint.filesystem_path() {
        use std::os::unix::fs::FileTypeExt;
        if let Ok(meta) = fs::symlink_metadata(path)
            && meta.file_type().is_socket()
            && let Ok(name) = endpoint.to_name()
            && matches!(
                LocalSocketStream::connect(name),
                Err(err) if err.kind() == io::ErrorKind::ConnectionRefused
            )
        {
            let _ = fs::remove_file(path);
        }
    }
    #[cfg(not(unix))]
    let _ = endpoint;
}

fn stop_server_for_restart(endpoint: &Endpoint, previous_pid: Option<u32>) -> Result<(), ClientError> {
    match shutdown_and_wait(endpoint) {
        Ok(_) => {}
        Err(ClientError::Connect { .. } | ClientError::Frame(_) | ClientError::UnexpectedResponse) => {
            // The previous server may have closed or crashed mid-shutdown; verify below.
        }
        Err(err) => return Err(err),
    }

    let deadline = Instant::now() + STOP_TIMEOUT;
    loop {
        match status(endpoint) {
            Err(_) => {
                cleanup_dead_unix_socket(endpoint);
                return Ok(());
            }
            Ok(live) => {
                if previous_pid.is_some_and(|pid| live.pid != pid) {
                    return Ok(());
                }
                if Instant::now() >= deadline {
                    return Err(ClientError::ServerStartFailed(format!(
                        "previous bare-server (pid {}) did not stop within {}ms",
                        live.pid,
                        STOP_TIMEOUT.as_millis()
                    )));
                }
                thread::sleep(START_POLL_INTERVAL);
            }
        }
    }
}

fn spawn_and_wait(endpoint: &Endpoint, binary: &Path) -> Result<ServerStatus, ClientError> {
    let mut child = spawn_server(endpoint, binary)?;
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
            let _ = child.kill();
            let _ = child.wait();
            return Err(ClientError::ServerStartFailed(format!(
                "timed out waiting for bare-server at {}",
                endpoint.display_path()
            )));
        }
        thread::sleep(START_POLL_INTERVAL);
    }
}

fn ensure_server_inner(
    endpoint: &Endpoint,
    explicit_binary: Option<&Path>,
) -> Result<EnsureServerResult, ClientError> {
    let resolved_target = match explicit_binary {
        Some(path) => Some(expected_server_for_binary(path)?),
        None => find_server_binary()
            .ok()
            .and_then(|path| expected_server_for_binary(&path).ok()),
    };

    // Fast path without taking the cross-process lock.
    if let Ok(live) = status(endpoint) {
        let needs_restart = resolved_target
            .as_ref()
            .is_some_and(|(_, expected)| should_restart_server(&live, expected));
        if !needs_restart {
            return Ok(EnsureServerResult {
                status: live,
                action: ServerAction::Reused,
            });
        }
    }

    let _lock = acquire_server_lock(endpoint);
    let target_bin = match explicit_binary {
        Some(path) => Some(expected_server_for_binary(path)?),
        None => match find_server_binary() {
            Ok(path) => Some(expected_server_for_binary(&path)?),
            Err(err) => {
                if let Ok(live) = status(endpoint) {
                    return Ok(EnsureServerResult {
                        status: live,
                        action: ServerAction::Reused,
                    });
                }
                return Err(err);
            }
        },
    };

    if let Ok(live) = status(endpoint) {
        let Some((binary_path, expected)) = target_bin else {
            return Ok(EnsureServerResult {
                status: live,
                action: ServerAction::Reused,
            });
        };
        if !should_restart_server(&live, &expected) {
            return Ok(EnsureServerResult {
                status: live,
                action: ServerAction::Reused,
            });
        }
        let previous_pid = live.pid;
        let previous_version = live.version.clone();
        stop_server_for_restart(endpoint, Some(previous_pid))?;
        let started = spawn_and_wait(endpoint, &binary_path)?;
        return Ok(EnsureServerResult {
            status: started,
            action: ServerAction::Restarted {
                previous_pid,
                previous_version,
            },
        });
    }

    let (binary_path, _) = target_bin.ok_or_else(|| ClientError::ServerBinaryNotFound {
        searched: "sibling, PATH".into(),
    })?;
    cleanup_dead_unix_socket(endpoint);
    let started = spawn_and_wait(endpoint, &binary_path)?;
    Ok(EnsureServerResult {
        status: started,
        action: ServerAction::Started,
    })
}

/// Ensures a compatible `bare-server` is running, automatically restarting a stale daemon when a
/// newer or updated binary is available.
pub fn ensure_server_detailed(endpoint: &Endpoint) -> Result<EnsureServerResult, ClientError> {
    ensure_server_inner(endpoint, None)
}

/// Like [`ensure_server_detailed`], but checks and spawns `binary` explicitly.
pub fn ensure_server_with_binary(
    endpoint: &Endpoint,
    binary: &Path,
) -> Result<EnsureServerResult, ClientError> {
    ensure_server_inner(endpoint, Some(binary))
}

/// Connects to an existing compatible `bare-server`, auto-restarting stale builds or starting one.
pub fn ensure_server(endpoint: &Endpoint) -> Result<ServerStatus, ClientError> {
    ensure_server_detailed(endpoint).map(|res| res.status)
}

/// Gracefully stops any running `bare-server` at `endpoint` and starts a fresh instance.
pub fn restart_server(endpoint: &Endpoint) -> Result<ServerStatus, ClientError> {
    let _lock = acquire_server_lock(endpoint);
    let binary = find_server_binary()?;
    let previous_pid = status(endpoint).ok().map(|s| s.pid);
    if previous_pid.is_some() {
        stop_server_for_restart(endpoint, previous_pid)?;
    } else {
        cleanup_dead_unix_socket(endpoint);
    }
    spawn_and_wait(endpoint, &binary)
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

    #[test]
    fn fingerprints_binary_deterministically() {
        let path = env::temp_dir().join(format!("bare-fp-test-{}", std::process::id()));
        fs::write(&path, b"hello bare").expect("write sample file");
        let fp1 = binary_fingerprint(&path).expect("fp1");
        let fp2 = binary_fingerprint(&path).expect("fp2");
        assert_eq!(fp1, fp2);
        assert!(fp1.starts_with("10:"));

        fs::write(&path, b"hello bare!").expect("rewrite sample file");
        let fp3 = binary_fingerprint(&path).expect("fp3");
        assert_ne!(fp1, fp3);
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn parses_semver_versions() {
        assert_eq!(parse_semver("0.2.0"), Some((0, 2, 0, true)));
        assert_eq!(parse_semver("v1.10.3"), Some((1, 10, 3, true)));
        assert_eq!(parse_semver("0.2.0-rc.1"), Some((0, 2, 0, false)));
        assert_eq!(parse_semver("0.2.0+build.1"), Some((0, 2, 0, true)));
        assert_eq!(parse_semver("not-semver"), None);
        assert!(parse_semver("0.2.0") > parse_semver("0.2.0-rc.1"));
        assert!(parse_semver("0.3.0") > parse_semver("0.2.9"));
    }

    #[test]
    fn evaluates_restart_rules_and_prevents_loops_and_downgrades() {
        let expected_path = env::temp_dir().join(format!("bare-restart-exp-{}", std::process::id()));
        let other_existing = env::temp_dir().join(format!("bare-restart-oth-{}", std::process::id()));
        fs::write(&expected_path, b"new").expect("write expected");
        fs::write(&other_existing, b"old").expect("write other");

        let expected = ExpectedServer {
            version: "0.2.0".into(),
            protocol_version: 1,
            executable_path: expected_path.display().to_string(),
            binary_fingerprint: "3:new".into(),
            binary_mtime_ms: Some(200),
        };
        let base_live = ServerStatus {
            version: "0.2.0".into(),
            pid: 123,
            uptime_ms: 10,
            socket_path: "/tmp/bare.sock".into(),
            project_count: 0,
            terminal_count: 0,
            protocol_version: 1,
            binary_fingerprint: Some("3:new".into()),
            executable_path: Some(expected_path.display().to_string()),
            binary_mtime_ms: Some(200),
        };

        // Rule 0: same fingerprint never restarts.
        assert!(!should_restart_server(&base_live, &expected));

        // Rule 1: older protocol restarts (including legacy 0).
        let legacy = ServerStatus {
            protocol_version: 0,
            binary_fingerprint: None,
            ..base_live.clone()
        };
        assert!(should_restart_server(&legacy, &expected));

        // Rule 2: newer protocol never downgrades.
        let newer_proto = ServerStatus {
            protocol_version: 2,
            binary_fingerprint: Some("3:newer".into()),
            ..base_live.clone()
        };
        assert!(!should_restart_server(&newer_proto, &expected));

        // Rule 3: semver upgrade restarts; newer running version does not downgrade.
        let older_ver = ServerStatus {
            version: "0.1.9".into(),
            binary_fingerprint: Some("3:old".into()),
            ..base_live.clone()
        };
        assert!(should_restart_server(&older_ver, &expected));
        let newer_ver = ServerStatus {
            version: "0.3.0".into(),
            binary_fingerprint: Some("3:newer".into()),
            ..base_live.clone()
        };
        assert!(!should_restart_server(&newer_ver, &expected));

        // Rule 4a: missing fingerprint on same version/protocol restarts.
        let no_fp = ServerStatus {
            binary_fingerprint: None,
            ..base_live.clone()
        };
        assert!(should_restart_server(&no_fp, &expected));

        // Rule 4b: same executable path with different fingerprint restarts (in-place rebuild).
        let rebuilt = ServerStatus {
            binary_fingerprint: Some("3:old".into()),
            ..base_live.clone()
        };
        assert!(should_restart_server(&rebuilt, &expected));

        // Rule 4c: deleted old executable path restarts.
        let deleted_exe = ServerStatus {
            binary_fingerprint: Some("3:old".into()),
            executable_path: Some("/tmp/bare-does-not-exist-99999".into()),
            binary_mtime_ms: Some(999),
            ..base_live.clone()
        };
        assert!(should_restart_server(&deleted_exe, &expected));

        // Rule 4d: different existing path restarts only if expected mtime is strictly newer.
        let older_other = ServerStatus {
            binary_fingerprint: Some("3:old".into()),
            executable_path: Some(other_existing.display().to_string()),
            binary_mtime_ms: Some(100),
            ..base_live.clone()
        };
        assert!(should_restart_server(&older_other, &expected));
        let equal_other = ServerStatus {
            binary_mtime_ms: Some(200),
            ..older_other.clone()
        };
        assert!(!should_restart_server(&equal_other, &expected));
        let newer_other = ServerStatus {
            binary_mtime_ms: Some(300),
            ..older_other
        };
        assert!(!should_restart_server(&newer_other, &expected));

        let _ = fs::remove_file(&expected_path);
        let _ = fs::remove_file(&other_existing);
    }
}
