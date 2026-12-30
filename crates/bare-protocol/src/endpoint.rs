use std::env;
use std::io;
use std::path::{Path, PathBuf};

use interprocess::local_socket::{GenericFilePath, GenericNamespaced, Name, ToFsName, ToNsName};
use thiserror::Error;

/// Environment variable that overrides the default IPC socket or named pipe.
pub const SOCKET_ENV_VAR: &str = "BARE_SOCKET";

/// macOS `sockaddr_un.sun_path` holds 104 bytes including the trailing NUL byte.
pub const UNIX_MAX_SUN_PATH_BYTES: usize = 103;

#[derive(Debug, Error)]
pub enum EndpointError {
    #[error("socket path is {len} bytes, exceeding the Unix {max}-byte limit: {path}")]
    PathTooLong {
        path: String,
        len: usize,
        max: usize,
    },
    #[error("socket path must not be empty")]
    Empty,
}

/// Platform-independent local IPC endpoint for `bare-server`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Endpoint {
    /// Unix domain socket path (or full `\\.\pipe\...` path on Windows).
    FilePath(PathBuf),
    /// Named pipe identifier resolved through `interprocess::local_socket::GenericNamespaced`.
    Namespaced(String),
}

impl Endpoint {
    /// Resolves the active endpoint from `BARE_SOCKET` or the platform default.
    pub fn resolve() -> Result<Self, EndpointError> {
        if let Some(raw) = env::var_os(SOCKET_ENV_VAR)
            && !raw.is_empty()
        {
            return Self::from_override(&raw.to_string_lossy());
        }
        Self::default_endpoint()
    }

    /// Returns the short per-user default endpoint.
    ///
    /// On Unix we intentionally use `/tmp/bare-<euid>/server.sock` (or `/tmp/bare-<euid>-dev/server.sock`
    /// for debug builds) instead of `$TMPDIR` or `$HOME` because macOS `$TMPDIR` paths under
    /// `/var/folders/...` can push sockets close to or past the 104-byte `sun_path` limit.
    pub fn default_endpoint() -> Result<Self, EndpointError> {
        #[cfg(unix)]
        {
            let uid = unsafe { libc::geteuid() };
            #[cfg(debug_assertions)]
            {
                Self::from_path(format!("/tmp/bare-{uid}-dev/server.sock"))
            }
            #[cfg(not(debug_assertions))]
            {
                Self::from_path(format!("/tmp/bare-{uid}/server.sock"))
            }
        }
        #[cfg(windows)]
        {
            #[cfg(debug_assertions)]
            {
                Ok(Self::Namespaced("bare-server-dev".into()))
            }
            #[cfg(not(debug_assertions))]
            {
                Ok(Self::Namespaced("bare-server".into()))
            }
        }
    }

    /// Parses a `BARE_SOCKET` override string into a validated endpoint.
    pub fn from_override(raw: &str) -> Result<Self, EndpointError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(EndpointError::Empty);
        }

        #[cfg(unix)]
        {
            Self::from_path(trimmed)
        }
        #[cfg(windows)]
        {
            if trimmed.starts_with(r"\\.\pipe\") {
                Ok(Self::FilePath(PathBuf::from(trimmed)))
            } else {
                Ok(Self::Namespaced(trimmed.to_string()))
            }
        }
    }

    /// Constructs a filesystem-backed endpoint and validates the Unix `sun_path` length.
    pub fn from_path(path: impl Into<PathBuf>) -> Result<Self, EndpointError> {
        let path = path.into();
        if path.as_os_str().is_empty() {
            return Err(EndpointError::Empty);
        }

        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let len = path.as_os_str().as_bytes().len();
            if len > UNIX_MAX_SUN_PATH_BYTES {
                return Err(EndpointError::PathTooLong {
                    path: path.display().to_string(),
                    len,
                    max: UNIX_MAX_SUN_PATH_BYTES,
                });
            }
        }

        Ok(Self::FilePath(path))
    }

    /// Converts this endpoint into an `interprocess` local socket name.
    pub fn to_name(&self) -> io::Result<Name<'_>> {
        match self {
            Self::FilePath(path) => path.as_os_str().to_fs_name::<GenericFilePath>(),
            Self::Namespaced(name) => name.as_str().to_ns_name::<GenericNamespaced>(),
        }
    }

    /// Returns the filesystem path when backed by a Unix socket file.
    pub fn filesystem_path(&self) -> Option<&Path> {
        #[cfg(unix)]
        {
            match self {
                Self::FilePath(path) => Some(path.as_path()),
                Self::Namespaced(_) => None,
            }
        }
        #[cfg(not(unix))]
        {
            None
        }
    }

    /// Human-readable representation suitable for logs, CLI output, and status JSON.
    pub fn display_path(&self) -> String {
        match self {
            Self::FilePath(path) => path.display().to_string(),
            Self::Namespaced(name) => format!(r"\\.\pipe\{name}"),
        }
    }

    /// Raw value passed back through `BARE_SOCKET` when spawning `bare-server`.
    pub fn env_value(&self) -> String {
        match self {
            Self::FilePath(path) => path.display().to_string(),
            Self::Namespaced(name) => name.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_endpoint_respects_unix_limit() {
        let endpoint = Endpoint::default_endpoint().expect("default endpoint");
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let path = endpoint.filesystem_path().expect("unix socket path");
            assert!(path.as_os_str().as_bytes().len() <= UNIX_MAX_SUN_PATH_BYTES);
        }
        assert!(!endpoint.display_path().is_empty());
    }

    #[test]
    fn override_honors_short_path_and_rejects_empty() {
        let endpoint = Endpoint::from_override("/tmp/bare-custom.sock").expect("valid override");
        assert_eq!(endpoint.display_path(), "/tmp/bare-custom.sock");
        assert!(matches!(
            Endpoint::from_override("   "),
            Err(EndpointError::Empty)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_overlong_unix_socket_path() {
        let long_path = format!("/tmp/{}.sock", "a".repeat(UNIX_MAX_SUN_PATH_BYTES));
        let err = Endpoint::from_path(long_path).expect_err("expected path too long");
        assert!(matches!(err, EndpointError::PathTooLong { .. }));
    }
}
