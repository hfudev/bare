use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use bare_protocol::frame::{read_frame, write_frame};
use bare_protocol::{
    Endpoint, PROTOCOL_VERSION, Request, Response, SOCKET_ENV_VAR, ServerStatus, client,
};

static NEXT_ID: AtomicU64 = AtomicU64::new(0);

fn unique_socket_path() -> PathBuf {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    PathBuf::from(format!("/tmp/bare-t-{}-{id}.sock", std::process::id()))
}

struct Cleanup(PathBuf);

impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        let sidecar = format!("{}.projects.json", self.0.display());
        let _ = std::fs::remove_file(sidecar);
        let lock = format!("{}.lock", self.0.display());
        let _ = std::fs::remove_file(lock);
    }
}

fn spawn_daemon(socket_path: &PathBuf) -> Child {
    Command::new(env!("CARGO_BIN_EXE_bare-server"))
        .env(SOCKET_ENV_VAR, socket_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn bare-server binary")
}

fn wait_for_ping(endpoint: &Endpoint, child: &mut Child) {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if client::ping(endpoint).is_ok() {
            return;
        }
        if let Some(status) = child.try_wait().expect("poll child") {
            panic!("bare-server exited early with {status}");
        }
        assert!(Instant::now() < deadline, "timed out waiting for ping");
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn ping_status_duplicate_refusal_and_clean_shutdown() {
    let socket_path = unique_socket_path();
    let _cleanup = Cleanup(socket_path.clone());
    let _ = std::fs::remove_file(&socket_path);
    let endpoint = Endpoint::from_path(&socket_path).expect("short temp endpoint");

    let mut child = spawn_daemon(&socket_path);
    wait_for_ping(&endpoint, &mut child);

    let status = client::status(&endpoint).expect("status response");
    assert_eq!(status.pid, child.id());
    assert_eq!(status.socket_path, endpoint.display_path());
    assert_eq!(status.project_count, 0);
    assert_eq!(status.terminal_count, 0);
    assert_eq!(status.protocol_version, PROTOCOL_VERSION);
    assert!(status.binary_fingerprint.is_some());
    assert!(status.executable_path.is_some());

    // Starting a second daemon on the same socket must fail instead of displacing the live one.
    let duplicate = Command::new(env!("CARGO_BIN_EXE_bare-server"))
        .env(SOCKET_ENV_VAR, &socket_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("run duplicate bare-server");
    assert!(!duplicate.success());

    assert!(client::shutdown_and_wait(&endpoint).expect("shutdown response"));
    let exit = child.wait().expect("wait for daemon exit");
    assert!(exit.success());
    assert!(!socket_path.exists(), "socket file should be removed on shutdown");
}

#[cfg(unix)]
#[test]
fn recovers_from_stale_unix_socket() {
    let socket_path = unique_socket_path();
    let _cleanup = Cleanup(socket_path.clone());
    let _ = std::fs::remove_file(&socket_path);
    // Dropping a raw std UnixListener leaves its socket file behind, simulating a crashed daemon.
    let stale_listener =
        std::os::unix::net::UnixListener::bind(&socket_path).expect("bind stale socket");
    drop(stale_listener);
    assert!(socket_path.exists());

    let endpoint = Endpoint::from_path(&socket_path).expect("short temp endpoint");
    let mut child = spawn_daemon(&socket_path);
    wait_for_ping(&endpoint, &mut child);

    assert!(client::shutdown_and_wait(&endpoint).expect("shutdown response"));
    assert!(child.wait().expect("wait for daemon exit").success());
    assert!(!socket_path.exists(), "socket file should be removed on shutdown");
}

#[cfg(unix)]
fn spawn_mock_server(
    socket_path: PathBuf,
    mock_status: ServerStatus,
    leave_stale_socket: bool,
    saw_shutdown: Arc<AtomicBool>,
) -> thread::JoinHandle<()> {
    let listener = std::os::unix::net::UnixListener::bind(&socket_path).expect("bind mock socket");
    listener
        .set_nonblocking(true)
        .expect("set mock socket nonblocking");
    let stop = Arc::new(AtomicBool::new(false));
    let stop_check = Arc::clone(&stop);

    thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !stop_check.load(Ordering::Acquire) && Instant::now() < deadline {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let mut reader = std::io::BufReader::new(stream.try_clone().expect("clone"));
                    if let Ok(Some(req)) = read_frame::<_, Request>(&mut reader) {
                        match req {
                            Request::Status => {
                                let _ = write_frame(&mut stream, &Response::Status(mock_status.clone()));
                            }
                            Request::Ping => {
                                let _ = write_frame(&mut stream, &Response::Pong);
                            }
                            Request::Shutdown => {
                                saw_shutdown.store(true, Ordering::Release);
                                let _ = write_frame(&mut stream, &Response::ShuttingDown);
                                stop_check.store(true, Ordering::Release);
                                break;
                            }
                            _ => {
                                let _ = write_frame(&mut stream, &Response::Ok);
                            }
                        }
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
        drop(listener);
        if !leave_stale_socket {
            let _ = std::fs::remove_file(&socket_path);
        }
    })
}

#[cfg(unix)]
#[test]
fn auto_restarts_stale_server_on_version_mismatch_and_avoids_loop() {
    let socket_path = unique_socket_path();
    let _cleanup = Cleanup(socket_path.clone());
    let _ = std::fs::remove_file(&socket_path);
    let endpoint = Endpoint::from_path(&socket_path).expect("short temp endpoint");
    let real_bin = PathBuf::from(env!("CARGO_BIN_EXE_bare-server"));
    let saw_shutdown = Arc::new(AtomicBool::new(false));

    let mock_handle = spawn_mock_server(
        socket_path.clone(),
        ServerStatus {
            version: "0.1.0".into(),
            pid: 999_991,
            uptime_ms: 500,
            socket_path: endpoint.display_path(),
            project_count: 0,
            terminal_count: 0,
            protocol_version: 0,
            binary_fingerprint: None,
            executable_path: None,
            binary_mtime_ms: None,
        },
        false,
        Arc::clone(&saw_shutdown),
    );

    let first = client::ensure_server_with_binary(&endpoint, &real_bin).expect("restart stale");
    mock_handle.join().expect("mock server join");
    assert!(saw_shutdown.load(Ordering::Acquire));
    assert_eq!(
        first.action,
        client::ServerAction::Restarted {
            previous_pid: 999_991,
            previous_version: "0.1.0".into(),
        }
    );
    assert_eq!(first.status.protocol_version, PROTOCOL_VERSION);

    let second = client::ensure_server_with_binary(&endpoint, &real_bin).expect("reuse updated");
    assert_eq!(second.action, client::ServerAction::Reused);
    assert_eq!(second.status.pid, first.status.pid);

    assert!(client::shutdown_and_wait(&endpoint).expect("shutdown real server"));
}

#[cfg(unix)]
#[test]
fn auto_restarts_on_same_version_fingerprint_mismatch_and_cleans_stale_socket() {
    let socket_path = unique_socket_path();
    let _cleanup = Cleanup(socket_path.clone());
    let _ = std::fs::remove_file(&socket_path);
    let endpoint = Endpoint::from_path(&socket_path).expect("short temp endpoint");
    let real_bin = PathBuf::from(env!("CARGO_BIN_EXE_bare-server"));
    let canonical_bin = std::fs::canonicalize(&real_bin).expect("canonical bin");
    let saw_shutdown = Arc::new(AtomicBool::new(false));

    let mock_handle = spawn_mock_server(
        socket_path.clone(),
        ServerStatus {
            version: env!("CARGO_PKG_VERSION").into(),
            pid: 999_992,
            uptime_ms: 500,
            socket_path: endpoint.display_path(),
            project_count: 0,
            terminal_count: 0,
            protocol_version: PROTOCOL_VERSION,
            binary_fingerprint: Some("1:stale".into()),
            executable_path: Some(canonical_bin.display().to_string()),
            binary_mtime_ms: Some(1),
        },
        true,
        Arc::clone(&saw_shutdown),
    );

    let restarted = client::ensure_server_with_binary(&endpoint, &real_bin)
        .expect("restart on fingerprint mismatch");
    mock_handle.join().expect("mock server join");
    assert!(saw_shutdown.load(Ordering::Acquire));
    assert!(matches!(
        restarted.action,
        client::ServerAction::Restarted {
            previous_pid: 999_992,
            ..
        }
    ));
    client::ping(&endpoint).expect("ping restarted server");
    assert_eq!(restarted.status.protocol_version, PROTOCOL_VERSION);

    assert!(client::shutdown_and_wait(&endpoint).expect("shutdown real server"));
}

#[cfg(unix)]
#[test]
fn does_not_downgrade_newer_running_server() {
    let socket_path = unique_socket_path();
    let _cleanup = Cleanup(socket_path.clone());
    let _ = std::fs::remove_file(&socket_path);
    let endpoint = Endpoint::from_path(&socket_path).expect("short temp endpoint");
    let real_bin = PathBuf::from(env!("CARGO_BIN_EXE_bare-server"));
    let saw_shutdown = Arc::new(AtomicBool::new(false));

    let mock_handle = spawn_mock_server(
        socket_path.clone(),
        ServerStatus {
            version: "99.0.0".into(),
            pid: 999_993,
            uptime_ms: 500,
            socket_path: endpoint.display_path(),
            project_count: 0,
            terminal_count: 0,
            protocol_version: PROTOCOL_VERSION,
            binary_fingerprint: Some("9:future".into()),
            executable_path: Some("/tmp/future-bare-server".into()),
            binary_mtime_ms: Some(9_999_999_999_999),
        },
        false,
        Arc::clone(&saw_shutdown),
    );

    let res = client::ensure_server_with_binary(&endpoint, &real_bin).expect("should reuse newer");
    assert_eq!(res.action, client::ServerAction::Reused);
    assert_eq!(res.status.pid, 999_993);
    assert!(!saw_shutdown.load(Ordering::Acquire));

    assert!(client::shutdown_and_wait(&endpoint).expect("stop mock server"));
    mock_handle.join().expect("mock join");
}

#[test]
fn server_version_flag_exits_cleanly() {
    let output = Command::new(env!("CARGO_BIN_EXE_bare-server"))
        .arg("--version")
        .output()
        .expect("run bare-server --version");
    assert!(output.status.success(), "expected exit 0, got {}", output.status);
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains(env!("CARGO_PKG_VERSION")),
        "expected version in stdout, got: {stdout}"
    );
}
