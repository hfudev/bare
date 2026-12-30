//! Minimalist Rust LSP navigation client (`definition`, `implementation`, `references`, `callHierarchy`) over stdio JSON-RPC.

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
const MAX_DIAGNOSTICS_PER_FILE: usize = 200;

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

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

struct LspClient {
    writer_tx: mpsc::UnboundedSender<Value>,
    pending: PendingMap,
    next_id: AtomicU64,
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

                if !has_id && method == Some("textDocument/publishDiagnostics") {
                    if let Some(ref sink) = diagnostics_sink
                        && let Some(params) = msg.get("params")
                        && let Some(payload) = parse_publish_diagnostics(params)
                    {
                        sink(payload);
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
                    let _ = writer_reply.send(json!({
                        "jsonrpc": "2.0",
                        "id": msg.get("id").cloned().unwrap_or(Value::Null),
                        "result": result,
                    }));
                }
            }

            let mut map = lock_unpoisoned(&pending_reader);
            for (_, tx) in map.drain() {
                let _ = tx.send(Err("LSP server closed unexpectedly".into()));
            }
        });

        let client = Self {
            writer_tx,
            pending,
            next_id: AtomicU64::new(1),
            doc_versions: Mutex::new(HashMap::new()),
        };

        let root_uri = path_to_file_uri(workspace_root);
        let init_params = json!({
            "processId": std::process::id(),
            "rootUri": root_uri,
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
                    "configuration": true
                }
            },
            "initializationOptions": plugin.initialization_options.clone().unwrap_or(Value::Null),
        });

        let _ = client.request("initialize", init_params, INIT_TIMEOUT).await?;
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
                Err(format!(
                    "LSP '{method}' timed out after {}ms",
                    timeout.as_millis()
                ))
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
    open_docs: Mutex<HashMap<String, ClientKey>>,
    diagnostics_sink: Option<DiagnosticsSink>,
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

        let client =
            LspClient::spawn(plugin, &workspace_root, self.diagnostics_sink.clone()).await?;
        let mut clients = lock_unpoisoned(&self.clients);
        let entry = clients.entry(key.clone()).or_insert(client);
        Ok((key, Arc::clone(entry)))
    }

    async fn prepare_doc(
        &self,
        plugin: &LspPlugin,
        doc: &DocContext<'_>,
        sync_change: bool,
    ) -> Result<(Arc<LspClient>, String), String> {
        let file_path = Path::new(doc.path);
        let (key, client) = self
            .get_or_spawn(plugin, file_path, doc.project_root.map(Path::new))
            .await?;
        let uri = path_to_file_uri(file_path);
        if sync_change {
            client.did_change(&uri, doc.language, doc.content);
        } else {
            client.ensure_open(&uri, doc.language, doc.content);
        }
        lock_unpoisoned(&self.open_docs).insert(doc.path.to_string(), key);
        Ok((client, uri))
    }

    async fn position_request(
        &self,
        plugin: &LspPlugin,
        doc: &DocContext<'_>,
        method: &str,
        line: u32,
        col: u32,
    ) -> Result<Value, String> {
        let (client, uri) = self.prepare_doc(plugin, doc, false).await?;
        client
            .request(
                method,
                json!({
                    "textDocument": { "uri": uri },
                    "position": { "line": line, "character": col },
                }),
                REQUEST_TIMEOUT,
            )
            .await
    }

    pub async fn did_open(&self, plugin: &LspPlugin, doc: &DocContext<'_>) -> Result<(), String> {
        let _ = self.prepare_doc(plugin, doc, false).await?;
        Ok(())
    }

    pub async fn did_change(&self, plugin: &LspPlugin, doc: &DocContext<'_>) -> Result<(), String> {
        let _ = self.prepare_doc(plugin, doc, true).await?;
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
        let (client, uri) = self.prepare_doc(plugin, doc, false).await?;
        let result = client
            .request(
                "textDocument/references",
                json!({
                    "textDocument": { "uri": uri },
                    "position": { "line": line, "character": col },
                    "context": { "includeDeclaration": true },
                }),
                REQUEST_TIMEOUT,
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
        let (client, uri) = self.prepare_doc(plugin, doc, false).await?;
        let prepared = client
            .request(
                "textDocument/prepareCallHierarchy",
                json!({
                    "textDocument": { "uri": uri },
                    "position": { "line": line, "character": col },
                }),
                REQUEST_TIMEOUT,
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
            REQUEST_TIMEOUT,
        );
        let outgoing_fut = client.request(
            "callHierarchy/outgoingCalls",
            json!({ "item": raw_item }),
            REQUEST_TIMEOUT,
        );
        let (incoming_res, outgoing_res) = tokio::join!(incoming_fut, outgoing_fut);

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
}
