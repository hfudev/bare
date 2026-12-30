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

/// Decodes an RFC 8089 `file://host/path` URI into a local filesystem path.
pub fn parse_file_uri(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let path_start = rest.find('/')?;
    let raw_path = &rest[path_start..];
    let decoded = percent_decode(raw_path)?;

    // Strip the leading slash before a Windows drive letter (`/C:/...` -> `C:/...`).
    #[cfg(windows)]
    let decoded = if decoded.len() >= 3
        && decoded.as_bytes()[0] == b'/'
        && decoded.as_bytes()[1].is_ascii_alphabetic()
        && decoded.as_bytes()[2] == b':'
    {
        decoded[1..].to_string()
    } else {
        decoded
    };

    (!decoded.is_empty()).then(|| PathBuf::from(decoded))
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_digit(bytes[i + 1])?;
            let lo = hex_digit(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }

    String::from_utf8(out).ok()
}

fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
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

    #[test]
    fn parses_file_uris_and_rejects_invalid_inputs() {
        assert_eq!(
            parse_file_uri("file://localhost/Users/dev/my%20repo"),
            Some(PathBuf::from("/Users/dev/my repo"))
        );
        assert_eq!(
            parse_file_uri("file:///tmp/caf%C3%A9.rs"),
            Some(PathBuf::from("/tmp/café.rs"))
        );
        assert_eq!(parse_file_uri("https://example.com/path"), None);
        assert_eq!(parse_file_uri("file://localhost/bad%ZZ"), None);
        assert_eq!(parse_file_uri("file://localhost"), None);
    }
}
