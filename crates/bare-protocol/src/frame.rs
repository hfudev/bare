use std::io::{self, BufRead, Read, Write};

use serde::Serialize;
use serde::de::DeserializeOwned;
use thiserror::Error;

/// Hard upper bound on a single NDJSON message to prevent unbounded allocation.
///
/// Sized at 4 MiB so large, richly styled terminal snapshots fit comfortably without allowing
/// unbounded reads.
pub const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum FrameError {
    #[error("IPC frame exceeds {limit}-byte limit")]
    TooLarge { limit: usize },
    #[error("failed to encode or decode IPC JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("IPC I/O error: {0}")]
    Io(#[from] io::Error),
}

/// Writes one JSON message terminated by `\n` and flushes the stream.
pub fn write_frame<W: Write, T: Serialize>(writer: &mut W, message: &T) -> Result<(), FrameError> {
    serde_json::to_writer(&mut *writer, message)?;
    writer.write_all(b"\n")?;
    writer.flush()?;
    Ok(())
}

/// Reads one newline-delimited JSON message, returning `Ok(None)` on clean EOF.
pub fn read_frame<R: BufRead, T: DeserializeOwned>(
    reader: &mut R,
) -> Result<Option<T>, FrameError> {
    let mut buf = Vec::new();
    // Cap the read at MAX_FRAME_BYTES + 1 so an oversized line without a newline cannot OOM.
    let bytes_read = reader
        .take((MAX_FRAME_BYTES + 1) as u64)
        .read_until(b'\n', &mut buf)?;

    if bytes_read == 0 {
        return Ok(None);
    }

    if buf.last() == Some(&b'\n') {
        buf.pop();
    }
    if buf.len() > MAX_FRAME_BYTES {
        return Err(FrameError::TooLarge {
            limit: MAX_FRAME_BYTES,
        });
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }

    let message = serde_json::from_slice(&buf)?;
    Ok(Some(message))
}

/// Async variant of [`write_frame`] used by `bare-server` and Tauri streaming tasks.
#[cfg(feature = "tokio")]
pub async fn write_frame_async<W, T>(writer: &mut W, message: &T) -> Result<(), FrameError>
where
    W: tokio::io::AsyncWrite + Unpin,
    T: Serialize,
{
    use tokio::io::AsyncWriteExt;

    let mut payload = serde_json::to_vec(message)?;
    payload.push(b'\n');
    writer.write_all(&payload).await?;
    writer.flush().await?;
    Ok(())
}

/// Async variant of [`read_frame`] enforcing the same [`MAX_FRAME_BYTES`] cap.
#[cfg(feature = "tokio")]
pub async fn read_frame_async<R, T>(reader: &mut R) -> Result<Option<T>, FrameError>
where
    R: tokio::io::AsyncBufRead + Unpin,
    T: DeserializeOwned,
{
    use tokio::io::{AsyncBufReadExt, AsyncReadExt};

    let mut buf = Vec::new();
    let bytes_read = reader
        .take((MAX_FRAME_BYTES + 1) as u64)
        .read_until(b'\n', &mut buf)
        .await?;

    if bytes_read == 0 {
        return Ok(None);
    }

    if buf.last() == Some(&b'\n') {
        buf.pop();
    }
    if buf.len() > MAX_FRAME_BYTES {
        return Err(FrameError::TooLarge {
            limit: MAX_FRAME_BYTES,
        });
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }

    let message = serde_json::from_slice(&buf)?;
    Ok(Some(message))
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;
    use crate::message::{
        OpenTarget, ProjectInfo, Request, Response, ServerStatus, TerminalColor, TerminalInfo,
        TerminalLine, TerminalSnapshot, TerminalSpan,
    };

    #[test]
    fn round_trips_all_messages_and_detects_eof() {
        let project = ProjectInfo {
            id: "p1".into(),
            name: "bare".into(),
            root_path: "/Users/dev/bare".into(),
            active_terminal_id: Some("t1".into()),
            terminal_count: 1,
        };
        let terminal = TerminalInfo {
            id: "t1".into(),
            project_id: "p1".into(),
            title: "zsh".into(),
            cwd: "/Users/dev/bare".into(),
            cols: 80,
            rows: 24,
            alive: true,
            exit_code: None,
        };
        let snapshot = TerminalSnapshot {
            terminal_id: "t1".into(),
            cols: 80,
            rows: 24,
            seq: 7,
            cursor_row: 1,
            cursor_col: 4,
            cursor_visible: true,
            title: "zsh".into(),
            cwd: "/Users/dev/bare".into(),
            alive: false,
            exit_code: Some(0),
            scrollback_len: 120,
            scroll_offset: 3,
            application_cursor: true,
            bracketed_paste: true,
            alternate_screen: false,
            lines: vec![TerminalLine {
                wrapped: false,
                spans: vec![
                    TerminalSpan {
                        start_col: 0,
                        col_width: 2,
                        text: "$ ".into(),
                        fg: TerminalColor::Default,
                        bg: TerminalColor::Default,
                        bold: true,
                        italic: false,
                        underline: false,
                        inverse: false,
                    },
                    TerminalSpan {
                        start_col: 2,
                        col_width: 2,
                        text: "ls".into(),
                        fg: TerminalColor::Indexed { index: 10 },
                        bg: TerminalColor::Rgb {
                            r: 20,
                            g: 30,
                            b: 40,
                        },
                        bold: false,
                        italic: true,
                        underline: true,
                        inverse: true,
                    },
                ],
            }],
        };

        let requests = [
            Request::Ping,
            Request::Status,
            Request::Shutdown,
            Request::ListProjects,
            Request::OpenProject {
                root_path: "/Users/dev/bare".into(),
            },
            Request::CloseProject {
                project_id: "p1".into(),
                kill_terminals: true,
            },
            Request::CreateTerminal {
                project_id: "p1".into(),
                cols: 100,
                rows: 30,
                cwd: Some("/Users/dev/bare/crates".into()),
            },
            Request::ListTerminals {
                project_id: "p1".into(),
            },
            Request::KillTerminal {
                terminal_id: "t1".into(),
            },
            Request::ClearTerminal {
                terminal_id: "t1".into(),
            },
            Request::SetActiveTerminal {
                project_id: "p1".into(),
                terminal_id: "t1".into(),
            },
            Request::TerminalInput {
                terminal_id: "t1".into(),
                data: "echo hi\n".into(),
            },
            Request::TerminalResize {
                terminal_id: "t1".into(),
                cols: 120,
                rows: 40,
            },
            Request::TerminalSnapshot {
                terminal_id: "t1".into(),
                scroll_offset: 5,
                since_seq: Some(6),
            },
            Request::SubscribeTerminal {
                terminal_id: "t1".into(),
                scroll_offset: 0,
            },
            Request::HandoffOpen {
                target: OpenTarget {
                    project_root: "/Users/dev/bare".into(),
                    file_path: Some("/Users/dev/bare/src/main.rs".into()),
                    line: Some(12),
                    col: Some(4),
                },
            },
            Request::SubscribeGuiEvents,
        ];
        let mut req_buf = Vec::new();
        for req in &requests {
            write_frame(&mut req_buf, req).expect("write request");
        }
        let mut cursor = Cursor::new(req_buf);
        for expected in &requests {
            let decoded: Option<Request> = read_frame(&mut cursor).expect("read request");
            assert_eq!(decoded.as_ref(), Some(expected));
        }
        assert_eq!(
            read_frame::<_, Request>(&mut cursor).expect("read eof"),
            None
        );

        let responses = [
            Response::Pong,
            Response::Status(ServerStatus {
                version: "0.1.0".into(),
                pid: 42,
                uptime_ms: 1234,
                socket_path: "/tmp/bare-501/server.sock".into(),
                project_count: 1,
                terminal_count: 3,
                protocol_version: 1,
                binary_fingerprint: Some("10:abc".into()),
                executable_path: Some("/Applications/Bare.app/Contents/MacOS/bare-server".into()),
                binary_mtime_ms: Some(1_700_000_000_000),
            }),
            Response::ShuttingDown,
            Response::Projects {
                projects: vec![project.clone()],
            },
            Response::Project(project),
            Response::Terminals {
                terminals: vec![terminal.clone()],
            },
            Response::Terminal(terminal),
            Response::TerminalSnapshot(snapshot),
            Response::SnapshotUnchanged {
                terminal_id: "t1".into(),
                seq: 7,
            },
            Response::HandoffAccepted {
                gui_connected: true,
            },
            Response::OpenTarget(OpenTarget {
                project_root: "/Users/dev/bare".into(),
                file_path: Some("/Users/dev/bare/src/main.rs".into()),
                line: Some(12),
                col: Some(4),
            }),
            Response::Ok,
            Response::Error {
                message: "boom".into(),
            },
        ];
        let mut resp_buf = Vec::new();
        for resp in &responses {
            write_frame(&mut resp_buf, resp).expect("write response");
        }
        let mut cursor = Cursor::new(resp_buf);
        for expected in &responses {
            let decoded: Option<Response> = read_frame(&mut cursor).expect("read response");
            assert_eq!(decoded.as_ref(), Some(expected));
        }
        assert_eq!(
            read_frame::<_, Response>(&mut cursor).expect("read eof"),
            None
        );
    }

    #[test]
    fn defaults_optional_snapshot_and_create_fields() {
        let create: Request =
            serde_json::from_str(r#"{"type":"create_terminal","project_id":"p1","cols":80,"rows":24}"#)
                .expect("decode create_terminal without cwd");
        assert_eq!(
            create,
            Request::CreateTerminal {
                project_id: "p1".into(),
                cols: 80,
                rows: 24,
                cwd: None,
            }
        );

        let snap: Request =
            serde_json::from_str(r#"{"type":"terminal_snapshot","terminal_id":"t1"}"#)
                .expect("decode terminal_snapshot with defaults");
        assert_eq!(
            snap,
            Request::TerminalSnapshot {
                terminal_id: "t1".into(),
                scroll_offset: 0,
                since_seq: None,
            }
        );

        let sub: Request =
            serde_json::from_str(r#"{"type":"subscribe_terminal","terminal_id":"t1"}"#)
                .expect("decode subscribe_terminal with defaults");
        assert_eq!(
            sub,
            Request::SubscribeTerminal {
                terminal_id: "t1".into(),
                scroll_offset: 0,
            }
        );
    }

    #[test]
    fn rejects_oversized_frame() {
        let oversized = vec![b'a'; MAX_FRAME_BYTES + 2];
        let mut cursor = Cursor::new(oversized);
        let err = read_frame::<_, Request>(&mut cursor).expect_err("expected size error");
        assert!(matches!(err, FrameError::TooLarge { .. }));
    }
}
