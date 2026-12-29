//! Shared IPC protocol, framing, endpoint resolution, and client helpers for `bare`.

pub mod client;
pub mod endpoint;
pub mod frame;
pub mod message;

pub use endpoint::{Endpoint, EndpointError, SOCKET_ENV_VAR, UNIX_MAX_SUN_PATH_BYTES};
pub use frame::{FrameError, MAX_FRAME_BYTES, read_frame, write_frame};
pub use message::{
    OpenTarget, ProjectInfo, Request, Response, ServerStatus, TerminalColor, TerminalInfo,
    TerminalLine, TerminalSnapshot, TerminalSpan,
};
