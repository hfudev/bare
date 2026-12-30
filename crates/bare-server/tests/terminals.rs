use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use bare_protocol::frame::{read_frame, write_frame};
use bare_protocol::{
    Endpoint, OpenTarget, Request, Response, SOCKET_ENV_VAR, TerminalSnapshot, client,
};
use interprocess::local_socket::prelude::*;

static NEXT_ID: AtomicU64 = AtomicU64::new(0);

struct TestEnv {
    socket_path: PathBuf,
    proj_a: PathBuf,
    proj_b: PathBuf,
    endpoint: Endpoint,
    child: Option<Child>,
}

impl TestEnv {
    fn start() -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let socket_path = PathBuf::from(format!("/tmp/bare-pty-{pid}-{id}.sock"));
        let proj_a = PathBuf::from(format!("/tmp/bare-proj-a-{pid}-{id}"));
        let proj_b = PathBuf::from(format!("/tmp/bare-proj-b-{pid}-{id}"));

        let _ = fs::remove_file(&socket_path);
        let _ = fs::remove_file(format!("{}.projects.json", socket_path.display()));
        let _ = fs::remove_dir_all(&proj_a);
        let _ = fs::remove_dir_all(&proj_b);
        fs::create_dir_all(&proj_a).expect("create project A dir");
        fs::create_dir_all(&proj_b).expect("create project B dir");

        let endpoint = Endpoint::from_path(&socket_path).expect("short temp socket endpoint");
        let mut child = Command::new(env!("CARGO_BIN_EXE_bare-server"))
            .env(SOCKET_ENV_VAR, &socket_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn bare-server");

        wait_for_ping(&endpoint, &mut child);

        Self {
            socket_path,
            proj_a,
            proj_b,
            endpoint,
            child: Some(child),
        }
    }

    fn shutdown(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = client::shutdown_and_wait(&self.endpoint);
            let exit = child.wait().expect("wait for bare-server exit");
            assert!(exit.success(), "bare-server exited with {exit}");
            assert!(
                !self.socket_path.exists(),
                "socket file should be removed on shutdown"
            );
        }
    }
}

impl Drop for TestEnv {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = client::shutdown_and_wait(&self.endpoint);
            let _ = child.wait();
        }
        let _ = fs::remove_file(&self.socket_path);
        let _ = fs::remove_file(format!("{}.projects.json", self.socket_path.display()));
        let _ = fs::remove_dir_all(&self.proj_a);
        let _ = fs::remove_dir_all(&self.proj_b);
    }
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

fn snapshot_text(snapshot: &TerminalSnapshot) -> String {
    let mut out = String::new();
    for line in &snapshot.lines {
        for span in &line.spans {
            out.push_str(&span.text);
        }
        out.push('\n');
    }
    out
}

fn wait_for_output(endpoint: &Endpoint, terminal_id: &str, needle: &str) -> TerminalSnapshot {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let snap = client::get_terminal_snapshot(endpoint, terminal_id, 0, None)
            .expect("snapshot call")
            .expect("full snapshot");
        if snapshot_text(&snap).contains(needle) {
            return snap;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {needle:?} in terminal {terminal_id}; last screen:\n{}",
            snapshot_text(&snap)
        );
        thread::sleep(Duration::from_millis(40));
    }
}

fn open_and_spawn(endpoint: &Endpoint, dir: &Path) -> (String, String) {
    let project = client::open_project(endpoint, &dir.display().to_string()).expect("open project");
    let terminal =
        client::create_terminal(endpoint, &project.id, 80, 24, None).expect("create terminal");
    (project.id, terminal.id)
}

#[test]
fn isolates_multi_project_terminals_and_persists_across_reconnect() {
    let mut env = TestEnv::start();
    let (proj_a, term_a) = open_and_spawn(&env.endpoint, &env.proj_a);
    let (proj_b, term_b) = open_and_spawn(&env.endpoint, &env.proj_b);
    assert_ne!(proj_a, proj_b);
    assert_ne!(term_a, term_b);

    // Send distinct markers into each project's shell and verify isolation.
    client::send_terminal_input(&env.endpoint, &term_a, "echo BARE_TEST_A\n")
        .expect("input to A");
    client::send_terminal_input(&env.endpoint, &term_b, "echo BARE_TEST_B\n")
        .expect("input to B");

    let snap_a = wait_for_output(&env.endpoint, &term_a, "BARE_TEST_A");
    let snap_b = wait_for_output(&env.endpoint, &term_b, "BARE_TEST_B");
    assert!(!snapshot_text(&snap_a).contains("BARE_TEST_B"));
    assert!(!snapshot_text(&snap_b).contains("BARE_TEST_A"));

    // Simulate a second client connecting after the first client has disconnected completely.
    let reconnect = Endpoint::from_path(&env.socket_path).expect("reconnect endpoint");
    let projects = client::list_projects(&reconnect).expect("list projects on reconnect");
    assert_eq!(projects.len(), 2);

    let reconnected_a = client::get_terminal_snapshot(&reconnect, &term_a, 0, None)
        .expect("snapshot A on reconnect")
        .expect("full snapshot A");
    let reconnected_b = client::get_terminal_snapshot(&reconnect, &term_b, 0, None)
        .expect("snapshot B on reconnect")
        .expect("full snapshot B");
    assert!(snapshot_text(&reconnected_a).contains("BARE_TEST_A"));
    assert!(snapshot_text(&reconnected_b).contains("BARE_TEST_B"));

    // Verify SubscribeTerminal streams an initial snapshot followed by live output.
    let stream = LocalSocketStream::connect(reconnect.to_name().expect("socket name"))
        .expect("connect subscriber socket");
    let mut writer = stream;
    write_frame(
        &mut writer,
        &Request::SubscribeTerminal {
            terminal_id: term_a.clone(),
            scroll_offset: 0,
        },
    )
    .expect("send subscribe");
    let mut reader = std::io::BufReader::new(writer);

    let initial = read_frame::<_, Response>(&mut reader)
        .expect("read initial snapshot")
        .expect("non-eof initial snapshot");
    match initial {
        Response::TerminalSnapshot(snap) => {
            assert!(snapshot_text(&snap).contains("BARE_TEST_A"));
        }
        other => panic!("expected initial TerminalSnapshot, got {other:?}"),
    }

    client::send_terminal_input(&reconnect, &term_a, "echo BARE_LIVE_STREAM\n")
        .expect("send live stream command");
    let mut saw_stream_marker = false;
    for _ in 0..20 {
        match read_frame::<_, Response>(&mut reader).expect("read streamed snapshot") {
            Some(Response::TerminalSnapshot(snap)) => {
                if snapshot_text(&snap).contains("BARE_LIVE_STREAM") {
                    saw_stream_marker = true;
                    break;
                }
            }
            Some(other) => panic!("unexpected stream frame: {other:?}"),
            None => break,
        }
    }
    assert!(saw_stream_marker, "did not receive live streamed marker");
    drop(reader);

    env.shutdown();
}

#[test]
fn resizes_kills_terminals_and_cleans_up_on_shutdown() {
    let mut env = TestEnv::start();
    let (_proj_a, term_a) = open_and_spawn(&env.endpoint, &env.proj_a);

    client::resize_terminal(&env.endpoint, &term_a, 112, 36).expect("resize terminal");
    let resized = client::get_terminal_snapshot(&env.endpoint, &term_a, 0, None)
        .expect("snapshot after resize")
        .expect("full snapshot");
    assert_eq!(resized.cols, 112);
    assert_eq!(resized.rows, 36);

    let unchanged = client::get_terminal_snapshot(&env.endpoint, &term_a, 0, Some(resized.seq))
        .expect("conditional snapshot");
    assert!(unchanged.is_none());

    client::kill_terminal(&env.endpoint, &term_a).expect("kill terminal");
    let status = client::status(&env.endpoint).expect("status after kill");
    assert_eq!(status.project_count, 1);
    assert_eq!(status.terminal_count, 0);
    assert!(client::get_terminal_snapshot(&env.endpoint, &term_a, 0, None).is_err());

    env.shutdown();
}

#[test]
fn clears_terminal_scrollback() {
    let mut env = TestEnv::start();
    let (_proj_a, term_a) = open_and_spawn(&env.endpoint, &env.proj_a);

    client::send_terminal_input(
        &env.endpoint,
        &term_a,
        "seq 1 60; printf 'BARE_%s_DONE\\n' SCROLLBACK\n",
    )
    .expect("emit scrollback output");
    let before = wait_for_output(&env.endpoint, &term_a, "BARE_SCROLLBACK_DONE");
    assert!(
        before.scrollback_len > 0,
        "expected non-empty scrollback before clear_terminal"
    );

    client::clear_terminal(&env.endpoint, &term_a).expect("clear terminal scrollback");
    let after = client::get_terminal_snapshot(&env.endpoint, &term_a, 0, None)
        .expect("snapshot after clear")
        .expect("full snapshot after clear");
    assert_eq!(after.scrollback_len, 0);

    env.shutdown();
}

#[test]
fn answers_vt_device_attribute_queries_over_pty() {
    let mut env = TestEnv::start();
    let (_proj_a, term_a) = open_and_spawn(&env.endpoint, &env.proj_a);

    client::send_terminal_input(
        &env.endpoint,
        &term_a,
        "sh -c 'stty raw -echo; printf \"\\033[0c\"; dd bs=1 count=7 2>/dev/null | od -An -tx1 | tr -s \" \"; stty sane'\n",
    )
    .expect("send DA1 probe command");

    let snap = wait_for_output(&env.endpoint, &term_a, "1b 5b 3f 31 3b 32 63");
    assert!(snapshot_text(&snap).contains("1b 5b 3f 31 3b 32 63"));

    env.shutdown();
}

#[test]
fn sanitizes_locale_and_term_program_env_in_pty() {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let socket_path = PathBuf::from(format!("/tmp/bare-env-{pid}-{id}.sock"));
    let proj_dir = PathBuf::from(format!("/tmp/bare-env-proj-{pid}-{id}"));
    let _ = fs::remove_file(&socket_path);
    let _ = fs::remove_file(format!("{}.projects.json", socket_path.display()));
    let _ = fs::remove_dir_all(&proj_dir);
    fs::create_dir_all(&proj_dir).expect("create env project dir");

    let endpoint = Endpoint::from_path(&socket_path).expect("short temp socket endpoint");
    let mut child = Command::new(env!("CARGO_BIN_EXE_bare-server"))
        .env(SOCKET_ENV_VAR, &socket_path)
        .env("SHELL", "/bin/sh")
        .env_remove("ENV")
        .env("LANG", "")
        .env("LC_CTYPE", "UTF-8")
        .env("TERM_PROGRAM", "other-term")
        .env("TERM_PROGRAM_VERSION", "9.9.9")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn bare-server");

    wait_for_ping(&endpoint, &mut child);
    let mut env = TestEnv {
        socket_path,
        proj_a: proj_dir.clone(),
        proj_b: proj_dir,
        endpoint,
        child: Some(child),
    };

    let (_proj, term) = open_and_spawn(&env.endpoint, &env.proj_a);
    client::send_terminal_input(
        &env.endpoint,
        &term,
        "sh -c 'printf \"ENV:%s|%s|%s|%s\\n\" \"$TERM_PROGRAM\" \"${TERM_PROGRAM_VERSION:-none}\" \"$LANG\" \"${LC_CTYPE:-unset}\"'\n",
    )
    .expect("probe pty env");

    let snap = wait_for_output(&env.endpoint, &term, "ENV:bare|none|en_US.UTF-8|unset");
    assert!(snapshot_text(&snap).contains("ENV:bare|none|en_US.UTF-8|unset"));

    env.shutdown();
}

#[test]
fn hands_off_open_targets_to_live_and_queued_gui_subscribers() {
    let mut env = TestEnv::start();
    let queued = OpenTarget {
        project_root: env.proj_a.display().to_string(),
        file_path: Some(env.proj_a.join("main.rs").display().to_string()),
        line: Some(12),
        col: Some(3),
    };

    // No GUI subscriber yet -> queued.
    let delivered_pre = client::handoff_open(&env.endpoint, &queued).expect("queue handoff");
    assert!(!delivered_pre);

    // Connect a GUI subscriber and confirm the queued target drains immediately.
    let mut stream = LocalSocketStream::connect(env.endpoint.to_name().expect("socket name"))
        .expect("connect gui subscriber");
    write_frame(&mut stream, &Request::SubscribeGuiEvents).expect("subscribe gui");
    let mut reader = std::io::BufReader::new(stream);
    match read_frame::<_, Response>(&mut reader)
        .expect("read queued target")
        .expect("non-eof")
    {
        Response::OpenTarget(target) => assert_eq!(target, queued),
        other => panic!("expected queued OpenTarget, got {other:?}"),
    }

    // Live handoff broadcasts directly while subscriber is attached.
    let live = OpenTarget {
        project_root: env.proj_b.display().to_string(),
        file_path: None,
        line: None,
        col: None,
    };
    let delivered_live = client::handoff_open(&env.endpoint, &live).expect("live handoff");
    assert!(delivered_live);
    match read_frame::<_, Response>(&mut reader)
        .expect("read live target")
        .expect("non-eof")
    {
        Response::OpenTarget(target) => assert_eq!(target, live),
        other => panic!("expected live OpenTarget, got {other:?}"),
    }

    drop(reader);
    env.shutdown();
}

#[test]
fn remembers_active_terminal_per_project_and_updates_on_kill() {
    let mut env = TestEnv::start();
    let proj_a = client::open_project(&env.endpoint, &env.proj_a.display().to_string())
        .expect("open project A");
    let proj_b = client::open_project(&env.endpoint, &env.proj_b.display().to_string())
        .expect("open project B");

    let a1 = client::create_terminal(&env.endpoint, &proj_a.id, 80, 24, None)
        .expect("create a1");
    let a2 = client::create_terminal(&env.endpoint, &proj_a.id, 80, 24, None)
        .expect("create a2");
    let b1 = client::create_terminal(&env.endpoint, &proj_b.id, 80, 24, None)
        .expect("create b1");
    let b2 = client::create_terminal(&env.endpoint, &proj_b.id, 80, 24, None)
        .expect("create b2");

    // Default cwd tracks each project's root path.
    assert_eq!(a1.cwd, proj_a.root_path);
    assert_eq!(b1.cwd, proj_b.root_path);

    // Reject cross-project terminal activation.
    assert!(
        client::set_active_terminal(&env.endpoint, &proj_a.id, &b1.id).is_err(),
        "must reject setting another project's terminal as active"
    );

    // Independently remember each project's selected tab.
    client::set_active_terminal(&env.endpoint, &proj_a.id, &a1.id).expect("select a1");
    client::set_active_terminal(&env.endpoint, &proj_b.id, &b2.id).expect("select b2");

    let projects = client::list_projects(&env.endpoint).expect("list projects");
    let state_a = projects.iter().find(|p| p.id == proj_a.id).expect("proj A");
    let state_b = projects.iter().find(|p| p.id == proj_b.id).expect("proj B");
    assert_eq!(state_a.active_terminal_id.as_deref(), Some(a1.id.as_str()));
    assert_eq!(state_a.terminal_count, 2);
    assert_eq!(state_b.active_terminal_id.as_deref(), Some(b2.id.as_str()));
    assert_eq!(state_b.terminal_count, 2);

    // Switching SubscribeTerminal from A to B emits matching terminal_id, cwd, and output.
    client::send_terminal_input(&env.endpoint, &a1.id, "echo SWITCH_MARKER_A\n")
        .expect("marker A");
    client::send_terminal_input(&env.endpoint, &b2.id, "echo SWITCH_MARKER_B\n")
        .expect("marker B");
    let _ = wait_for_output(&env.endpoint, &a1.id, "SWITCH_MARKER_A");
    let _ = wait_for_output(&env.endpoint, &b2.id, "SWITCH_MARKER_B");

    let stream_a = LocalSocketStream::connect(env.endpoint.to_name().expect("socket name"))
        .expect("connect stream A");
    let mut writer_a = stream_a;
    write_frame(
        &mut writer_a,
        &Request::SubscribeTerminal {
            terminal_id: a1.id.clone(),
            scroll_offset: 0,
        },
    )
    .expect("subscribe A");
    let mut reader_a = std::io::BufReader::new(writer_a);
    match read_frame::<_, Response>(&mut reader_a)
        .expect("read A")
        .expect("frame A")
    {
        Response::TerminalSnapshot(snap) => {
            assert_eq!(snap.terminal_id, a1.id);
            assert!(snap.cwd.starts_with(&proj_a.root_path));
            assert!(snapshot_text(&snap).contains("SWITCH_MARKER_A"));
        }
        other => panic!("expected TerminalSnapshot for A, got {other:?}"),
    }
    drop(reader_a);

    let stream_b = LocalSocketStream::connect(env.endpoint.to_name().expect("socket name"))
        .expect("connect stream B");
    let mut writer_b = stream_b;
    write_frame(
        &mut writer_b,
        &Request::SubscribeTerminal {
            terminal_id: b2.id.clone(),
            scroll_offset: 0,
        },
    )
    .expect("subscribe B");
    let mut reader_b = std::io::BufReader::new(writer_b);
    match read_frame::<_, Response>(&mut reader_b)
        .expect("read B")
        .expect("frame B")
    {
        Response::TerminalSnapshot(snap) => {
            assert_eq!(snap.terminal_id, b2.id);
            assert!(snap.cwd.starts_with(&proj_b.root_path));
            assert!(snapshot_text(&snap).contains("SWITCH_MARKER_B"));
        }
        other => panic!("expected TerminalSnapshot for B, got {other:?}"),
    }
    drop(reader_b);

    // Killing active tab a1 advances project A to a2; killing a2 clears active_terminal_id.
    client::kill_terminal(&env.endpoint, &a1.id).expect("kill a1");
    let after_first_kill = client::list_projects(&env.endpoint).expect("list after kill a1");
    let state_a = after_first_kill
        .iter()
        .find(|p| p.id == proj_a.id)
        .expect("proj A");
    assert_eq!(state_a.active_terminal_id.as_deref(), Some(a2.id.as_str()));
    assert_eq!(state_a.terminal_count, 1);

    client::kill_terminal(&env.endpoint, &a2.id).expect("kill a2");
    let after_last_kill = client::list_projects(&env.endpoint).expect("list after kill a2");
    let state_a = after_last_kill
        .iter()
        .find(|p| p.id == proj_a.id)
        .expect("proj A");
    assert_eq!(state_a.active_terminal_id, None);
    assert_eq!(state_a.terminal_count, 0);

    // Project B remains unaffected.
    let state_b = after_last_kill
        .iter()
        .find(|p| p.id == proj_b.id)
        .expect("proj B");
    assert_eq!(state_b.active_terminal_id.as_deref(), Some(b2.id.as_str()));
    assert_eq!(state_b.terminal_count, 2);

    env.shutdown();
}
