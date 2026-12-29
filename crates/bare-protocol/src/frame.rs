use std::io::{self, BufRead, Read, Write};

use serde::Serialize;
use serde::de::DeserializeOwned;
use thiserror::Error;

/// Hard upper bound on a single NDJSON message to prevent unbounded allocation.
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;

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

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;
    use crate::message::{Request, Response, ServerStatus};

    #[test]
    fn round_trips_all_messages_and_detects_eof() {
        let requests = [Request::Ping, Request::Status, Request::Shutdown];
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
            }),
            Response::ShuttingDown,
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
    fn rejects_oversized_frame() {
        let oversized = vec![b'a'; MAX_FRAME_BYTES + 2];
        let mut cursor = Cursor::new(oversized);
        let err = read_frame::<_, Request>(&mut cursor).expect_err("expected size error");
        assert!(matches!(err, FrameError::TooLarge { .. }));
    }
}
