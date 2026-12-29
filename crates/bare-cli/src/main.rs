use std::process::ExitCode;

use bare_protocol::{Endpoint, client};
use clap::{Parser, Subcommand};

#[derive(Debug, Parser)]
#[command(name = "bare", version, about = "CLI client for the bare editor")]
struct Cli {
    #[command(subcommand)]
    command: Command,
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
    /// Manage the bare-server background daemon.
    Server {
        #[command(subcommand)]
        action: ServerCommand,
    },
}

#[derive(Debug, Subcommand)]
enum ServerCommand {
    /// Start bare-server if it is not already running.
    Start,
    /// Stop the running bare-server daemon.
    Stop,
}

fn run(cli: Cli) -> Result<(), String> {
    let endpoint = Endpoint::resolve().map_err(|err| err.to_string())?;

    match cli.command {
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
                println!("pid: {}", status.pid);
                println!("uptime_ms: {}", status.uptime_ms);
                println!("socket: {}", status.socket_path);
                println!("projects: {}", status.project_count);
                println!("terminals: {}", status.terminal_count);
            }
        }
        Command::Server { action } => match action {
            ServerCommand::Start => {
                if let Ok(existing) = client::status(&endpoint) {
                    println!(
                        "bare-server already running (pid {}, socket {})",
                        existing.pid, existing.socket_path
                    );
                } else {
                    let started = client::ensure_server(&endpoint).map_err(|err| err.to_string())?;
                    println!(
                        "bare-server started (pid {}, socket {})",
                        started.pid, started.socket_path
                    );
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
        },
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
