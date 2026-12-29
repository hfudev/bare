use std::process::ExitCode;

use bare_protocol::Endpoint;

#[tokio::main]
async fn main() -> ExitCode {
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
