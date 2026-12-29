use std::process::ExitCode;

use bare_protocol::Endpoint;

fn main() -> ExitCode {
    let result = Endpoint::resolve()
        .map_err(bare_server::ServerError::from)
        .and_then(bare_server::run_server);

    if let Err(err) = result {
        eprintln!("error: {err}");
        return ExitCode::FAILURE;
    }

    ExitCode::SUCCESS
}
