use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use bare_protocol::{Endpoint, SOCKET_ENV_VAR, client};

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
