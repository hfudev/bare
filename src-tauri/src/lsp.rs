//! Minimalist Rust LSP navigation client (`definition`, `implementation`, `references`, `callHierarchy`) over stdio JSON-RPC.

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, VecDeque};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};

use crate::plugins::{LspPlugin, resolve_lsp_command, resolve_workspace_root};

const INIT_TIMEOUT: Duration = Duration::from_secs(15);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const CONSECUTIVE_TIMEOUTS_BEFORE_RESTART: usize = 2;
const MAX_DIAGNOSTICS_PER_FILE: usize = 200;
const MAX_STDERR_LINES: usize = 8;
const MAX_STDERR_LINE_CHARS: usize = 240;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LspDiagnostic {
    pub start_line: usize,
    pub start_col: usize,
    pub end_line: usize,
    pub end_col: usize,
    pub severity: u8,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LspDiagnosticsPayload {
    pub path: String,
    pub diagnostics: Vec<LspDiagnostic>,
}

pub type DiagnosticsSink = Arc<dyn Fn(LspDiagnosticsPayload) + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LspLocation {
    pub path: String,
    pub line: usize,
    pub col: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LspCallItem {
    pub name: String,
    pub detail: Option<String>,
    pub path: String,
    pub line: usize,
    pub col: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LspCallHierarchy {
    pub symbol: LspCallItem,
    pub callers: Vec<LspCallItem>,
    pub callees: Vec<LspCallItem>,
}

/// Percent-encodes a filesystem path into an RFC 8089 `file://` URI.
pub fn path_to_file_uri(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let with_slash = if raw.starts_with('/') {
        raw
    } else {
        format!("/{raw}")
    };

    let mut encoded = String::with_capacity(with_slash.len() + 16);
    encoded.push_str("file://");
    for byte in with_slash.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~' | b'/' | b':') {
            encoded.push(char::from(byte));
        } else {
            encoded.push('%');
            encoded.push(hex_upper(byte >> 4));
            encoded.push(hex_upper(byte & 0x0f));
        }
    }
    encoded
}

fn hex_upper(nibble: u8) -> char {
    match nibble {
        0..=9 => char::from(b'0' + nibble),
        10..=15 => char::from(b'A' + (nibble - 10)),
        _ => unreachable!(),
    }
}

/// Decodes a `file://` URI back into a local filesystem path.
pub fn file_uri_to_path(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let path_start = rest.find('/')?;
    let raw_path = &rest[path_start..];
    let decoded = percent_decode(raw_path)?;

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

    Some(PathBuf::from(decoded))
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
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

enum RequestError {
    Transport(String),
    Timeout(String),
    Protocol(String),
}

impl RequestError {
    fn into_message(self) -> String {
        match self {
            Self::Transport(msg) | Self::Timeout(msg) | Self::Protocol(msg) => msg,
        }
    }
}

struct DocState {
    version: i64,
    content_hash: u64,
    content_len: usize,
}

fn content_hash(text: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{truncated}...")
    } else {
        truncated
    }
}

fn format_stderr_tail(stderr_tail: &Arc<Mutex<VecDeque<String>>>) -> Option<String> {
    let lines: Vec<String> = lock_unpoisoned(stderr_tail).iter().cloned().collect();
    (!lines.is_empty()).then(|| lines.join(" | "))
}

fn transport_closed_message(stderr_tail: &Arc<Mutex<VecDeque<String>>>) -> String {
    match format_stderr_tail(stderr_tail) {
        Some(tail) => format!("LSP server closed unexpectedly: {tail}"),
        None => "LSP server closed unexpectedly".into(),
    }
}

fn drain_pending(pending: &PendingMap, stderr_tail: &Arc<Mutex<VecDeque<String>>>) {
    let mut map = lock_unpoisoned(pending);
    if map.is_empty() {
        return;
    }
    let msg = transport_closed_message(stderr_tail);
    for (_, tx) in map.drain() {
        let _ = tx.send(Err(RequestError::Transport(msg.clone())));
    }
}

fn venv_bin_dir(venv_root: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        venv_root.join("Scripts")
    }
    #[cfg(not(windows))]
    {
        venv_root.join("bin")
    }
}

fn build_lsp_path_prefixes(plugin: &LspPlugin, workspace_root: &Path, bin: &Path) -> Vec<PathBuf> {
    let mut prefix_dirs = Vec::new();
    for venv_dir in &plugin.venv_dirs {
        let candidate = venv_bin_dir(&workspace_root.join(venv_dir));
        if candidate.is_dir() {
            prefix_dirs.push(candidate);
        }
    }
    if let Some(active_venv) = std::env::var_os("VIRTUAL_ENV")
        && !active_venv.is_empty()
    {
        let candidate = venv_bin_dir(Path::new(&active_venv));
        if candidate.is_dir() {
            prefix_dirs.push(candidate);
        }
    }
    if let Some(parent) = bin.parent()
        && !parent.as_os_str().is_empty()
    {
        prefix_dirs.push(parent.to_path_buf());
    }
    prefix_dirs
}

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, RequestError>>>>>;

struct LspClient {
    writer_tx: mpsc::UnboundedSender<Value>,
    pending: PendingMap,
    next_id: AtomicU64,
    doc_states: Mutex<HashMap<String, DocState>>,
    alive: Arc<AtomicBool>,
    consecutive_timeouts: AtomicUsize,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    last_server_error: Arc<Mutex<Option<String>>>,
    kill_tx: Mutex<Option<oneshot::Sender<()>>>,
}

impl LspClient {
    async fn spawn(
        plugin: &LspPlugin,
        workspace_root: &Path,
        diagnostics_sink: Option<DiagnosticsSink>,
    ) -> Result<Arc<Self>, String> {
        let bin = resolve_lsp_command(plugin, workspace_root);
        let prefix_dirs = build_lsp_path_prefixes(plugin, workspace_root, &bin);
        let mut cmd = Command::new(&bin);
        cmd.args(&plugin.args)
            .current_dir(workspace_root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .env("PATH", bare_protocol::plugins::augmented_path(&prefix_dirs));

        for (key, value) in &plugin.env {
            cmd.env(key, value);
        }

        let mut child = cmd
            .spawn()
            .map_err(|err| format!("failed to spawn LSP '{}': {err}", bin.display()))?;

        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "missing LSP stdin pipe".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "missing LSP stdout pipe".to_string())?;
        let stderr = child.stderr.take();

        let (writer_tx, mut writer_rx) = mpsc::unbounded_channel::<Value>();
        let (kill_tx, mut kill_rx) = oneshot::channel::<()>();
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));
        let stderr_tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let last_server_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

        if let Some(stderr_pipe) = stderr {
            let tail = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr_pipe);
                let mut line = String::new();
                while let Ok(bytes) = reader.read_line(&mut line).await {
                    if bytes == 0 {
                        break;
                    }
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        let clipped = truncate_chars(trimmed, MAX_STDERR_LINE_CHARS);
                        let mut guard = lock_unpoisoned(&tail);
                        if guard.len() >= MAX_STDERR_LINES {
                            guard.pop_front();
                        }
                        guard.push_back(clipped);
                    }
                    line.clear();
                }
            });
        }

        let pending_writer = Arc::clone(&pending);
        let alive_writer = Arc::clone(&alive);
        let stderr_writer = Arc::clone(&stderr_tail);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut kill_rx => break,
                    maybe_msg = writer_rx.recv() => {
                        let Some(msg) = maybe_msg else {
                            break;
                        };
                        let Ok(body) = serde_json::to_vec(&msg) else {
                            continue;
                        };
                        let header = format!("Content-Length: {}\r\n\r\n", body.len());
                        if stdin.write_all(header.as_bytes()).await.is_err()
                            || stdin.write_all(&body).await.is_err()
                            || stdin.flush().await.is_err()
                        {
                            break;
                        }
                    }
                }
            }
            alive_writer.store(false, Ordering::Release);
            drop(stdin);
            let _ = child.kill().await;
            let _ = child.wait().await;
            if !lock_unpoisoned(&pending_writer).is_empty() {
                tokio::time::sleep(Duration::from_millis(25)).await;
                drain_pending(&pending_writer, &stderr_writer);
            }
        });

        let pending_reader = Arc::clone(&pending);
        let alive_reader = Arc::clone(&alive);
        let stderr_reader = Arc::clone(&stderr_tail);
        let error_reader = Arc::clone(&last_server_error);
        // Use a weak sender so the reader task cannot form a strong cycle keeping writer_task alive.
        let writer_reply = writer_tx.downgrade();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            while let Ok(Some(msg)) = read_lsp_frame(&mut reader).await {
                let has_id = msg.get("id").is_some();
                let method = msg.get("method").and_then(|v| v.as_str());

                if has_id && method.is_none() {
                    if let Some(id) = msg.get("id").and_then(|v| v.as_u64())
                        && let Some(tx) = lock_unpoisoned(&pending_reader).remove(&id)
                    {
                        if let Some(err) = msg.get("error") {
                            let message = err
                                .get("message")
                                .and_then(|m| m.as_str())
                                .unwrap_or("LSP error")
                                .to_string();
                            let _ = tx.send(Err(RequestError::Protocol(message)));
                        } else {
                            let result = msg.get("result").cloned().unwrap_or(Value::Null);
                            let _ = tx.send(Ok(result));
                        }
                    }
                    continue;
                }

                if !has_id && method == Some("textDocument/publishDiagnostics") {
                    if let Some(ref sink) = diagnostics_sink
                        && let Some(params) = msg.get("params")
                        && let Some(payload) = parse_publish_diagnostics(params)
                    {
                        sink(payload);
                    }
                    continue;
                }

                if !has_id && method == Some("window/showMessage") {
                    if let Some(params) = msg.get("params")
                        && params.get("type").and_then(|v| v.as_u64()) == Some(1)
                        && let Some(message) = params.get("message").and_then(|v| v.as_str())
                    {
                        let trimmed = message.trim();
                        if !trimmed.is_empty() {
                            *lock_unpoisoned(&error_reader) =
                                Some(truncate_chars(trimmed, MAX_STDERR_LINE_CHARS));
                        }
                    }
                    continue;
                }

                if has_id && let Some(req_method) = method {
                    let result = match req_method {
                        "workspace/configuration" => {
                            let count = msg
                                .get("params")
                                .and_then(|p| p.get("items"))
                                .and_then(|i| i.as_array())
                                .map(|a| a.len())
                                .unwrap_or(0);
                            Value::Array(vec![Value::Null; count])
                        }
                        _ => Value::Null,
                    };
                    if let Some(tx) = writer_reply.upgrade() {
                        let _ = tx.send(json!({
                            "jsonrpc": "2.0",
                            "id": msg.get("id").cloned().unwrap_or(Value::Null),
                            "result": result,
                        }));
                    }
                }
            }

            alive_reader.store(false, Ordering::Release);
            tokio::time::sleep(Duration::from_millis(25)).await;
            drain_pending(&pending_reader, &stderr_reader);
        });

        let client = Arc::new(Self {
            writer_tx,
            pending,
            next_id: AtomicU64::new(1),
            doc_states: Mutex::new(HashMap::new()),
            alive,
            consecutive_timeouts: AtomicUsize::new(0),
            stderr_tail,
            last_server_error,
            kill_tx: Mutex::new(Some(kill_tx)),
        });

        let root_uri = path_to_file_uri(workspace_root);
        let workspace_name = workspace_root
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or("workspace");
        let init_params = json!({
            "processId": std::process::id(),
            "rootUri": root_uri,
            "workspaceFolders": [{
                "uri": root_uri,
                "name": workspace_name,
            }],
            "capabilities": {
                "textDocument": {
                    "synchronization": { "didSave": true },
                    "definition": {},
                    "implementation": {},
                    "references": {},
                    "callHierarchy": {},
                    "publishDiagnostics": {}
                },
                "workspace": {
                    "configuration": true,
                    "workspaceFolders": true
                }
            },
            "initializationOptions": plugin.initialization_options.clone().unwrap_or(Value::Null),
        });

        if let Err(err) = client.request("initialize", init_params, INIT_TIMEOUT).await {
            client.terminate();
            return Err(err.into_message());
        }
        client.notify("initialized", json!({}));
        Ok(client)
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire) && !self.writer_tx.is_closed()
    }

    fn terminate(&self) {
        self.alive.store(false, Ordering::Release);
        if let Some(tx) = lock_unpoisoned(&self.kill_tx).take() {
            let _ = tx.send(());
        }
    }

    fn record_timeout(&self) -> usize {
        self.consecutive_timeouts.fetch_add(1, Ordering::AcqRel) + 1
    }

    fn reset_timeouts(&self) {
        self.consecutive_timeouts.store(0, Ordering::Release);
    }

    fn server_error_hint(&self) -> Option<String> {
        lock_unpoisoned(&self.last_server_error).clone()
    }

    fn notify(&self, method: &str, params: Value) {
        let _ = self.writer_tx.send(json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }));
    }

    async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, RequestError> {
        if !self.is_alive() {
            return Err(RequestError::Transport(transport_closed_message(
                &self.stderr_tail,
            )));
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        lock_unpoisoned(&self.pending).insert(id, tx);

        if self
            .writer_tx
            .send(json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params,
            }))
            .is_err()
        {
            lock_unpoisoned(&self.pending).remove(&id);
            return Err(RequestError::Transport(transport_closed_message(
                &self.stderr_tail,
            )));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(RequestError::Transport(transport_closed_message(
                &self.stderr_tail,
            ))),
            Err(_) => {
                lock_unpoisoned(&self.pending).remove(&id);
                Err(RequestError::Timeout(format!(
                    "LSP '{method}' timed out after {}ms",
                    timeout.as_millis()
                )))
            }
        }
    }

    fn sync_doc(&self, uri: &str, language: &str, text: &str, force_change: bool) {
        let hash = content_hash(text);
        let len = text.len();
        let next_version = {
            let mut states = lock_unpoisoned(&self.doc_states);
            if let Some(state) = states.get_mut(uri) {
                if !force_change && state.content_hash == hash && state.content_len == len {
                    return;
                }
                state.version += 1;
                state.content_hash = hash;
                state.content_len = len;
                Some(state.version)
            } else {
                states.insert(
                    uri.to_string(),
                    DocState {
                        version: 1,
                        content_hash: hash,
                        content_len: len,
                    },
                );
                None
            }
        };

        if let Some(version) = next_version {
            self.notify(
                "textDocument/didChange",
                json!({
                    "textDocument": { "uri": uri, "version": version },
                    "contentChanges": [{ "text": text }],
                }),
            );
        } else {
            self.notify(
                "textDocument/didOpen",
                json!({
                    "textDocument": {
                        "uri": uri,
                        "languageId": language,
                        "version": 1,
                        "text": text,
                    }
                }),
            );
        }
    }

    fn did_save(&self, uri: &str, text: &str) {
        self.notify(
            "textDocument/didSave",
            json!({
                "textDocument": { "uri": uri },
                "text": text,
            }),
        );
    }

    fn did_close(&self, uri: &str) {
        if lock_unpoisoned(&self.doc_states).remove(uri).is_some() {
            self.notify(
                "textDocument/didClose",
                json!({
                    "textDocument": { "uri": uri },
                }),
            );
        }
    }

    async fn shutdown(&self) {
        if self.is_alive() {
            let _ = self
                .request("shutdown", Value::Null, Duration::from_secs(2))
                .await;
            self.notify("exit", Value::Null);
        }
        self.terminate();
    }
}

async fn read_lsp_frame<R: AsyncBufReadExt + Unpin>(reader: &mut R) -> Result<Option<Value>, String> {
    let mut content_length: Option<usize> = None;
    let mut header = String::new();

    loop {
        header.clear();
        let bytes = reader
            .read_line(&mut header)
            .await
            .map_err(|err| format!("LSP read error: {err}"))?;
        if bytes == 0 {
            return Ok(None);
        }
        let line = header.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            break;
        }
        if let Some((name, val)) = line.split_once(':')
            && name.eq_ignore_ascii_case("Content-Length")
            && let Ok(len) = val.trim().parse::<usize>()
        {
            content_length = Some(len);
        }
    }

    let len = content_length.ok_or_else(|| "missing Content-Length header".to_string())?;
    let mut body = vec![0u8; len];
    reader
        .read_exact(&mut body)
        .await
        .map_err(|err| format!("LSP body read error: {err}"))?;
    let parsed =
        serde_json::from_slice::<Value>(&body).map_err(|err| format!("invalid LSP JSON: {err}"))?;
    Ok(Some(parsed))
}

fn parse_pos_1based(pos: &Value) -> (usize, usize) {
    let line = pos.get("line").and_then(|v| v.as_u64()).unwrap_or(0) as usize + 1;
    let col = pos.get("character").and_then(|v| v.as_u64()).unwrap_or(0) as usize + 1;
    (line, col)
}

fn parse_publish_diagnostics(params: &Value) -> Option<LspDiagnosticsPayload> {
    let uri = params.get("uri").and_then(|v| v.as_str())?;
    let path = file_uri_to_path(uri)?.display().to_string();
    let diagnostics = params
        .get("diagnostics")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .take(MAX_DIAGNOSTICS_PER_FILE)
                .filter_map(|item| {
                    let range = item.get("range")?;
                    let (start_line, start_col) = parse_pos_1based(range.get("start")?);
                    let (end_line, end_col) = parse_pos_1based(range.get("end")?);
                    let severity = item
                        .get("severity")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(1)
                        .clamp(1, 4) as u8;
                    let message = item
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    Some(LspDiagnostic {
                        start_line,
                        start_col,
                        end_line,
                        end_col,
                        severity,
                        message,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(LspDiagnosticsPayload { path, diagnostics })
}

fn parse_single_location(target: &Value) -> Option<LspLocation> {
    let uri = target
        .get("uri")
        .or_else(|| target.get("targetUri"))
        .and_then(|v| v.as_str())?;
    let range = target
        .get("targetSelectionRange")
        .or_else(|| target.get("range"))
        .or_else(|| target.get("targetRange"))?;
    let (line, col) = parse_pos_1based(range.get("start")?);
    let path = file_uri_to_path(uri)?.display().to_string();
    Some(LspLocation { path, line, col })
}

fn parse_locations(value: Value) -> Vec<LspLocation> {
    let mut locations = Vec::new();
    let push_unique = |out: &mut Vec<LspLocation>, item: &Value| {
        if let Some(loc) = parse_single_location(item)
            && !out.contains(&loc)
        {
            out.push(loc);
        }
    };

    if let Some(arr) = value.as_array() {
        for item in arr {
            push_unique(&mut locations, item);
        }
    } else if value.is_object() {
        push_unique(&mut locations, &value);
    }

    locations
}

fn parse_call_item(item: &Value, override_pos: Option<&Value>) -> Option<LspCallItem> {
    let name = item.get("name").and_then(|v| v.as_str())?.to_string();
    let detail = item
        .get("detail")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .filter(|s| !s.is_empty());
    let uri = item.get("uri").and_then(|v| v.as_str())?;
    let path = file_uri_to_path(uri)?.display().to_string();
    let pos = override_pos.or_else(|| {
        item.get("selectionRange")
            .or_else(|| item.get("range"))
            .and_then(|r| r.get("start"))
    })?;
    let (line, col) = parse_pos_1based(pos);
    Some(LspCallItem {
        name,
        detail,
        path,
        line,
        col,
    })
}

fn parse_incoming_calls(value: Value) -> Vec<LspCallItem> {
    let Some(arr) = value.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|entry| {
            let from = entry.get("from")?;
            let call_site = entry
                .get("fromRanges")
                .and_then(|v| v.as_array())
                .and_then(|ranges| ranges.first())
                .and_then(|range| range.get("start"));
            parse_call_item(from, call_site)
        })
        .collect()
}

fn parse_outgoing_calls(value: Value) -> Vec<LspCallItem> {
    let Some(arr) = value.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|entry| parse_call_item(entry.get("to")?, None))
        .collect()
}

type ClientKey = (String, PathBuf);

/// Borrowed document metadata passed to [`LspManager`] operations.
pub struct DocContext<'a> {
    pub path: &'a str,
    pub language: &'a str,
    pub content: &'a str,
    pub project_root: Option<&'a str>,
}

/// Manages active LSP server processes keyed by `(plugin_id, workspace_root)`.
pub struct LspManager {
    clients: Mutex<HashMap<ClientKey, Arc<LspClient>>>,
    spawning: Mutex<HashMap<ClientKey, Arc<tokio::sync::Mutex<()>>>>,
    open_docs: Mutex<HashMap<String, ClientKey>>,
    diagnostics_sink: Option<DiagnosticsSink>,
    request_timeout: Duration,
}

impl Default for LspManager {
    fn default() -> Self {
        Self::new()
    }
}

impl LspManager {
    pub fn new() -> Self {
        Self::with_diagnostics_sink(None)
    }

    pub fn with_diagnostics_sink(diagnostics_sink: Option<DiagnosticsSink>) -> Self {
        Self {
            clients: Mutex::new(HashMap::new()),
            spawning: Mutex::new(HashMap::new()),
            open_docs: Mutex::new(HashMap::new()),
            diagnostics_sink,
            request_timeout: REQUEST_TIMEOUT,
        }
    }

    #[cfg(test)]
    fn with_request_timeout(request_timeout: Duration) -> Self {
        Self {
            request_timeout,
            ..Self::new()
        }
    }

    async fn get_or_spawn(
        &self,
        plugin: &LspPlugin,
        file_path: &Path,
        project_root: Option<&Path>,
    ) -> Result<(ClientKey, Arc<LspClient>), String> {
        let workspace_root = resolve_workspace_root(plugin, file_path, project_root);
        let key = (plugin.id.clone(), workspace_root.clone());

        if let Some(existing) = lock_unpoisoned(&self.clients).get(&key).cloned()
            && existing.is_alive()
        {
            return Ok((key, existing));
        }

        let spawn_lock = {
            let mut locks = lock_unpoisoned(&self.spawning);
            Arc::clone(
                locks
                    .entry(key.clone())
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
            )
        };
        let _guard = spawn_lock.lock().await;

        let dead_client = {
            let mut clients = lock_unpoisoned(&self.clients);
            if let Some(existing) = clients.get(&key) {
                if existing.is_alive() {
                    return Ok((key, Arc::clone(existing)));
                }
                clients.remove(&key)
            } else {
                None
            }
        };
        if let Some(dead) = dead_client {
            dead.terminate();
        }

        let client =
            LspClient::spawn(plugin, &workspace_root, self.diagnostics_sink.clone()).await?;
        lock_unpoisoned(&self.clients).insert(key.clone(), Arc::clone(&client));
        Ok((key, client))
    }

    fn evict_client(&self, key: &ClientKey, failed: &Arc<LspClient>) {
        let removed = {
            let mut clients = lock_unpoisoned(&self.clients);
            if clients.get(key).is_some_and(|cur| Arc::ptr_eq(cur, failed)) {
                clients.remove(key)
            } else {
                None
            }
        };
        if removed.is_some() {
            failed.terminate();
        }
    }

    async fn prepare_doc_keyed(
        &self,
        plugin: &LspPlugin,
        doc: &DocContext<'_>,
        force_change: bool,
    ) -> Result<(ClientKey, Arc<LspClient>, String), String> {
        let file_path = Path::new(doc.path);
        let (key, client) = self
            .get_or_spawn(plugin, file_path, doc.project_root.map(Path::new))
            .await?;
        let uri = path_to_file_uri(file_path);
        client.sync_doc(&uri, doc.language, doc.content, force_change);
        lock_unpoisoned(&self.open_docs).insert(doc.path.to_string(), key.clone());
        Ok((key, client, uri))
    }

    async fn request_with_recovery(
        &self,
        plugin: &LspPlugin,
        doc: &DocContext<'_>,
        method: &str,
        params: Value,
    ) -> Result<(ClientKey, Arc<LspClient>, Value), String> {
        for attempt in 0..2 {
            let (key, client, uri) = self.prepare_doc_keyed(plugin, doc, false).await?;
            let mut req_params = params.clone();
            if let Some(obj) = req_params.as_object_mut() {
                obj.insert("textDocument".into(), json!({ "uri": uri }));
            }

            match client
                .request(method, req_params, self.request_timeout)
                .await
            {
                Ok(value) => {
                    client.reset_timeouts();
                    return Ok((key, client, value));
                }
                Err(RequestError::Transport(msg)) => {
                    self.evict_client(&key, &client);
                    if attempt == 0 {
                        continue;
                    }
                    return Err(msg);
                }
                Err(RequestError::Timeout(msg)) => {
                    if client.record_timeout() >= CONSECUTIVE_TIMEOUTS_BEFORE_RESTART {
                        self.evict_client(&key, &client);
                    }
                    return Err(msg);
                }
                Err(RequestError::Protocol(msg)) => {
                    client.reset_timeouts();
                    if let Some(hint) = client.server_error_hint()
                        && !msg.contains(&hint)
                    {
                        return Err(format!("{msg} ({hint})"));
                    }
                    return Err(msg);
                }
            }
        }
        Err("LSP request failed after retry".into())
    }

    async fn position_request(
        &self,
        plugin: &LspPlugin,
        doc: &DocContext<'_>,
        method: &str,
        line: u32,
        col: u32,
    ) -> Result<Value, String> {
        let (_, _, value) = self
            .request_with_recovery(
                plugin,
                doc,
                method,
                json!({
                    "position": { "line": line, "character": col },
                }),
            )
            .await?;
        Ok(value)
    }

    pub async fn did_open(&self, plugin: &LspPlugin, doc: &DocContext<'_>) -> Result<(), String> {
        let _ = self.prepare_doc_keyed(plugin, doc, false).await?;
        Ok(())
    }

    pub async fn did_change(&self, plugin: &LspPlugin, doc: &DocContext<'_>) -> Result<(), String> {
        let _ = self.prepare_doc_keyed(plugin, doc, true).await?;
        Ok(())
    }

    pub fn did_save(&self, path: &str, content: &str) {
        let Some(key) = lock_unpoisoned(&self.open_docs).get(path).cloned() else {
            return;
        };
        if let Some(client) = lock_unpoisoned(&self.clients).get(&key).cloned() {
            client.did_save(&path_to_file_uri(Path::new(path)), content);
        }
    }

    pub fn did_close(&self, path: &str) {
        let Some(key) = lock_unpoisoned(&self.open_docs).remove(path) else {
            return;
        };
        if let Some(client) = lock_unpoisoned(&self.clients).get(&key).cloned() {
            client.did_close(&path_to_file_uri(Path::new(path)));
        }
    }

    pub async fn goto_definition(
        &self,
        plugin: &LspPlugin,
        doc: &DocContext<'_>,
        line: u32,
        col: u32,
    ) -> Result<Vec<LspLocation>, String> {
        let result = self
            .position_request(plugin, doc, "textDocument/definition", line, col)
            .await?;
        Ok(parse_locations(result))
    }

    pub async fn goto_implementation(
        &self,
        plugin: &LspPlugin,
        doc: &DocContext<'_>,
        line: u32,
        col: u32,
    ) -> Result<Vec<LspLocation>, String> {
        let result = self
            .position_request(plugin, doc, "textDocument/implementation", line, col)
            .await?;
        Ok(parse_locations(result))
    }

    pub async fn find_references(
        &self,
        plugin: &LspPlugin,
        doc: &DocContext<'_>,
        line: u32,
        col: u32,
    ) -> Result<Vec<LspLocation>, String> {
        let (_, _, result) = self
            .request_with_recovery(
                plugin,
                doc,
                "textDocument/references",
                json!({
                    "position": { "line": line, "character": col },
                    "context": { "includeDeclaration": true },
                }),
            )
            .await?;
        Ok(parse_locations(result))
    }

    pub async fn call_hierarchy(
        &self,
        plugin: &LspPlugin,
        doc: &DocContext<'_>,
        line: u32,
        col: u32,
    ) -> Result<Option<LspCallHierarchy>, String> {
        let (key, client, prepared) = self
            .request_with_recovery(
                plugin,
                doc,
                "textDocument/prepareCallHierarchy",
                json!({
                    "position": { "line": line, "character": col },
                }),
            )
            .await?;

        let raw_item = if let Some(arr) = prepared.as_array() {
            arr.first().cloned()
        } else if prepared.is_object() {
            Some(prepared)
        } else {
            None
        };
        let Some(raw_item) = raw_item else {
            return Ok(None);
        };
        let Some(symbol) = parse_call_item(&raw_item, None) else {
            return Ok(None);
        };

        let incoming_fut = client.request(
            "callHierarchy/incomingCalls",
            json!({ "item": raw_item }),
            self.request_timeout,
        );
        let outgoing_fut = client.request(
            "callHierarchy/outgoingCalls",
            json!({ "item": raw_item }),
            self.request_timeout,
        );
        let (incoming_res, outgoing_res) = tokio::join!(incoming_fut, outgoing_fut);

        if matches!(incoming_res, Err(RequestError::Transport(_)))
            || matches!(outgoing_res, Err(RequestError::Transport(_)))
        {
            self.evict_client(&key, &client);
        }

        let callers = incoming_res.map(parse_incoming_calls).unwrap_or_default();
        let callees = outgoing_res.map(parse_outgoing_calls).unwrap_or_default();
        Ok(Some(LspCallHierarchy {
            symbol,
            callers,
            callees,
        }))
    }

    pub async fn shutdown_all(&self) {
        let clients: Vec<Arc<LspClient>> = lock_unpoisoned(&self.clients)
            .drain()
            .map(|(_, client)| client)
            .collect();
        lock_unpoisoned(&self.open_docs).clear();
        for client in clients {
            client.shutdown().await;
        }
    }
}

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poison| poison.into_inner())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;

    #[test]
    fn round_trips_file_uris_with_spaces_and_unicode() {
        let path = Path::new("/tmp/my project/café.rs");
        let uri = path_to_file_uri(path);
        assert_eq!(uri, "file:///tmp/my%20project/caf%C3%A9.rs");
        assert_eq!(file_uri_to_path(&uri).as_deref(), Some(path));
    }

    #[tokio::test]
    async fn exercises_mock_stdio_lsp_navigation() {
        let script = r#"
import json, sys

def send(obj):
    body = json.dumps(obj).encode("utf-8")
    sys.stdout.buffer.write(f"Content-Length: {len(body)}\r\n\r\n".encode("ascii") + body)
    sys.stdout.buffer.flush()

def read():
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            return None
        line = line.decode("ascii").strip()
        if not line:
            break
        k, v = line.split(":", 1)
        headers[k.strip().lower()] = v.strip()
    length = int(headers.get("content-length", "0"))
    data = sys.stdin.buffer.read(length)
    return json.loads(data.decode("utf-8"))

uri = "file:///tmp/bare-mock-lsp.txt"
item = {
    "name": "target_fn",
    "kind": 12,
    "uri": uri,
    "detail": "mod",
    "range": {"start": {"line": 1, "character": 0}, "end": {"line": 3, "character": 1}},
    "selectionRange": {"start": {"line": 1, "character": 4}, "end": {"line": 1, "character": 13}}
}

while True:
    msg = read()
    if msg is None:
        break
    method = msg.get("method")
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"capabilities": {"definitionProvider": True, "implementationProvider": True, "referencesProvider": True, "callHierarchyProvider": True}}})
    elif method == "initialized":
        send({"jsonrpc": "2.0", "method": "textDocument/publishDiagnostics", "params": {
            "uri": uri,
            "diagnostics": [
                {"range": {"start": {"line": 0, "character": 3}, "end": {"line": 0, "character": 9}}, "severity": 1, "message": "boom"}
            ]
        }})
    elif method == "textDocument/definition":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": [
            {"uri": uri, "range": {"start": {"line": 1, "character": 4}, "end": {"line": 1, "character": 9}}},
            {"uri": uri, "range": {"start": {"line": 1, "character": 4}, "end": {"line": 1, "character": 9}}},
            {"uri": uri, "range": {"start": {"line": 3, "character": 0}, "end": {"line": 3, "character": 9}}}
        ]})
    elif method == "textDocument/implementation":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": [
            {"uri": uri, "range": {"start": {"line": 4, "character": 2}, "end": {"line": 4, "character": 11}}}
        ]})
    elif method == "textDocument/references":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": [
            {"uri": uri, "range": {"start": {"line": 1, "character": 4}, "end": {"line": 1, "character": 13}}},
            {"uri": uri, "range": {"start": {"line": 6, "character": 8}, "end": {"line": 6, "character": 17}}}
        ]})
    elif method == "textDocument/prepareCallHierarchy":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": [item]})
    elif method == "callHierarchy/incomingCalls":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": [{
            "from": {
                "name": "caller_fn",
                "uri": uri,
                "range": {"start": {"line": 5, "character": 0}, "end": {"line": 8, "character": 1}},
                "selectionRange": {"start": {"line": 5, "character": 4}, "end": {"line": 5, "character": 13}}
            },
            "fromRanges": [{"start": {"line": 6, "character": 8}, "end": {"line": 6, "character": 17}}]
        }]})
    elif method == "callHierarchy/outgoingCalls":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": [{
            "to": {
                "name": "callee_fn",
                "uri": uri,
                "range": {"start": {"line": 10, "character": 0}, "end": {"line": 12, "character": 1}},
                "selectionRange": {"start": {"line": 10, "character": 4}, "end": {"line": 10, "character": 13}}
            },
            "fromRanges": [{"start": {"line": 2, "character": 4}, "end": {"line": 2, "character": 13}}]
        }]})
    elif method == "shutdown":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": None})
    elif method == "exit":
        break
"#;

        let received = Arc::new(Mutex::new(Vec::<LspDiagnosticsPayload>::new()));
        let received_sink = Arc::clone(&received);
        let manager = LspManager::with_diagnostics_sink(Some(Arc::new(move |payload| {
            lock_unpoisoned(&received_sink).push(payload);
        })));
        let plugin = LspPlugin {
            id: "mock".into(),
            name: "Mock LSP".into(),
            languages: vec!["plaintext".into()],
            extensions: vec!["txt".into()],
            command: "python3".into(),
            args: vec!["-u".into(), "-c".into(), script.into()],
            initialization_options: None,
            root_markers: vec![],
            env: BTreeMap::new(),
            venv_dirs: vec![],
            source_path: String::new(),
        };

        let doc = DocContext {
            path: "/tmp/bare-mock-lsp.txt",
            language: "plaintext",
            content: "fn target_fn() {}\n",
            project_root: Some("/tmp"),
        };

        manager.did_open(&plugin, &doc).await.expect("did_open");

        let defs = manager
            .goto_definition(&plugin, &doc, 0, 1)
            .await
            .expect("definition");
        assert_eq!(defs.len(), 2);
        assert_eq!(defs[0].line, 2);
        assert_eq!(defs[0].col, 5);
        assert_eq!(defs[1].line, 4);
        assert_eq!(defs[1].col, 1);

        let impls = manager
            .goto_implementation(&plugin, &doc, 0, 1)
            .await
            .expect("implementation");
        assert_eq!(impls.len(), 1);
        assert_eq!(impls[0].line, 5);
        assert_eq!(impls[0].col, 3);

        let refs = manager
            .find_references(&plugin, &doc, 1, 4)
            .await
            .expect("references");
        assert_eq!(refs.len(), 2);
        assert_eq!(refs[0].line, 2);
        assert_eq!(refs[0].col, 5);
        assert_eq!(refs[1].line, 7);
        assert_eq!(refs[1].col, 9);

        let hierarchy = manager
            .call_hierarchy(&plugin, &doc, 1, 4)
            .await
            .expect("call hierarchy")
            .expect("call hierarchy result");
        assert_eq!(hierarchy.symbol.name, "target_fn");
        assert_eq!(hierarchy.symbol.line, 2);
        assert_eq!(hierarchy.callers.len(), 1);
        assert_eq!(hierarchy.callers[0].name, "caller_fn");
        assert_eq!(hierarchy.callers[0].line, 7);
        assert_eq!(hierarchy.callers[0].col, 9);
        assert_eq!(hierarchy.callees.len(), 1);
        assert_eq!(hierarchy.callees[0].name, "callee_fn");
        assert_eq!(hierarchy.callees[0].line, 11);
        assert_eq!(hierarchy.callees[0].col, 5);

        let diags = lock_unpoisoned(&received).clone();
        assert_eq!(diags.len(), 1);
        assert_eq!(diags[0].path, "/tmp/bare-mock-lsp.txt");
        assert_eq!(diags[0].diagnostics.len(), 1);
        assert_eq!(diags[0].diagnostics[0].start_line, 1);
        assert_eq!(diags[0].diagnostics[0].start_col, 4);
        assert_eq!(diags[0].diagnostics[0].severity, 1);
        assert_eq!(diags[0].diagnostics[0].message, "boom");

        manager.shutdown_all().await;
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "bare-lsp-{label}-{}-{id}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn mock_plugin(id: &str, script: &str) -> LspPlugin {
        LspPlugin {
            id: id.into(),
            name: "Mock LSP".into(),
            languages: vec!["plaintext".into()],
            extensions: vec!["txt".into()],
            command: "python3".into(),
            args: vec!["-u".into(), "-c".into(), script.into()],
            initialization_options: None,
            root_markers: vec![],
            env: BTreeMap::new(),
            venv_dirs: vec![],
            source_path: String::new(),
        }
    }

    #[tokio::test]
    async fn deduplicates_concurrent_spawns_for_same_workspace() {
        let dir = TempDir::new("dedup");
        let pid_log = dir.0.join("pids.log");
        let doc_path = dir.0.join("file.txt");
        std::fs::write(&doc_path, "hello\n").expect("write file");
        let script = format!(
            r#"
import json, os, sys, time
with open({pid_log:?}, "a") as f:
    f.write(f"{{os.getpid()}}\n")
def send(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(f"Content-Length: {{len(body)}}\r\n\r\n".encode() + body)
    sys.stdout.buffer.flush()
def read():
    hdrs = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if not line: return None
        s = line.decode().strip()
        if not s: break
        k, v = s.split(":", 1)
        hdrs[k.strip().lower()] = v.strip()
    return json.loads(sys.stdin.buffer.read(int(hdrs["content-length"])).decode())
while True:
    msg = read()
    if msg is None: break
    m = msg.get("method")
    if m == "initialize":
        time.sleep(0.1)
        send({{"jsonrpc":"2.0","id":msg["id"],"result":{{"capabilities":{{"definitionProvider":True}}}}}})
    elif m == "textDocument/definition":
        send({{"jsonrpc":"2.0","id":msg["id"],"result":[{{"uri":{uri:?},"range":{{"start":{{"line":0,"character":0}},"end":{{"line":0,"character":5}}}}}}]}})
    elif m == "shutdown":
        send({{"jsonrpc":"2.0","id":msg["id"],"result":None}})
    elif m == "exit":
        break
"#,
            pid_log = pid_log.display().to_string(),
            uri = path_to_file_uri(&doc_path),
        );

        let manager = Arc::new(LspManager::new());
        let plugin = mock_plugin("dedup", &script);
        let root_str = dir.0.display().to_string();
        let file_str = doc_path.display().to_string();

        let mut tasks = Vec::new();
        for _ in 0..4 {
            let mgr = Arc::clone(&manager);
            let p = plugin.clone();
            let root = root_str.clone();
            let file = file_str.clone();
            tasks.push(tokio::spawn(async move {
                let doc = DocContext {
                    path: &file,
                    language: "plaintext",
                    content: "hello\n",
                    project_root: Some(&root),
                };
                mgr.goto_definition(&p, &doc, 0, 0).await
            }));
        }
        for task in tasks {
            let locs = task.await.expect("join").expect("definition ok");
            assert_eq!(locs.len(), 1);
        }

        let pids: Vec<&str> = std::fs::read_to_string(&pid_log)
            .expect("read pid log")
            .leak()
            .lines()
            .collect();
        assert_eq!(pids.len(), 1, "expected exactly 1 spawned LSP, got {pids:?}");
        manager.shutdown_all().await;
    }

    #[tokio::test]
    async fn recovers_automatically_after_lsp_crash_and_passes_augmented_path() {
        let dir = TempDir::new("crash-recover");
        let venv_bin = dir.0.join(".venv/bin");
        std::fs::create_dir_all(&venv_bin).expect("create venv bin");
        let count_file = dir.0.join("count.txt");
        let doc_path = dir.0.join("main.txt");
        std::fs::write(&doc_path, "fn main() {}\n").expect("write doc");
        let script = format!(
            r#"
import json, os, sys
if {venv_bin:?} not in os.environ.get("PATH", "").split(os.pathsep):
    sys.stderr.write("missing augmented venv PATH\n")
    sys.exit(2)
count_path = {count_file:?}
n = int(open(count_path).read()) if os.path.exists(count_path) else 0
open(count_path, "w").write(str(n + 1))
def send(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(f"Content-Length: {{len(body)}}\r\n\r\n".encode() + body)
    sys.stdout.buffer.flush()
def read():
    hdrs = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if not line: return None
        s = line.decode().strip()
        if not s: break
        k, v = s.split(":", 1)
        hdrs[k.strip().lower()] = v.strip()
    return json.loads(sys.stdin.buffer.read(int(hdrs["content-length"])).decode())
reqs = 0
while True:
    msg = read()
    if msg is None: break
    m = msg.get("method")
    if m == "initialize":
        send({{"jsonrpc":"2.0","id":msg["id"],"result":{{"capabilities":{{"definitionProvider":True}}}}}})
    elif m == "textDocument/definition":
        reqs += 1
        if n == 0 and reqs == 2:
            sys.exit(1)
        send({{"jsonrpc":"2.0","id":msg["id"],"result":[{{"uri":{uri:?},"range":{{"start":{{"line":0,"character":3}},"end":{{"line":0,"character":7}}}}}}]}})
    elif m == "shutdown":
        send({{"jsonrpc":"2.0","id":msg["id"],"result":None}})
    elif m == "exit":
        break
"#,
            venv_bin = venv_bin.display().to_string(),
            count_file = count_file.display().to_string(),
            uri = path_to_file_uri(&doc_path),
        );

        let mut plugin = mock_plugin("crash", &script);
        plugin.venv_dirs = vec![".venv".into()];
        let manager = LspManager::new();
        let doc = DocContext {
            path: &doc_path.display().to_string(),
            language: "plaintext",
            content: "fn main() {}\n",
            project_root: Some(&dir.0.display().to_string()),
        };

        let first = manager.goto_definition(&plugin, &doc, 0, 3).await.expect("first def");
        assert_eq!(first.len(), 1);
        let second = manager.goto_definition(&plugin, &doc, 0, 3).await.expect("recovered def");
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].line, 1);
        assert_eq!(second[0].col, 4);
        let spawns: usize = std::fs::read_to_string(&count_file)
            .expect("read count")
            .trim()
            .parse()
            .expect("parse count");
        assert_eq!(spawns, 2, "expected one automatic respawn after crash");
        manager.shutdown_all().await;
    }

    #[tokio::test]
    async fn captures_stderr_on_startup_failure() {
        let dir = TempDir::new("stderr");
        let doc_path = dir.0.join("a.txt");
        std::fs::write(&doc_path, "x\n").expect("write doc");
        let plugin = mock_plugin(
            "stderr",
            "import sys; sys.stderr.write('boom-from-stderr\\n'); sys.stderr.flush(); sys.exit(1)",
        );
        let manager = LspManager::new();
        let doc = DocContext {
            path: &doc_path.display().to_string(),
            language: "plaintext",
            content: "x\n",
            project_root: Some(&dir.0.display().to_string()),
        };

        let err = manager.did_open(&plugin, &doc).await.expect_err("expected failure");
        assert!(
            err.contains("boom-from-stderr"),
            "expected stderr detail in error, got: {err}"
        );
    }

    #[tokio::test]
    async fn evicts_hung_lsp_after_consecutive_timeouts() {
        let dir = TempDir::new("timeout-evict");
        let marker = dir.0.join("spawned.txt");
        let doc_path = dir.0.join("hang.txt");
        std::fs::write(&doc_path, "hello\n").expect("write doc");
        let script = format!(
            r#"
import json, os, sys, time
marker = {marker:?}
is_first = not os.path.exists(marker)
open(marker, "w").write("1" if is_first else "2")
def send(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(f"Content-Length: {{len(body)}}\r\n\r\n".encode() + body)
    sys.stdout.buffer.flush()
def read():
    hdrs = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if not line: return None
        s = line.decode().strip()
        if not s: break
        k, v = s.split(":", 1)
        hdrs[k.strip().lower()] = v.strip()
    return json.loads(sys.stdin.buffer.read(int(hdrs["content-length"])).decode())
while True:
    msg = read()
    if msg is None: break
    m = msg.get("method")
    if m == "initialize":
        send({{"jsonrpc":"2.0","id":msg["id"],"result":{{"capabilities":{{"definitionProvider":True}}}}}})
    elif m == "textDocument/definition":
        if is_first:
            time.sleep(5.0)
        send({{"jsonrpc":"2.0","id":msg["id"],"result":[{{"uri":{uri:?},"range":{{"start":{{"line":0,"character":0}},"end":{{"line":0,"character":5}}}}}}]}})
    elif m == "shutdown":
        send({{"jsonrpc":"2.0","id":msg["id"],"result":None}})
    elif m == "exit":
        break
"#,
            marker = marker.display().to_string(),
            uri = path_to_file_uri(&doc_path),
        );

        let manager = LspManager::with_request_timeout(Duration::from_millis(120));
        let plugin = mock_plugin("hang", &script);
        let doc = DocContext {
            path: &doc_path.display().to_string(),
            language: "plaintext",
            content: "hello\n",
            project_root: Some(&dir.0.display().to_string()),
        };

        let e1 = manager.goto_definition(&plugin, &doc, 0, 0).await.expect_err("timeout 1");
        assert!(e1.contains("timed out"), "unexpected error: {e1}");
        let e2 = manager.goto_definition(&plugin, &doc, 0, 0).await.expect_err("timeout 2");
        assert!(e2.contains("timed out"), "unexpected error: {e2}");

        let recovered = manager
            .goto_definition(&plugin, &doc, 0, 0)
            .await
            .expect("recovered after eviction");
        assert_eq!(recovered.len(), 1);
        assert_eq!(std::fs::read_to_string(&marker).expect("read marker"), "2");
        manager.shutdown_all().await;
    }
}
