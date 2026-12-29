//! User settings loader, whitespace hygiene, and external CLI (`stdin -> stdout`) formatter.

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
    pub formatters: BTreeMap<String, FormatterConfig>,
}

impl Default for EditorSettings {
    fn default() -> Self {
        Self {
            format_on_save: true,
            trim_trailing_whitespace: true,
            insert_final_newline: true,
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
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|err| format!("failed to create config dir: {err}"))?;
        }
        let body = serde_json::to_string_pretty(&EditorSettings::default())
            .map_err(|err| format!("failed to serialize default settings: {err}"))?;
        fs::write(&path, format!("{body}\n"))
            .map_err(|err| format!("failed to write settings.json: {err}"))?;
    }
    Ok(path.display().to_string())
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

fn find_formatter<'a>(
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

async fn run_external_formatter(
    cfg: &FormatterConfig,
    file_path: &str,
    project_root: Option<&str>,
    input: &str,
) -> Result<String, String> {
    let mut cmd = Command::new(&cfg.command);
    for arg in &cfg.args {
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
        .map_err(|err| format!("failed to spawn '{}': {err}", cfg.command))?;

    let mut stdin = child.stdin.take();
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let timeout = Duration::from_millis(cfg.timeout_ms.max(1));

    let run = async {
        let write_stdin = async {
            if let Some(mut pipe) = stdin.take() {
                // Ignore BrokenPipe if the formatter exits early before consuming all input.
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
            .map_err(|err| format!("failed waiting for '{}': {err}", cfg.command))?;
        let out_bytes = out_res.map_err(|err| format!("failed reading stdout: {err}"))?;
        let err_bytes = err_res.map_err(|err| format!("failed reading stderr: {err}"))?;

        if !status.success() {
            let detail = String::from_utf8_lossy(&err_bytes).trim().to_string();
            return Err(if detail.is_empty() {
                format!("'{}' exited with {status}", cfg.command)
            } else {
                format!("'{}' failed: {detail}", cfg.command)
            });
        }

        String::from_utf8(out_bytes)
            .map_err(|err| format!("'{}' produced invalid UTF-8: {err}", cfg.command))
    };

    tokio::time::timeout(timeout, run)
        .await
        .map_err(|_| format!("'{}' timed out after {}ms", cfg.command, cfg.timeout_ms))?
}

async fn format_document_with_settings(
    settings: &EditorSettings,
    initial_warning: Option<String>,
    path: &str,
    language: &str,
    content: String,
    project_root: Option<&str>,
    version: u64,
) -> FormatResult {
    let hygiened = apply_whitespace_hygiene(
        &content,
        settings.trim_trailing_whitespace,
        settings.insert_final_newline,
    );

    if !settings.format_on_save {
        let changed = hygiened != content;
        return FormatResult {
            version,
            content: hygiened,
            changed,
            formatter_used: None,
            warning: initial_warning,
        };
    }

    let Some(cfg) = find_formatter(settings, language, path) else {
        let changed = hygiened != content;
        return FormatResult {
            version,
            content: hygiened,
            changed,
            formatter_used: None,
            warning: initial_warning,
        };
    };

    match run_external_formatter(cfg, path, project_root, &hygiened).await {
        Ok(formatted) => {
            let changed = formatted != content;
            FormatResult {
                version,
                content: formatted,
                changed,
                formatter_used: Some(cfg.command.clone()),
                warning: initial_warning,
            }
        }
        Err(err) => {
            let changed = hygiened != content;
            FormatResult {
                version,
                content: hygiened,
                changed,
                formatter_used: None,
                warning: Some(err),
            }
        }
    }
}

/// Applies whitespace hygiene and any matching user-configured CLI formatter (`stdin -> stdout`).
pub async fn format_document(
    path: &str,
    language: &str,
    content: String,
    project_root: Option<&str>,
    version: u64,
) -> FormatResult {
    let (settings, warning) = load_settings_from(&settings_path());
    format_document_with_settings(
        &settings,
        warning,
        path,
        language,
        content,
        project_root,
        version,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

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

        let result = format_document_with_settings(
            &settings,
            None,
            "/tmp/sample.txt",
            "text",
            "hello  ".into(),
            None,
            7,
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

        let result = format_document_with_settings(
            &settings,
            None,
            "/tmp/test.slow",
            "slow",
            "keep me  ".into(),
            None,
            3,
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
}
