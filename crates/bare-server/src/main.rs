use std::env;
use std::process::ExitCode;

use bare_protocol::Endpoint;

#[tokio::main]
async fn main() -> ExitCode {
    if env::args().nth(1).is_some_and(|arg| arg == "--version" || arg == "-V") {
        println!("bare-server {}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }

    let result = match Endpoint::resolve() {
        Ok(endpoint) => bare_server::run_server(endpoint).await,
        Err(err) => Err(err.into()),
    };

    if let Err(err) = result {
        eprintln!("error: {err}");
        return ExitCode::FAILURE;
    }

    ExitCode::SUCCESS
}
