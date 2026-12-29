use serde::{Deserialize, Serialize};

/// Messages sent from clients (`bare` CLI or the desktop shell) to `bare-server`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Request {
    Ping,
    Status,
    Shutdown,
}

/// Messages returned by `bare-server` in response to a [`Request`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    Pong,
    Status(ServerStatus),
    ShuttingDown,
    Error { message: String },
}

/// Runtime metadata reported by `bare-server` for [`Request::Status`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerStatus {
    pub version: String,
    pub pid: u32,
    pub uptime_ms: u64,
    pub socket_path: String,
    pub project_count: usize,
    pub terminal_count: usize,
}
