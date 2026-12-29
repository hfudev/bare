//! Unified Rust LSP client speaking JSON-RPC 2.0 (`Content-Length`) over stdio.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};

use crate::plugins::{LspPlugin, resolve_lsp_command, resolve_workspace_root};

const INIT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(3);
const FORMAT_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_COMPLETION_ITEMS: usize = 100;

pub type DiagnosticsSink = Arc<dyn Fn(LspDiagnosticsEvent) + Send + Sync>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LspDiagnostic {
    pub start_line: u32,
    pub start_col: u32,
    pub end_line: u32,
    pub end_col: u32,
    pub severity: u8,
    pub message: String,
    pub source: Option<String>,
    pub code: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LspDiagnosticsEvent {
    pub path: String,
    pub uri: String,
    pub diagnostics: Vec<LspDiagnostic>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LspHover {
    pub contents: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LspCompletionItem {
    pub label: String,
    pub detail: Option<String>,
    pub documentation: Option<String>,
    pub insert_text: Option<String>,
    pub kind: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LspLocation {
    pub path: String,
    pub line: usize,
    pub col: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LspTextEdit {
    pub start_line: u32,
    pub start_char: u32,
    pub end_line: u32,
    pub end_char: u32,
    pub new_text: String,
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

/// Converts a 0-based LSP `(line, utf16_character)` position into a UTF-8 byte offset.
fn utf16_pos_to_byte(text: &str, line: u32, utf16_col: u32) -> usize {
    let mut cur_line = 0u32;
    let mut line_start = 0usize;

    for chunk in text.split_inclusive('\n') {
        if cur_line == line {
            let line_body = chunk
                .strip_suffix('\n')
                .map(|s| s.strip_suffix('\r').unwrap_or(s))
                .unwrap_or(chunk);
            return line_start + utf16_offset_to_byte(line_body, utf16_col as usize);
        }
        line_start += chunk.len();
        cur_line += 1;
    }

    if cur_line == line {
        line_start + utf16_offset_to_byte(&text[line_start..], utf16_col as usize)
    } else {
        text.len()
    }
}

fn utf16_offset_to_byte(line: &str, target_utf16: usize) -> usize {
    let mut units = 0usize;
    for (byte_idx, ch) in line.char_indices() {
        if units >= target_utf16 {
            return byte_idx;
        }
        units += ch.len_utf16();
    }
    line.len()
}

/// Applies non-overlapping LSP `TextEdit` ranges safely from end to start.
pub fn apply_lsp_text_edits(text: &str, edits: &[LspTextEdit]) -> String {
    let mut resolved: Vec<(usize, usize, &str)> = edits
        .iter()
        .map(|edit| {
            let start = utf16_pos_to_byte(text, edit.start_line, edit.start_char);
            let end = utf16_pos_to_byte(text, edit.end_line, edit.end_char).max(start);
            (start, end, edit.new_text.as_str())
        })
        .collect();

    resolved.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    let mut out = text.to_string();
    for (start, end, replacement) in resolved {
        if start <= out.len() && end <= out.len() && start <= end {
            out.replace_range(start..end, replacement);
        }
    }
    out
}

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

struct LspClient {
    writer_tx: mpsc::UnboundedSender<Value>,
    pending: PendingMap,
    next_id: AtomicU64,
    supports_formatting: bool,
    doc_versions: Mutex<HashMap<String, i64>>,
}

impl LspClient {
    async fn spawn(
        plugin: &LspPlugin,
        workspace_root: &Path,
        diagnostics_sink: Option<DiagnosticsSink>,
    ) -> Result<Arc<Self>, String> {
        let bin = resolve_lsp_command(plugin, workspace_root);
        let mut cmd = Command::new(&bin);
        cmd.args(&plugin.args)
            .current_dir(workspace_root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);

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

        let (writer_tx, mut writer_rx) = mpsc::unbounded_channel::<Value>();
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));

        // Writer task serializes JSON-RPC frames with `Content-Length` headers.
        tokio::spawn(async move {
            while let Some(msg) = writer_rx.recv().await {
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
            let _ = child.kill().await;
        });

        let pending_reader = Arc::clone(&pending);
        let writer_reply = writer_tx.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            while let Ok(Some(msg)) = read_lsp_frame(&mut reader).await {
                let has_id = msg.get("id").is_some();
                let method = msg.get("method").and_then(|v| v.as_str());

                if has_id && method.is_none() {
                    // Response to one of our outgoing requests.
                    if let Some(id) = msg.get("id").and_then(|v| v.as_u64())
                        && let Some(tx) = lock_unpoisoned(&pending_reader).remove(&id)
                    {
                        if let Some(err) = msg.get("error") {
                            let message = err
                                .get("message")
                                .and_then(|m| m.as_str())
                                .unwrap_or("LSP error")
                                .to_string();
                            let _ = tx.send(Err(message));
                        } else {
                            let result = msg.get("result").cloned().unwrap_or(Value::Null);
                            let _ = tx.send(Ok(result));
                        }
                    }
                    continue;
                }

                if has_id && let Some(req_method) = method {
                    // Answer server-initiated requests politely so real servers never stall.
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
                    let _ = writer_reply.send(json!({
                        "jsonrpc": "2.0",
                        "id": msg.get("id").cloned().unwrap_or(Value::Null),
                        "result": result,
                    }));
                    continue;
                }

                if method == Some("textDocument/publishDiagnostics")
                    && let Some(sink) = &diagnostics_sink
                    && let Some(params) = msg.get("params")
                    && let Some(uri) = params.get("uri").and_then(|u| u.as_str())
                {
                    let path = file_uri_to_path(uri)
                        .map(|p| p.display().to_string())
                        .unwrap_or_else(|| uri.to_string());
                    let diagnostics = parse_diagnostics(params.get("diagnostics"));
                    sink(LspDiagnosticsEvent {
                        path,
                        uri: uri.to_string(),
                        diagnostics,
                    });
                }
            }

            // Fail all pending callers cleanly if the LSP process exits or closes stdout.
            let mut map = lock_unpoisoned(&pending_reader);
            for (_, tx) in map.drain() {
                let _ = tx.send(Err("LSP server closed unexpectedly".into()));
            }
        });

        let mut client = Self {
            writer_tx,
            pending,
            next_id: AtomicU64::new(1),
            supports_formatting: false,
            doc_versions: Mutex::new(HashMap::new()),
        };

        let root_uri = path_to_file_uri(workspace_root);
        let init_params = json!({
            "processId": std::process::id(),
            "rootUri": root_uri,
            "capabilities": {
                "textDocument": {
                    "synchronization": { "didSave": true },
                    "completion": {
                        "completionItem": { "snippetSupport": false }
                    },
                    "hover": { "contentFormat": ["markdown", "plaintext"] },
                    "definition": {},
                    "formatting": {},
                    "publishDiagnostics": {}
                },
                "workspace": {
                    "configuration": true
                }
            },
            "initializationOptions": plugin.initialization_options.clone().unwrap_or(Value::Null),
        });

        let init_result = client.request("initialize", init_params, INIT_TIMEOUT).await?;
        let caps = init_result.get("capabilities").unwrap_or(&Value::Null);
        client.supports_formatting = match caps.get("documentFormattingProvider") {
            Some(Value::Bool(b)) => *b,
            Some(Value::Object(_)) => true,
            _ => false,
        };

        client.notify("initialized", json!({}));
        Ok(Arc::new(client))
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
    ) -> Result<Value, String> {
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
            return Err("LSP writer closed".into());
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("LSP response channel dropped".into()),
            Err(_) => {
                lock_unpoisoned(&self.pending).remove(&id);
                Err(format!("LSP '{method}' timed out after {}ms", timeout.as_millis()))
            }
        }
    }

    fn ensure_open(&self, uri: &str, language: &str, text: &str) {
        let mut versions = lock_unpoisoned(&self.doc_versions);
        if versions.contains_key(uri) {
            return;
        }
        versions.insert(uri.to_string(), 1);
        drop(versions);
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

    fn did_change(&self, uri: &str, language: &str, text: &str) {
        let version = {
            let mut versions = lock_unpoisoned(&self.doc_versions);
            if let Some(v) = versions.get_mut(uri) {
                *v += 1;
                Some(*v)
            } else {
                versions.insert(uri.to_string(), 1);
                None
            }
        };

        if let Some(version) = version {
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
        if lock_unpoisoned(&self.doc_versions).remove(uri).is_some() {
            self.notify(
                "textDocument/didClose",
                json!({
                    "textDocument": { "uri": uri },
                }),
            );
        }
    }

    async fn shutdown(&self) {
        let _ = self.request("shutdown", Value::Null, Duration::from_secs(2)).await;
        self.notify("exit", Value::Null);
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

fn parse_diagnostics(value: Option<&Value>) -> Vec<LspDiagnostic> {
    let Some(arr) = value.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let range = item.get("range")?;
            let start = range.get("start")?;
            let end = range.get("end")?;
            let message = item.get("message")?.as_str()?.to_string();
            let code = item.get("code").map(|c| match c {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                other => other.to_string(),
            });
            Some(LspDiagnostic {
                start_line: start.get("line").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                start_col: start.get("character").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                end_line: end.get("line").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                end_col: end.get("character").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                severity: item.get("severity").and_then(|v| v.as_u64()).unwrap_or(1) as u8,
                message,
                source: item
                    .get("source")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string),
                code,
            })
        })
        .collect()
}

fn parse_hover(value: Value) -> Option<LspHover> {
    let contents = value.get("contents")?;
    let text = match contents {
        Value::String(s) => s.clone(),
        Value::Object(obj) => obj
            .get("value")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        Value::Array(items) => items
            .iter()
            .filter_map(|item| match item {
                Value::String(s) => Some(s.as_str()),
                Value::Object(obj) => obj.get("value").and_then(|v| v.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n\n"),
        _ => return None,
    };
    let trimmed = text.trim().to_string();
    (!trimmed.is_empty()).then_some(LspHover { contents: trimmed })
}

fn parse_completions(value: Value) -> Vec<LspCompletionItem> {
    let items = if let Some(arr) = value.as_array() {
        arr.as_slice()
    } else if let Some(arr) = value.get("items").and_then(|v| v.as_array()) {
        arr.as_slice()
    } else {
        return Vec::new();
    };

    items
        .iter()
        .take(MAX_COMPLETION_ITEMS)
        .filter_map(|item| {
            let label = item.get("label")?.as_str()?.to_string();
            let documentation = item.get("documentation").and_then(|doc| match doc {
                Value::String(s) => Some(s.clone()),
                Value::Object(obj) => obj
                    .get("value")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string),
                _ => None,
            });
            Some(LspCompletionItem {
                label,
                detail: item
                    .get("detail")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string),
                documentation,
                insert_text: item
                    .get("insertText")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string),
                kind: item.get("kind").and_then(|v| v.as_u64()).map(|k| k as u32),
            })
        })
        .collect()
}

fn parse_definition(value: Value) -> Option<LspLocation> {
    let target = if let Some(arr) = value.as_array() {
        arr.first()?
    } else if value.is_object() {
        &value
    } else {
        return None;
    };

    // Handle both `Location` (`uri` + `range`) and `LocationLink` (`targetUri` + `targetSelectionRange`).
    let uri = target
        .get("uri")
        .or_else(|| target.get("targetUri"))
        .and_then(|v| v.as_str())?;
    let range = target
        .get("targetSelectionRange")
        .or_else(|| target.get("range"))
        .or_else(|| target.get("targetRange"))?;
    let start = range.get("start")?;
    let line = start.get("line").and_then(|v| v.as_u64()).unwrap_or(0) as usize + 1;
    let col = start.get("character").and_then(|v| v.as_u64()).unwrap_or(0) as usize + 1;
    let path = file_uri_to_path(uri)?.display().to_string();
    Some(LspLocation { path, line, col })
}

fn parse_text_edits(value: Value) -> Vec<LspTextEdit> {
    let Some(arr) = value.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let range = item.get("range")?;
            let start = range.get("start")?;
            let end = range.get("end")?;
            Some(LspTextEdit {
                start_line: start.get("line").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                start_char: start.get("character").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                end_line: end.get("line").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                end_char: end.get("character").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                new_text: item.get("newText")?.as_str()?.to_string(),
            })
        })
        .collect()
}

type ClientKey = (String, PathBuf);

/// Manages active LSP server processes keyed by `(plugin_id, workspace_root)`.
pub struct LspManager {
    clients: Mutex<HashMap<ClientKey, Arc<LspClient>>>,
    open_docs: Mutex<HashMap<String, ClientKey>>,
    diagnostics_sink: Option<DiagnosticsSink>,
}

impl LspManager {
    pub fn new(diagnostics_sink: Option<DiagnosticsSink>) -> Self {
        Self {
            clients: Mutex::new(HashMap::new()),
            open_docs: Mutex::new(HashMap::new()),
            diagnostics_sink,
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

        if let Some(existing) = lock_unpoisoned(&self.clients).get(&key).cloned() {
            return Ok((key, existing));
        }

        let client = LspClient::spawn(plugin, &workspace_root, self.diagnostics_sink.clone()).await?;
        let mut clients = lock_unpoisoned(&self.clients);
        let entry = clients.entry(key.clone()).or_insert(client);
        Ok((key, Arc::clone(entry)))
    }

    pub async fn did_open(
        &self,
        plugin: &LspPlugin,
        path: &str,
        language: &str,
        content: &str,
        project_root: Option<&str>,
    ) -> Result<(), String> {
        let file_path = Path::new(path);
        let (key, client) = self
            .get_or_spawn(plugin, file_path, project_root.map(Path::new))
            .await?;
        let uri = path_to_file_uri(file_path);
        client.ensure_open(&uri, language, content);
        lock_unpoisoned(&self.open_docs).insert(path.to_string(), key);
        Ok(())
    }

    pub async fn did_change(
        &self,
        plugin: &LspPlugin,
        path: &str,
        language: &str,
        content: &str,
        project_root: Option<&str>,
    ) -> Result<(), String> {
        let file_path = Path::new(path);
        let (key, client) = self
            .get_or_spawn(plugin, file_path, project_root.map(Path::new))
            .await?;
        let uri = path_to_file_uri(file_path);
        client.did_change(&uri, language, content);
        lock_unpoisoned(&self.open_docs).insert(path.to_string(), key);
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

    #[allow(clippy::too_many_arguments)]
    pub async fn hover(
        &self,
        plugin: &LspPlugin,
        path: &str,
        language: &str,
        content: &str,
        line: u32,
        col: u32,
        project_root: Option<&str>,
    ) -> Result<Option<LspHover>, String> {
        let file_path = Path::new(path);
        let (key, client) = self
            .get_or_spawn(plugin, file_path, project_root.map(Path::new))
            .await?;
        let uri = path_to_file_uri(file_path);
        client.ensure_open(&uri, language, content);
        lock_unpoisoned(&self.open_docs).insert(path.to_string(), key);

        let result = client
            .request(
                "textDocument/hover",
                json!({
                    "textDocument": { "uri": uri },
                    "position": { "line": line, "character": col },
                }),
                REQUEST_TIMEOUT,
            )
            .await?;
        Ok(parse_hover(result))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn completion(
        &self,
        plugin: &LspPlugin,
        path: &str,
        language: &str,
        content: &str,
        line: u32,
        col: u32,
        project_root: Option<&str>,
    ) -> Result<Vec<LspCompletionItem>, String> {
        let file_path = Path::new(path);
        let (key, client) = self
            .get_or_spawn(plugin, file_path, project_root.map(Path::new))
            .await?;
        let uri = path_to_file_uri(file_path);
        client.ensure_open(&uri, language, content);
        lock_unpoisoned(&self.open_docs).insert(path.to_string(), key);

        let result = client
            .request(
                "textDocument/completion",
                json!({
                    "textDocument": { "uri": uri },
                    "position": { "line": line, "character": col },
                }),
                REQUEST_TIMEOUT,
            )
            .await?;
        Ok(parse_completions(result))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn goto_definition(
        &self,
        plugin: &LspPlugin,
        path: &str,
        language: &str,
        content: &str,
        line: u32,
        col: u32,
        project_root: Option<&str>,
    ) -> Result<Option<LspLocation>, String> {
        let file_path = Path::new(path);
        let (key, client) = self
            .get_or_spawn(plugin, file_path, project_root.map(Path::new))
            .await?;
        let uri = path_to_file_uri(file_path);
        client.ensure_open(&uri, language, content);
        lock_unpoisoned(&self.open_docs).insert(path.to_string(), key);

        let result = client
            .request(
                "textDocument/definition",
                json!({
                    "textDocument": { "uri": uri },
                    "position": { "line": line, "character": col },
                }),
                REQUEST_TIMEOUT,
            )
            .await?;
        Ok(parse_definition(result))
    }

    /// Requests `textDocument/formatting` and returns updated text if the server supports it.
    pub async fn format_document(
        &self,
        plugin: &LspPlugin,
        path: &str,
        language: &str,
        content: &str,
        project_root: Option<&str>,
    ) -> Result<Option<String>, String> {
        let file_path = Path::new(path);
        let (key, client) = self
            .get_or_spawn(plugin, file_path, project_root.map(Path::new))
            .await?;
        if !client.supports_formatting {
            return Ok(None);
        }

        let uri = path_to_file_uri(file_path);
        client.did_change(&uri, language, content);
        lock_unpoisoned(&self.open_docs).insert(path.to_string(), key);

        let result = client
            .request(
                "textDocument/formatting",
                json!({
                    "textDocument": { "uri": uri },
                    "options": {
                        "tabSize": 4,
                        "insertSpaces": true,
                    },
                }),
                FORMAT_TIMEOUT,
            )
            .await?;
        let edits = parse_text_edits(result);
        if edits.is_empty() {
            Ok(Some(content.to_string()))
        } else {
            Ok(Some(apply_lsp_text_edits(content, &edits)))
        }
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

    #[test]
    fn applies_lsp_text_edits_with_utf16_offsets() {
        let src = "let x = 1;\nlet y = \"😀!\";\n";
        let edits = vec![
            LspTextEdit {
                start_line: 0,
                start_char: 8,
                end_line: 0,
                end_char: 9,
                new_text: "42".into(),
            },
            LspTextEdit {
                start_line: 1,
                start_char: 11,
                end_line: 1,
                end_char: 12,
                new_text: "?".into(),
            },
        ];
        assert_eq!(
            apply_lsp_text_edits(src, &edits),
            "let x = 42;\nlet y = \"😀?\";\n"
        );
    }

    #[tokio::test]
    async fn exercises_mock_stdio_lsp_lifecycle() {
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

while True:
    msg = read()
    if msg is None:
        break
    method = msg.get("method")
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"capabilities": {"documentFormattingProvider": True}}})
    elif method == "textDocument/didOpen":
        uri = msg["params"]["textDocument"]["uri"]
        send({
            "jsonrpc": "2.0",
            "method": "textDocument/publishDiagnostics",
            "params": {
                "uri": uri,
                "diagnostics": [{
                    "range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 3}},
                    "severity": 2,
                    "message": "mock warning",
                    "source": "mock-lsp"
                }]
            }
        })
    elif method == "textDocument/hover":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"contents": {"kind": "markdown", "value": "mock hover"}}})
    elif method == "textDocument/completion":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"isIncomplete": False, "items": [{"label": "hello_lsp", "detail": "fn()"}]}})
    elif method == "textDocument/definition":
        uri = msg["params"]["textDocument"]["uri"]
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"uri": uri, "range": {"start": {"line": 1, "character": 4}, "end": {"line": 1, "character": 9}}}})
    elif method == "textDocument/formatting":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": [{"range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 3}}, "newText": "LET"}]})
    elif method == "shutdown":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": None})
    elif method == "exit":
        break
"#;

        let (diag_tx, diag_rx) = oneshot::channel();
        let diag_tx = Arc::new(Mutex::new(Some(diag_tx)));
        let sink: DiagnosticsSink = Arc::new(move |event| {
            if let Some(tx) = lock_unpoisoned(&diag_tx).take() {
                let _ = tx.send(event);
            }
        });

        let manager = LspManager::new(Some(sink));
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

        let path = "/tmp/bare-mock-lsp.txt";
        let content = "let x = 1;\n";

        manager
            .did_open(&plugin, path, "plaintext", content, Some("/tmp"))
            .await
            .expect("did_open");

        let diag = tokio::time::timeout(Duration::from_secs(3), diag_rx)
            .await
            .expect("diag timeout")
            .expect("diag event");
        assert_eq!(diag.diagnostics.len(), 1);
        assert_eq!(diag.diagnostics[0].message, "mock warning");

        let hover = manager
            .hover(&plugin, path, "plaintext", content, 0, 1, Some("/tmp"))
            .await
            .expect("hover")
            .expect("hover result");
        assert_eq!(hover.contents, "mock hover");

        let items = manager
            .completion(&plugin, path, "plaintext", content, 0, 1, Some("/tmp"))
            .await
            .expect("completion");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].label, "hello_lsp");

        let loc = manager
            .goto_definition(&plugin, path, "plaintext", content, 0, 1, Some("/tmp"))
            .await
            .expect("definition")
            .expect("definition result");
        assert_eq!(loc.line, 2);
        assert_eq!(loc.col, 5);

        let formatted = manager
            .format_document(&plugin, path, "plaintext", content, Some("/tmp"))
            .await
            .expect("format")
            .expect("formatted text");
        assert_eq!(formatted, "LET x = 1;\n");

        manager.shutdown_all().await;
    }
}
