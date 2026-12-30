//! Shared IPC protocol, framing, endpoint resolution, and client helpers for `bare`.

pub mod client;
pub mod endpoint;
pub mod frame;
pub mod message;
pub mod plugins;

use std::env;
use std::path::{Path, PathBuf};

pub use endpoint::{Endpoint, EndpointError, SOCKET_ENV_VAR, UNIX_MAX_SUN_PATH_BYTES};
pub use frame::{FrameError, MAX_FRAME_BYTES, read_frame, write_frame};
pub use message::{
    OpenTarget, PROTOCOL_VERSION, ProjectInfo, Request, Response, ServerStatus, TerminalColor,
    TerminalInfo, TerminalLine, TerminalSnapshot, TerminalSpan,
};

/// Expands a leading `~` or `~/` (and `~\` on Windows) against the current user's home directory.
pub fn expand_tilde(raw: &str) -> PathBuf {
    let home = home_dir();
    expand_tilde_with_home(raw, home.as_deref())
}

fn expand_tilde_with_home(raw: &str, home: Option<&Path>) -> PathBuf {
    let Some(home) = home else {
        return PathBuf::from(raw);
    };
    if raw == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        return home.join(rest);
    }
    #[cfg(windows)]
    if let Some(rest) = raw.strip_prefix("~\\") {
        return home.join(rest);
    }
    PathBuf::from(raw)
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(unix)]
    {
        env::var_os("HOME").filter(|v| !v.is_empty()).map(PathBuf::from)
    }
    #[cfg(windows)]
    {
        env::var_os("USERPROFILE")
            .or_else(|| env::var_os("HOME"))
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_leading_tilde_only() {
        let home = Path::new("/Users/dev");
        assert_eq!(expand_tilde_with_home("~", Some(home)), home);
        assert_eq!(
            expand_tilde_with_home("~/esp/pytest-embedded", Some(home)),
            PathBuf::from("/Users/dev/esp/pytest-embedded")
        );
        assert_eq!(
            expand_tilde_with_home("~foo/bar", Some(home)),
            PathBuf::from("~foo/bar")
        );
        assert_eq!(
            expand_tilde_with_home("/abs/path", Some(home)),
            PathBuf::from("/abs/path")
        );
        assert_eq!(
            expand_tilde_with_home("~/esp", None),
            PathBuf::from("~/esp")
        );
    }
}
