use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command as ProcessCommand, ExitCode, Stdio};

use bare_protocol::{Endpoint, OpenTarget, ProjectInfo, TerminalInfo, client};
use clap::{CommandFactory, Parser, Subcommand};

#[derive(Debug, Parser)]
#[command(
    name = "bare",
    version,
    about = "CLI client for the bare editor",
    args_conflicts_with_subcommands = true
)]
struct Cli {
    /// Directory or file location (`bare .`, `bare path/to/file.rs:42:7`) to open in the GUI.
    #[arg(value_name = "TARGET")]
    target: Option<String>,
    /// Do not launch the desktop app if no GUI window is currently attached.
    #[arg(long)]
    no_launch: bool,
    /// Output raw JSON.
    #[arg(long)]
    json: bool,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Ping bare-server (auto-starting it if needed).
    Ping,
    /// Show bare-server status (auto-starting it if needed).
    Status {
        /// Output raw JSON.
        #[arg(long)]
        json: bool,
    },
    /// List open projects and their terminal counts.
    Projects {
        /// Output raw JSON.
        #[arg(long)]
        json: bool,
    },
    /// Open a project directory in bare-server and ensure it has at least one terminal.
    Open {
        /// Path to the project directory.
        path: PathBuf,
        /// Output raw JSON.
        #[arg(long)]
        json: bool,
    },
    /// Manage the bare-server background daemon.
    Server {
        #[command(subcommand)]
        action: ServerCommand,
    },
    /// List, install, or remove declarative plugins and LSP/formatter binaries.
    Plugin {
        #[command(subcommand)]
        action: PluginCommand,
    },
    /// Check installed language plugins and optionally download missing LSP/formatter binaries.
    Doctor {
        /// Download missing LSP and formatter binaries.
        #[arg(long, alias = "fix")]
        install: bool,
        /// Optional list of plugin IDs to inspect/install (defaults to all installed language plugins).
        targets: Vec<String>,
        /// Output raw JSON.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Subcommand)]
enum PluginCommand {
    /// List curated plugins and their binary readiness.
    List {
        /// Output raw JSON.
        #[arg(long)]
        json: bool,
    },
    /// Install a curated plugin (go, rust, python, typescript, cpp, theme) or remote manifest URL.
    Install {
        /// Plugin ID or https:// URL to a .toml/.json file.
        target: String,
        /// Write only the manifest without downloading LSP/formatter binaries.
        #[arg(long)]
        no_binary: bool,
    },
    /// Remove an installed plugin by ID.
    Remove {
        /// Plugin ID to remove.
        id: String,
    },
}

#[derive(Debug, Subcommand)]
enum ServerCommand {
    /// Start bare-server if it is not already running (auto-restarts stale builds).
    Start,
    /// Stop the running bare-server daemon.
    Stop,
    /// Restart bare-server using the current binary.
    Restart,
}

/// Parses `bare .` or `bare file[:line[:col]]` while preserving literal paths containing colons.
fn parse_target_spec(raw: &str, cwd: &Path) -> Result<OpenTarget, String> {
    if raw.trim().is_empty() {
        return Err("target path cannot be empty".into());
    }

    let direct_path = resolve_path(Path::new(raw), cwd);
    let (candidate, line, col) = if direct_path.exists() {
        (direct_path, None, None)
    } else {
        let (stripped, line, col) = split_line_col_suffix(raw);
        (resolve_path(Path::new(stripped), cwd), line, col)
    };

    let canonical = fs::canonicalize(&candidate).unwrap_or(candidate);
    if canonical.is_dir() {
        Ok(OpenTarget {
            project_root: canonical.display().to_string(),
            file_path: None,
            line: None,
            col: None,
        })
    } else {
        let project_root = find_project_root(&canonical);
        Ok(OpenTarget {
            project_root: project_root.display().to_string(),
            file_path: Some(canonical.display().to_string()),
            line,
            col,
        })
    }
}

fn resolve_path(path: &Path, cwd: &Path) -> PathBuf {
    let expanded = bare_protocol::expand_tilde(&path.to_string_lossy());
    if expanded.is_absolute() {
        expanded
    } else {
        cwd.join(expanded)
    }
}

fn split_line_col_suffix(raw: &str) -> (&str, Option<usize>, Option<usize>) {
    let Some((prefix, last)) = raw.rsplit_once(':') else {
        return (raw, None, None);
    };
    if !is_positive_int(last) {
        return (raw, None, None);
    }
    let last_num = last.parse::<usize>().ok();

    if let Some((base, mid)) = prefix.rsplit_once(':')
        && !base.is_empty()
        && !is_windows_drive_prefix(base)
        && is_positive_int(mid)
    {
        return (base, mid.parse::<usize>().ok(), last_num);
    }

    if prefix.is_empty() || is_windows_drive_prefix(prefix) {
        return (raw, None, None);
    }
    (prefix, last_num, None)
}

fn is_positive_int(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) && s.parse::<usize>().is_ok_and(|n| n > 0)
}

fn is_windows_drive_prefix(s: &str) -> bool {
    s.len() == 1 && s.as_bytes()[0].is_ascii_alphabetic()
}

fn find_project_root(file_path: &Path) -> PathBuf {
    let Some(parent) = file_path.parent() else {
        return PathBuf::from(".");
    };
    let mut cursor = parent;
    loop {
        if cursor.join(".git").exists() {
            return cursor.to_path_buf();
        }
        match cursor.parent() {
            Some(next) if next != cursor => cursor = next,
            _ => break,
        }
    }
    parent.to_path_buf()
}

/// Launches the desktop GUI (`.app` via `open -a` on macOS, or sibling `bare-desktop` binary).
fn launch_gui() -> Result<bool, String> {
    let Ok(raw_exe) = env::current_exe() else {
        return Ok(false);
    };
    let exe = fs::canonicalize(&raw_exe).unwrap_or(raw_exe);

    #[cfg(target_os = "macos")]
    {
        if let Some(app_bundle) = find_enclosing_app_bundle(&exe) {
            let status = ProcessCommand::new("open")
                .arg("-a")
                .arg(app_bundle)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map_err(|err| format!("failed to launch Bare.app: {err}"))?;
            return Ok(status.success());
        }
    }

    if let Some(dir) = exe.parent() {
        let bin_name = format!("bare-desktop{}", env::consts::EXE_SUFFIX);
        let sibling = dir.join(bin_name);
        if sibling.is_file() {
            let mut cmd = ProcessCommand::new(sibling);
            cmd.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            #[cfg(unix)]
            {
                use std::os::unix::process::CommandExt;
                cmd.process_group(0);
            }
            cmd.spawn()
                .map_err(|err| format!("failed to launch bare-desktop: {err}"))?;
            return Ok(true);
        }
    }

    Ok(false)
}

#[cfg(target_os = "macos")]
fn find_enclosing_app_bundle(exe: &Path) -> Option<PathBuf> {
    // Expect `<Name>.app/Contents/MacOS/bare`.
    let macos_dir = exe.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let app_dir = contents_dir.parent()?;
    if app_dir.extension()?.to_str()? == "app" {
        Some(app_dir.to_path_buf())
    } else {
        None
    }
}

fn open_project_and_ensure_terminal(
    endpoint: &Endpoint,
    root: &str,
) -> Result<(ProjectInfo, Option<TerminalInfo>), String> {
    let mut project = client::open_project(endpoint, root).map_err(|err| err.to_string())?;
    let terminal = if project.terminal_count == 0 {
        let created = client::create_terminal(endpoint, &project.id, 80, 24, None)
            .map_err(|err| err.to_string())?;
        project.terminal_count = 1;
        project.active_terminal_id = Some(created.id.clone());
        Some(created)
    } else {
        None
    };
    Ok((project, terminal))
}

fn handoff_status_label(gui_connected: bool, launched: bool) -> &'static str {
    if gui_connected {
        "opened in running bare window"
    } else if launched {
        "queued and launched bare"
    } else {
        "queued for next bare window"
    }
}

fn run(cli: Cli) -> Result<(), String> {
    let endpoint = Endpoint::resolve().map_err(|err| err.to_string())?;

    if let Some(target_spec) = cli.target {
        let cwd = env::current_dir().map_err(|err| err.to_string())?;
        let target = parse_target_spec(&target_spec, &cwd)?;
        client::ensure_server(&endpoint).map_err(|err| err.to_string())?;
        open_project_and_ensure_terminal(&endpoint, &target.project_root)?;
        let gui_connected = client::handoff_open(&endpoint, &target).map_err(|err| err.to_string())?;
        let launched = if !gui_connected && !cli.no_launch {
            launch_gui()?
        } else {
            false
        };

        if cli.json {
            let payload = serde_json::json!({
                "target": target,
                "gui_connected": gui_connected,
                "launched": launched,
            });
            println!(
                "{}",
                serde_json::to_string(&payload).map_err(|err| err.to_string())?
            );
        } else {
            let state = handoff_status_label(gui_connected, launched);
            let display = match (&target.file_path, target.line, target.col) {
                (Some(file), Some(line), Some(col)) => format!("{file}:{line}:{col}"),
                (Some(file), Some(line), None) => format!("{file}:{line}"),
                (Some(file), None, _) => file.clone(),
                (None, _, _) => target.project_root.clone(),
            };
            println!("{display} ({state})");
        }
        return Ok(());
    }

    let Some(command) = cli.command else {
        Cli::command().print_help().map_err(|err| err.to_string())?;
        println!();
        return Ok(());
    };

    match command {
        Command::Ping => {
            client::ensure_server(&endpoint).map_err(|err| err.to_string())?;
            client::ping(&endpoint).map_err(|err| err.to_string())?;
            println!("pong");
        }
        Command::Status { json } => {
            let status = client::ensure_server(&endpoint).map_err(|err| err.to_string())?;
            if json {
                let text = serde_json::to_string(&status).map_err(|err| err.to_string())?;
                println!("{text}");
            } else {
                println!("version: {}", status.version);
                if status.protocol_version > 0 {
                    println!("protocol: {}", status.protocol_version);
                }
                println!("pid: {}", status.pid);
                println!("uptime_ms: {}", status.uptime_ms);
                println!("socket: {}", status.socket_path);
                if let Some(ref path) = status.executable_path {
                    println!("binary: {path}");
                }
                println!("projects: {}", status.project_count);
                println!("terminals: {}", status.terminal_count);
            }
        }
        Command::Projects { json } => {
            client::ensure_server(&endpoint).map_err(|err| err.to_string())?;
            let projects = client::list_projects(&endpoint).map_err(|err| err.to_string())?;
            if json {
                let text = serde_json::to_string(&projects).map_err(|err| err.to_string())?;
                println!("{text}");
            } else if projects.is_empty() {
                println!("no open projects");
            } else {
                for project in projects {
                    let noun = if project.terminal_count == 1 {
                        "terminal"
                    } else {
                        "terminals"
                    };
                    println!(
                        "{}  {}  {}  ({} {})",
                        project.id, project.name, project.root_path, project.terminal_count, noun
                    );
                }
            }
        }
        Command::Open { path, json } => {
            let cwd = env::current_dir().map_err(|err| err.to_string())?;
            let abs_path = resolve_path(&path, &cwd);
            let resolved = fs::canonicalize(&abs_path).unwrap_or(abs_path);
            let root = resolved.display().to_string();

            client::ensure_server(&endpoint).map_err(|err| err.to_string())?;
            let (project, terminal) = open_project_and_ensure_terminal(&endpoint, &root)?;

            if json {
                let payload = serde_json::json!({
                    "project": project,
                    "created_terminal": terminal,
                });
                let text = serde_json::to_string(&payload).map_err(|err| err.to_string())?;
                println!("{text}");
            } else {
                println!(
                    "opened {} ({}) — {} terminal(s)",
                    project.name, project.root_path, project.terminal_count
                );
            }
        }
        Command::Server { action } => match action {
            ServerCommand::Start => {
                let result =
                    client::ensure_server_detailed(&endpoint).map_err(|err| err.to_string())?;
                match result.action {
                    client::ServerAction::Reused => {
                        println!(
                            "bare-server already running (pid {}, socket {})",
                            result.status.pid, result.status.socket_path
                        );
                    }
                    client::ServerAction::Started => {
                        println!(
                            "bare-server started (pid {}, socket {})",
                            result.status.pid, result.status.socket_path
                        );
                    }
                    client::ServerAction::Restarted {
                        previous_pid,
                        previous_version,
                    } => {
                        println!(
                            "bare-server restarted (v{previous_version} pid {previous_pid} -> v{} pid {}, socket {})",
                            result.status.version, result.status.pid, result.status.socket_path
                        );
                    }
                }
            }
            ServerCommand::Stop => {
                let stopped =
                    client::shutdown_and_wait(&endpoint).map_err(|err| err.to_string())?;
                if stopped {
                    println!("bare-server stopped");
                } else {
                    println!("bare-server is not running");
                }
            }
            ServerCommand::Restart => {
                let restarted =
                    client::restart_server(&endpoint).map_err(|err| err.to_string())?;
                println!(
                    "bare-server restarted (v{} pid {}, socket {})",
                    restarted.version, restarted.pid, restarted.socket_path
                );
            }
        },
        Command::Plugin { action } => match action {
            PluginCommand::List { json } => {
                let _ = bare_protocol::plugins::ensure_default_language_plugins();
                let items = bare_protocol::plugins::list_catalog();
                if json {
                    let text = serde_json::to_string(&items).map_err(|err| err.to_string())?;
                    println!("{text}");
                } else {
                    for item in items {
                        let mark = if item.installed { "[x]" } else { "[ ]" };
                        let mut parts = Vec::new();
                        if let Some(cmd) = item.lsp_command {
                            parts.push(if item.lsp_installed {
                                format!("{cmd} ✓")
                            } else {
                                format!("{cmd} (missing)")
                            });
                        }
                        if let Some(cmd) = item.formatter_command {
                            parts.push(if item.formatter_installed {
                                format!("{cmd} ✓")
                            } else {
                                format!("{cmd} (missing)")
                            });
                        }
                        let detail = if parts.is_empty() {
                            item.description
                        } else {
                            parts.join(", ")
                        };
                        println!("{mark} {:<18} {:<8} {}", item.id, item.kind, detail);
                    }
                }
            }
            PluginCommand::Install { target, no_binary } => {
                let res = bare_protocol::plugins::install_plugin(&target, !no_binary)?;
                println!("Installed {} ({}) -> {}", res.id, res.kind, res.manifest_path);
                for msg in res.messages {
                    println!("  {msg}");
                }
            }
            PluginCommand::Remove { id } => {
                if bare_protocol::plugins::remove_plugin(&id)? {
                    println!("Removed plugin {id}");
                } else {
                    println!("Plugin {id} is not installed");
                }
            }
        },
        Command::Doctor {
            install,
            targets,
            json,
        } => {
            let _ = bare_protocol::plugins::ensure_default_language_plugins();
            let report = if install {
                bare_protocol::plugins::doctor_fix(&targets)
            } else {
                bare_protocol::plugins::doctor_check(&targets)
            };
            if json {
                let text = serde_json::to_string(&report).map_err(|err| err.to_string())?;
                println!("{text}");
            } else {
                for plugin in &report.plugins {
                    let mark = if plugin.ready { "✓" } else { "✗" };
                    let summary: Vec<String> = plugin
                        .binaries
                        .iter()
                        .map(|bin| {
                            if bin.installed {
                                let where_str = bin.resolved_path.as_deref().unwrap_or("found");
                                format!("{} ({where_str})", bin.command)
                            } else {
                                format!("{} (missing)", bin.command)
                            }
                        })
                        .collect();
                    println!("{mark} {:<14} {}", plugin.id, summary.join(", "));
                    for msg in &plugin.messages {
                        println!("    {msg}");
                    }
                    if let Some(ref err) = plugin.error {
                        println!("    error: {err}");
                    }
                }
                if !install && report.missing_count > 0 {
                    println!(
                        "\n{} plugin(s) missing binaries. Run `bare doctor --install` to download them.",
                        report.missing_count
                    );
                }
            }
        }
    }

    Ok(())
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    if let Err(err) = run(cli) {
        eprintln!("error: {err}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static NEXT_ID: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let path = env::temp_dir().join(format!("bare-cli-test-{}-{id}", std::process::id()));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn parses_directory_and_file_line_col_targets() {
        let dir = TempDir::new();
        let root = &dir.0;
        fs::create_dir_all(root.join(".git")).expect("create .git");
        fs::create_dir_all(root.join("src")).expect("create src");
        let file = root.join("src/main.rs");
        fs::write(&file, "fn main() {}\n").expect("write main.rs");
        let colon_file = root.join("note:12.txt");
        fs::write(&colon_file, "literal\n").expect("write colon file");

        let canonical_root = fs::canonicalize(root).expect("canonical root");
        let canonical_file = fs::canonicalize(&file).expect("canonical file");
        let canonical_colon = fs::canonicalize(&colon_file).expect("canonical colon file");

        let dot = parse_target_spec(".", root).expect("parse dot");
        assert_eq!(dot.project_root, canonical_root.display().to_string());
        assert_eq!(dot.file_path, None);

        let plain = parse_target_spec("src/main.rs", root).expect("parse plain file");
        assert_eq!(plain.project_root, canonical_root.display().to_string());
        assert_eq!(plain.file_path, Some(canonical_file.display().to_string()));
        assert_eq!((plain.line, plain.col), (None, None));

        let with_line = parse_target_spec("src/main.rs:42", root).expect("parse file:line");
        assert_eq!(with_line.file_path, Some(canonical_file.display().to_string()));
        assert_eq!((with_line.line, with_line.col), (Some(42), None));

        let with_col = parse_target_spec("src/main.rs:42:7", root).expect("parse file:line:col");
        assert_eq!(with_col.file_path, Some(canonical_file.display().to_string()));
        assert_eq!((with_col.line, with_col.col), (Some(42), Some(7)));

        let literal = parse_target_spec("note:12.txt", root).expect("parse literal colon file");
        assert_eq!(literal.file_path, Some(canonical_colon.display().to_string()));
        assert_eq!((literal.line, literal.col), (None, None));
    }

    #[test]
    fn clap_parses_positional_target_and_subcommands() {
        let dot = Cli::try_parse_from(["bare", ".", "--no-launch"]).expect("parse bare .");
        assert_eq!(dot.target.as_deref(), Some("."));
        assert!(dot.no_launch);
        assert!(dot.command.is_none());

        let status = Cli::try_parse_from(["bare", "status", "--json"]).expect("parse status --json");
        assert!(matches!(status.command, Some(Command::Status { json: true })));

        let plist = Cli::try_parse_from(["bare", "plugin", "list"]).expect("parse plugin list");
        assert!(matches!(
            plist.command,
            Some(Command::Plugin {
                action: PluginCommand::List { json: false }
            })
        ));

        let pinst = Cli::try_parse_from(["bare", "plugin", "install", "go"])
            .expect("parse plugin install go");
        assert!(matches!(
            pinst.command,
            Some(Command::Plugin {
                action: PluginCommand::Install { ref target, no_binary: false }
            }) if target == "go"
        ));

        let pinst_no_bin = Cli::try_parse_from(["bare", "plugin", "install", "--no-binary", "rust"])
            .expect("parse plugin install --no-binary rust");
        assert!(matches!(
            pinst_no_bin.command,
            Some(Command::Plugin {
                action: PluginCommand::Install { ref target, no_binary: true }
            }) if target == "rust"
        ));

        let prem =
            Cli::try_parse_from(["bare", "plugin", "remove", "go"]).expect("parse plugin remove");
        assert!(matches!(
            prem.command,
            Some(Command::Plugin {
                action: PluginCommand::Remove { ref id }
            }) if id == "go"
        ));

        let doc = Cli::try_parse_from(["bare", "doctor"]).expect("parse doctor");
        assert!(matches!(
            doc.command,
            Some(Command::Doctor {
                install: false,
                ref targets,
                json: false
            }) if targets.is_empty()
        ));

        let doc_inst =
            Cli::try_parse_from(["bare", "doctor", "--fix", "go", "rust"]).expect("parse doctor fix");
        assert!(matches!(
            doc_inst.command,
            Some(Command::Doctor {
                install: true,
                ref targets,
                json: false
            }) if targets == &vec!["go".to_string(), "rust".to_string()]
        ));

        let doc_json =
            Cli::try_parse_from(["bare", "doctor", "--install", "--json"]).expect("parse doctor json");
        assert!(matches!(
            doc_json.command,
            Some(Command::Doctor {
                install: true,
                json: true,
                ..
            })
        ));

        let srv_restart =
            Cli::try_parse_from(["bare", "server", "restart"]).expect("parse server restart");
        assert!(matches!(
            srv_restart.command,
            Some(Command::Server {
                action: ServerCommand::Restart
            })
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn finds_enclosing_app_bundle_through_symlink() {
        use std::os::unix::fs::symlink;

        let root = env::temp_dir().join(format!("bare-cli-symlink-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let macos_dir = root.join("Bare.app/Contents/MacOS");
        let bin_dir = root.join("bin");
        fs::create_dir_all(&macos_dir).expect("create MacOS dir");
        fs::create_dir_all(&bin_dir).expect("create bin dir");

        let bare = macos_dir.join("bare");
        fs::write(&bare, "").expect("write bare");
        let link = bin_dir.join("bare");
        symlink(&bare, &link).expect("create symlink");

        let resolved = fs::canonicalize(&link).expect("canonicalize symlink");
        let expected = fs::canonicalize(root.join("Bare.app")).expect("canonicalize app");
        assert_eq!(find_enclosing_app_bundle(&resolved), Some(expected));

        let _ = fs::remove_dir_all(&root);
    }
}
