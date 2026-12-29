//! User settings loader, whitespace hygiene, and 3-tier format-on-save pipeline.
//!
//! Strict precedence:
//! 1. User config override (`~/.config/bare/settings.json` `formatters`).
//! 2. Installed declarative `Formatter` plugin (`~/.config/bare/plugins/`).
//! 3. LSP `textDocument/formatting` fallback.

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use directories::ProjectDirs;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::lsp::{DocContext, LspManager};
use crate::plugins::{FormatterPlugin, PluginRegistry};

const DEFAULT_TIMEOUT_MS: u64 = 5_000;

fn default_true() -> bool {
    true
}

fn default_timeout_ms() -> u64 {
    DEFAULT_TIMEOUT_MS
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatterConfig {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(alias = "timeout_ms", default = "default_timeout_ms")]
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EditorSettings {
    #[serde(default = "default_true")]
    pub format_on_save: bool,
    #[serde(default = "default_true")]
    pub trim_trailing_whitespace: bool,
    #[serde(default = "default_true")]
    pub insert_final_newline: bool,
    #[serde(default)]
    pub fix_on_save: bool,
    #[serde(default)]
    pub theme: Option<String>,
    #[serde(default)]
    pub formatters: BTreeMap<String, FormatterConfig>,
}

impl Default for EditorSettings {
    fn default() -> Self {
        Self {
            format_on_save: true,
            trim_trailing_whitespace: true,
            insert_final_newline: true,
            fix_on_save: false,
            theme: None,
            formatters: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct FormatResult {
    pub version: u64,
    pub content: String,
    pub changed: bool,
    pub formatter_used: Option<String>,
    pub warning: Option<String>,
}

/// Resolves `~/.config/bare` (honoring `BARE_CONFIG_DIR` and `XDG_CONFIG_HOME` overrides).
pub fn config_dir() -> PathBuf {
    if let Some(raw) = env::var_os("BARE_CONFIG_DIR")
        && !raw.is_empty()
    {
        return PathBuf::from(raw);
    }

    if let Some(xdg) = env::var_os("XDG_CONFIG_HOME")
        && !xdg.is_empty()
    {
        return PathBuf::from(xdg).join("bare");
    }

    #[cfg(unix)]
    if let Some(home) = env::var_os("HOME")
        && !home.is_empty()
    {
        return PathBuf::from(home).join(".config").join("bare");
    }

    if let Some(dirs) = ProjectDirs::from("dev", "bare", "bare") {
        return dirs.config_dir().to_path_buf();
    }

    env::temp_dir().join("bare-config")
}

pub fn settings_path() -> PathBuf {
    config_dir().join("settings.json")
}

fn load_settings_from(path: &Path) -> (EditorSettings, Option<String>) {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return (EditorSettings::default(), None);
        }
        Err(err) => {
            return (
                EditorSettings::default(),
                Some(format!("failed to read settings.json: {err}")),
            );
        }
    };

    match serde_json::from_str::<EditorSettings>(&raw) {
        Ok(settings) => (settings, None),
        Err(err) => (
            EditorSettings::default(),
            Some(format!("invalid settings.json (using defaults): {err}")),
        ),
    }
}

pub fn load_settings() -> EditorSettings {
    load_settings_from(&settings_path()).0
}

/// Creates `~/.config/bare/settings.json` with clean defaults if missing and returns its path.
pub fn ensure_settings_file() -> Result<String, String> {
    let path = settings_path();
    if !path.exists() {
        write_settings_file(&path, &EditorSettings::default())?;
    }
    Ok(path.display().to_string())
}

/// Persists the selected theme ID (or `None` for System default) in `settings.json`.
pub fn save_theme_setting(theme: Option<String>) -> Result<EditorSettings, String> {
    let path = settings_path();
    let (mut settings, _) = load_settings_from(&path);
    settings.theme = theme.filter(|id| !id.trim().is_empty());
    write_settings_file(&path, &settings)?;
    Ok(settings)
}

fn write_settings_file(path: &Path, settings: &EditorSettings) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("failed to create config dir: {err}"))?;
    }
    let body = serde_json::to_string_pretty(settings)
        .map_err(|err| format!("failed to serialize settings: {err}"))?;
    fs::write(path, format!("{body}\n"))
        .map_err(|err| format!("failed to write settings.json: {err}"))?;
    Ok(())
}

/// Applies baseline whitespace hygiene while preserving CRLF vs LF line endings.
pub fn apply_whitespace_hygiene(
    content: &str,
    trim_trailing_whitespace: bool,
    insert_final_newline: bool,
) -> String {
    if content.is_empty() {
        return String::new();
    }

    let mut out = if trim_trailing_whitespace {
        let mut buf = String::with_capacity(content.len());
        for chunk in content.split_inclusive('\n') {
            if let Some(without_lf) = chunk.strip_suffix('\n') {
                if let Some(without_crlf) = without_lf.strip_suffix('\r') {
                    buf.push_str(without_crlf.trim_end_matches([' ', '\t']));
                    buf.push_str("\r\n");
                } else {
                    buf.push_str(without_lf.trim_end_matches([' ', '\t']));
                    buf.push('\n');
                }
            } else {
                buf.push_str(chunk.trim_end_matches([' ', '\t']));
            }
        }
        buf
    } else {
        content.to_string()
    };

    if insert_final_newline && !out.ends_with('\n') {
        let eol = if out.contains("\r\n") { "\r\n" } else { "\n" };
        out.push_str(eol);
    }

    out
}

fn find_user_formatter<'a>(
    settings: &'a EditorSettings,
    language: &str,
    path: &str,
) -> Option<&'a FormatterConfig> {
    let lang_key = language.trim().to_lowercase();
    if !lang_key.is_empty()
        && let Some(cfg) = settings
            .formatters
            .iter()
            .find(|(k, _)| k.to_lowercase() == lang_key)
            .map(|(_, cfg)| cfg)
    {
        return Some(cfg);
    }

    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase())?;
    settings
        .formatters
        .iter()
        .find(|(k, _)| k.trim_start_matches('.').to_lowercase() == ext)
        .map(|(_, cfg)| cfg)
}

async fn run_cli_pass(
    command: &str,
    args: &[String],
    timeout_ms: u64,
    file_path: &str,
    project_root: Option<&str>,
    input: &str,
) -> Result<String, String> {
    let mut cmd = Command::new(command);
    for arg in args {
        cmd.arg(arg.replace("{file}", file_path));
    }

    let work_dir = Path::new(file_path)
        .parent()
        .filter(|dir| dir.is_dir())
        .or_else(|| project_root.map(Path::new).filter(|dir| dir.is_dir()));
    if let Some(dir) = work_dir {
        cmd.current_dir(dir);
    }

    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|err| format!("failed to spawn '{command}': {err}"))?;

    let mut stdin = child.stdin.take();
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let timeout = Duration::from_millis(timeout_ms.max(1));

    let run = async {
        let write_stdin = async {
            if let Some(mut pipe) = stdin.take() {
                let _ = pipe.write_all(input.as_bytes()).await;
                let _ = pipe.shutdown().await;
            }
        };
        let read_stdout = async {
            let mut buf = Vec::new();
            if let Some(mut pipe) = stdout.take() {
                pipe.read_to_end(&mut buf).await?;
            }
            Ok::<Vec<u8>, std::io::Error>(buf)
        };
        let read_stderr = async {
            let mut buf = Vec::new();
            if let Some(mut pipe) = stderr.take() {
                pipe.read_to_end(&mut buf).await?;
            }
            Ok::<Vec<u8>, std::io::Error>(buf)
        };

        let (_, out_res, err_res) = tokio::join!(write_stdin, read_stdout, read_stderr);
        let status = child
            .wait()
            .await
            .map_err(|err| format!("failed waiting for '{command}': {err}"))?;
        let out_bytes = out_res.map_err(|err| format!("failed reading stdout: {err}"))?;
        let err_bytes = err_res.map_err(|err| format!("failed reading stderr: {err}"))?;

        if !status.success() {
            let detail = String::from_utf8_lossy(&err_bytes).trim().to_string();
            return Err(if detail.is_empty() {
                format!("'{command}' exited with {status}")
            } else {
                format!("'{command}' failed: {detail}")
            });
        }

        String::from_utf8(out_bytes)
            .map_err(|err| format!("'{command}' produced invalid UTF-8: {err}"))
    };

    tokio::time::timeout(timeout, run)
        .await
        .map_err(|_| format!("'{command}' timed out after {timeout_ms}ms"))?
}

async fn run_plugin_formatter(
    plugin: &FormatterPlugin,
    fix_on_save: bool,
    file_path: &str,
    project_root: Option<&str>,
    input: &str,
) -> Result<String, String> {
    let mut current = input.to_string();
    if fix_on_save && let Some(ref fix_args) = plugin.fix_args {
        current = run_cli_pass(
            &plugin.command,
            fix_args,
            plugin.timeout_ms,
            file_path,
            project_root,
            &current,
        )
        .await?;
    }
    run_cli_pass(
        &plugin.command,
        &plugin.args,
        plugin.timeout_ms,
        file_path,
        project_root,
        &current,
    )
    .await
}

struct FormatRequest<'a> {
    path: &'a str,
    language: &'a str,
    content: String,
    project_root: Option<&'a str>,
    version: u64,
}

fn hygiened_result(
    version: u64,
    original: &str,
    hygiened: String,
    warning: Option<String>,
) -> FormatResult {
    let changed = hygiened != original;
    FormatResult {
        version,
        content: hygiened,
        changed,
        formatter_used: None,
        warning,
    }
}

fn formatted_result(
    version: u64,
    original: &str,
    content: String,
    used: String,
    warning: Option<String>,
) -> FormatResult {
    let changed = content != original;
    FormatResult {
        version,
        content,
        changed,
        formatter_used: Some(used),
        warning,
    }
}

async fn format_document_with_context(
    settings: &EditorSettings,
    initial_warning: Option<String>,
    registry: &PluginRegistry,
    lsp: Option<&LspManager>,
    req: FormatRequest<'_>,
) -> FormatResult {
    let hygiened = apply_whitespace_hygiene(
        &req.content,
        settings.trim_trailing_whitespace,
        settings.insert_final_newline,
    );

    if !settings.format_on_save {
        return hygiened_result(req.version, &req.content, hygiened, initial_warning);
    }

    // Tier 1: user config override (`settings.json`). Never falls through to Tier 2/3.
    if let Some(cfg) = find_user_formatter(settings, req.language, req.path) {
        return match run_cli_pass(
            &cfg.command,
            &cfg.args,
            cfg.timeout_ms,
            req.path,
            req.project_root,
            &hygiened,
        )
        .await
        {
            Ok(formatted) => formatted_result(
                req.version,
                &req.content,
                formatted,
                cfg.command.clone(),
                initial_warning,
            ),
            Err(err) => hygiened_result(req.version, &req.content, hygiened, Some(err)),
        };
    }

    // Tier 2: installed declarative `Formatter` plugin. Never falls through to LSP.
    if let Some(plugin) = registry.find_formatter(req.language, req.path) {
        return match run_plugin_formatter(
            plugin,
            settings.fix_on_save,
            req.path,
            req.project_root,
            &hygiened,
        )
        .await
        {
            Ok(formatted) => formatted_result(
                req.version,
                &req.content,
                formatted,
                format!("plugin:{}", plugin.id),
                initial_warning,
            ),
            Err(err) => hygiened_result(req.version, &req.content, hygiened, Some(err)),
        };
    }

    // Tier 3: LSP `textDocument/formatting` fallback.
    if let Some(lsp_manager) = lsp
        && let Some(lsp_plugin) = registry.find_lsp(req.language, req.path)
    {
        let doc = DocContext {
            path: req.path,
            language: req.language,
            content: &hygiened,
            project_root: req.project_root,
        };
        return match lsp_manager.format_document(lsp_plugin, &doc).await {
            Ok(Some(formatted)) => formatted_result(
                req.version,
                &req.content,
                formatted,
                format!("lsp:{}", lsp_plugin.id),
                initial_warning,
            ),
            Ok(None) => hygiened_result(req.version, &req.content, hygiened, initial_warning),
            Err(err) => hygiened_result(req.version, &req.content, hygiened, Some(err)),
        };
    }

    hygiened_result(req.version, &req.content, hygiened, initial_warning)
}

/// Formats a document using the strict 3-tier precedence (user config > plugin > LSP fallback).
pub async fn format_document(
    registry: &PluginRegistry,
    lsp: Option<&LspManager>,
    path: &str,
    language: &str,
    content: String,
    project_root: Option<&str>,
    version: u64,
) -> FormatResult {
    let (settings, warning) = load_settings_from(&settings_path());
    format_document_with_context(
        &settings,
        warning,
        registry,
        lsp,
        FormatRequest {
            path,
            language,
            content,
            project_root,
            version,
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::LspPlugin;

    #[test]
    fn applies_whitespace_hygiene_and_preserves_crlf() {
        assert_eq!(apply_whitespace_hygiene("", true, true), "");
        assert_eq!(
            apply_whitespace_hygiene("a  \t\nb \t ", true, true),
            "a\nb\n"
        );
        assert_eq!(
            apply_whitespace_hygiene("a  \r\nb\t", true, true),
            "a\r\nb\r\n"
        );
        assert_eq!(
            apply_whitespace_hygiene("a  \nb ", false, false),
            "a  \nb "
        );
    }

    #[tokio::test]
    async fn runs_external_cli_formatter_with_file_placeholder() {
        let mut settings = EditorSettings::default();
        settings.formatters.insert(
            "text".into(),
            FormatterConfig {
                command: "/bin/sh".into(),
                args: vec![
                    "-c".into(),
                    "tr 'a-z' 'A-Z'; printf \"# %s\\n\" \"$1\"".into(),
                    "sh".into(),
                    "{file}".into(),
                ],
                timeout_ms: 2_000,
            },
        );

        let result = format_document_with_context(
            &settings,
            None,
            &PluginRegistry::default(),
            None,
            FormatRequest {
                path: "/tmp/sample.txt",
                language: "text",
                content: "hello  ".into(),
                project_root: None,
                version: 7,
            },
        )
        .await;

        assert_eq!(result.version, 7);
        assert!(result.changed);
        assert_eq!(result.formatter_used.as_deref(), Some("/bin/sh"));
        assert!(result.warning.is_none());
        assert_eq!(result.content, "HELLO\n# /tmp/sample.txt\n");
    }

    #[tokio::test]
    async fn enforces_formatter_timeout_without_losing_content() {
        let mut settings = EditorSettings::default();
        settings.formatters.insert(
            "slow".into(),
            FormatterConfig {
                command: "/bin/sh".into(),
                args: vec!["-c".into(), "sleep 2".into()],
                timeout_ms: 80,
            },
        );

        let result = format_document_with_context(
            &settings,
            None,
            &PluginRegistry::default(),
            None,
            FormatRequest {
                path: "/tmp/test.slow",
                language: "slow",
                content: "keep me  ".into(),
                project_root: None,
                version: 3,
            },
        )
        .await;

        assert_eq!(result.version, 3);
        assert_eq!(result.content, "keep me\n");
        assert!(result.formatter_used.is_none());
        assert!(
            result
                .warning
                .as_deref()
                .is_some_and(|msg| msg.contains("timed out"))
        );
    }

    #[tokio::test]
    async fn enforces_three_tier_precedence_and_fix_args() {
        let plugin = FormatterPlugin {
            id: "py-plugin".into(),
            languages: vec!["python".into()],
            extensions: vec!["py".into()],
            command: "/bin/sh".into(),
            args: vec!["-c".into(), "sed 's/$/ [fmt]/'".into()],
            fix_args: Some(vec!["-c".into(), "sed 's/bad/good/'".into()]),
            timeout_ms: 2_000,
            source_path: String::new(),
        };

        let mock_lsp_script = r#"
import json, sys
def send(o):
    b = json.dumps(o).encode()
    sys.stdout.buffer.write(f"Content-Length: {len(b)}\r\n\r\n".encode() + b)
    sys.stdout.buffer.flush()
def read():
    h = {}
    while True:
        l = sys.stdin.buffer.readline()
        if not l: return None
        s = l.decode().strip()
        if not s: break
        k, v = s.split(":", 1)
        h[k.lower()] = v.strip()
    return json.loads(sys.stdin.buffer.read(int(h["content-length"])).decode())
while True:
    m = read()
    if not m: break
    mt = m.get("method")
    if mt == "initialize":
        send({"jsonrpc":"2.0","id":m["id"],"result":{"capabilities":{"documentFormattingProvider":True}}})
    elif mt == "textDocument/formatting":
        send({"jsonrpc":"2.0","id":m["id"],"result":[{"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":3}},"newText":"LSP"}]})
    elif mt == "shutdown":
        send({"jsonrpc":"2.0","id":m["id"],"result":None})
    elif mt == "exit":
        break
"#;
        let lsp_plugin = LspPlugin {
            id: "py-lsp".into(),
            name: "Py LSP".into(),
            languages: vec!["python".into()],
            extensions: vec!["py".into()],
            command: "python3".into(),
            args: vec!["-u".into(), "-c".into(), mock_lsp_script.into()],
            initialization_options: None,
            root_markers: vec![],
            env: BTreeMap::new(),
            venv_dirs: vec![],
            source_path: String::new(),
        };

        let lsp = LspManager::new(None);

        // Tier 1 beats Tier 2 & Tier 3.
        let mut user_settings = EditorSettings::default();
        user_settings.formatters.insert(
            "python".into(),
            FormatterConfig {
                command: "/bin/sh".into(),
                args: vec!["-c".into(), "sed 's/$/ [user]/'".into()],
                timeout_ms: 2_000,
            },
        );
        let full_registry = PluginRegistry {
            formatter_plugins: vec![plugin.clone()],
            lsp_plugins: vec![lsp_plugin.clone()],
            ..PluginRegistry::default()
        };
        let t1 = format_document_with_context(
            &user_settings,
            None,
            &full_registry,
            Some(&lsp),
            FormatRequest {
                path: "/tmp/a.py",
                language: "python",
                content: "bad".into(),
                project_root: Some("/tmp"),
                version: 1,
            },
        )
        .await;
        assert_eq!(t1.formatter_used.as_deref(), Some("/bin/sh"));
        assert_eq!(t1.content, "bad [user]\n");

        // Tier 2 beats Tier 3 and executes `fix_args` when `fix_on_save` is enabled.
        let plugin_settings = EditorSettings {
            fix_on_save: true,
            ..EditorSettings::default()
        };
        let t2 = format_document_with_context(
            &plugin_settings,
            None,
            &full_registry,
            Some(&lsp),
            FormatRequest {
                path: "/tmp/a.py",
                language: "python",
                content: "bad".into(),
                project_root: Some("/tmp"),
                version: 2,
            },
        )
        .await;
        assert_eq!(t2.formatter_used.as_deref(), Some("plugin:py-plugin"));
        assert_eq!(t2.content, "good [fmt]\n");

        // Tier 3 (LSP fallback) runs only when neither Tier 1 nor Tier 2 matches.
        let lsp_only_registry = PluginRegistry {
            lsp_plugins: vec![lsp_plugin],
            ..PluginRegistry::default()
        };
        let t3 = format_document_with_context(
            &EditorSettings::default(),
            None,
            &lsp_only_registry,
            Some(&lsp),
            FormatRequest {
                path: "/tmp/a.py",
                language: "python",
                content: "bad".into(),
                project_root: Some("/tmp"),
                version: 3,
            },
        )
        .await;
        assert_eq!(t3.formatter_used.as_deref(), Some("lsp:py-lsp"));
        assert_eq!(t3.content, "LSP\n");

        lsp.shutdown_all().await;
    }
}
