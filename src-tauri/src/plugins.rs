//! Declarative-only plugin loader (`Theme`, `LSP`, `Formatter`, and optional TextMate grammar).
//!
//! Zero scripts or dynamic code are ever loaded from `~/.config/bare/plugins/`.

use std::collections::{BTreeMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::formatter;

const DEFAULT_TIMEOUT_MS: u64 = 5_000;
const MAX_GRAMMAR_RULES: usize = 200;

fn default_timeout_ms() -> u64 {
    DEFAULT_TIMEOUT_MS
}

fn default_venv_dirs() -> Vec<String> {
    vec![".venv".into(), "venv".into()]
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemeTokenColor {
    pub scope: Vec<String>,
    pub foreground: Option<String>,
    pub font_style: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThemePlugin {
    pub id: String,
    pub name: String,
    pub appearance: String,
    pub colors: BTreeMap<String, String>,
    pub token_colors: Vec<ThemeTokenColor>,
    pub source_path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct LspPlugin {
    pub id: String,
    pub name: String,
    pub languages: Vec<String>,
    pub extensions: Vec<String>,
    pub command: String,
    pub args: Vec<String>,
    pub initialization_options: Option<serde_json::Value>,
    pub root_markers: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub venv_dirs: Vec<String>,
    pub source_path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct FormatterPlugin {
    pub id: String,
    pub languages: Vec<String>,
    pub extensions: Vec<String>,
    pub command: String,
    pub args: Vec<String>,
    pub fix_args: Option<Vec<String>>,
    pub timeout_ms: u64,
    pub source_path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct GrammarRule {
    pub pattern: String,
    pub scope: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct GrammarPlugin {
    pub id: String,
    pub languages: Vec<String>,
    pub extensions: Vec<String>,
    pub scope_name: String,
    pub rules: Vec<GrammarRule>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct PluginRegistry {
    pub themes: Vec<ThemePlugin>,
    pub lsp_plugins: Vec<LspPlugin>,
    pub formatter_plugins: Vec<FormatterPlugin>,
    pub grammars: Vec<GrammarPlugin>,
    pub warnings: Vec<String>,
}

impl PluginRegistry {
    pub fn find_lsp(&self, language: &str, path: &str) -> Option<&LspPlugin> {
        let lang = language.trim().to_lowercase();
        let ext = normalized_extension(path);
        self.lsp_plugins
            .iter()
            .find(|plugin| matches_target(&plugin.languages, &plugin.extensions, &lang, ext.as_deref()))
    }

    pub fn find_formatter(&self, language: &str, path: &str) -> Option<&FormatterPlugin> {
        let lang = language.trim().to_lowercase();
        let ext = normalized_extension(path);
        self.formatter_plugins
            .iter()
            .find(|plugin| matches_target(&plugin.languages, &plugin.extensions, &lang, ext.as_deref()))
    }
}

fn normalized_extension(path: &str) -> Option<String> {
    Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.trim_start_matches('.').to_lowercase())
        .filter(|ext| !ext.is_empty())
}

fn normalize_list(items: Vec<String>, strip_dot: bool) -> Vec<String> {
    items
        .into_iter()
        .map(|item| {
            let trimmed = item.trim().to_lowercase();
            if strip_dot {
                trimmed.trim_start_matches('.').to_string()
            } else {
                trimmed
            }
        })
        .filter(|item| !item.is_empty())
        .collect()
}

fn matches_target(languages: &[String], extensions: &[String], lang: &str, ext: Option<&str>) -> bool {
    if !lang.is_empty() && languages.iter().any(|l| l == lang) {
        return true;
    }
    if let Some(ext) = ext
        && extensions.iter().any(|e| e == ext)
    {
        return true;
    }
    false
}

/// Resolves the declarative plugin root (`~/.config/bare/plugins/`).
pub fn plugins_dir() -> PathBuf {
    formatter::config_dir().join("plugins")
}

/// Loads all declarative plugins from the default user plugin directory.
pub fn load_plugins() -> PluginRegistry {
    load_plugins_from(&plugins_dir())
}

/// Loads all declarative plugins from `root`, collecting non-fatal warnings for invalid files.
pub fn load_plugins_from(root: &Path) -> PluginRegistry {
    let mut registry = PluginRegistry::default();
    if !root.is_dir() {
        return registry;
    }

    load_themes(&root.join("themes"), &mut registry);
    load_language_manifests(&root.join("languages"), &mut registry);
    load_formatter_manifests(&root.join("formatters"), &mut registry);

    registry.themes.sort_by(|a, b| a.id.cmp(&b.id));
    registry.lsp_plugins.sort_by(|a, b| a.id.cmp(&b.id));
    registry.formatter_plugins.sort_by(|a, b| a.id.cmp(&b.id));
    registry.grammars.sort_by(|a, b| a.id.cmp(&b.id));
    registry
}

#[derive(Debug, Deserialize)]
struct RawTheme {
    #[serde(default)]
    name: Option<String>,
    #[serde(rename = "type", default)]
    theme_type: Option<String>,
    #[serde(default)]
    appearance: Option<String>,
    #[serde(default)]
    colors: BTreeMap<String, String>,
    #[serde(rename = "tokenColors", default)]
    token_colors_vscode: Vec<RawTokenColor>,
    #[serde(default)]
    token_colors: Vec<RawTokenColor>,
}

#[derive(Debug, Deserialize)]
struct RawTokenColor {
    #[serde(default)]
    scope: Option<serde_json::Value>,
    #[serde(default)]
    settings: Option<RawTokenSettings>,
    #[serde(default)]
    color: Option<String>,
    #[serde(rename = "fontStyle", default)]
    font_style: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawTokenSettings {
    #[serde(default)]
    foreground: Option<String>,
    #[serde(rename = "fontStyle", default)]
    font_style: Option<String>,
}

fn load_themes(dir: &Path, registry: &mut PluginRegistry) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("theme")
            .to_string();
        let raw = match fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(err) => {
                registry
                    .warnings
                    .push(format!("theme {id}: failed to read: {err}"));
                continue;
            }
        };
        let parsed = match serde_json::from_str::<RawTheme>(&raw) {
            Ok(parsed) => parsed,
            Err(err) => {
                registry
                    .warnings
                    .push(format!("theme {id}: invalid JSON: {err}"));
                continue;
            }
        };

        let appearance = parsed
            .appearance
            .or(parsed.theme_type)
            .map(|val| {
                if val.to_lowercase().contains("light") {
                    "light".into()
                } else {
                    "dark".into()
                }
            })
            .unwrap_or_else(|| infer_appearance(&parsed.colors));

        let raw_tokens = if !parsed.token_colors_vscode.is_empty() {
            parsed.token_colors_vscode
        } else {
            parsed.token_colors
        };

        let token_colors = raw_tokens
            .into_iter()
            .filter_map(|item| {
                let scope = parse_scope_list(item.scope)?;
                let (foreground, font_style) = if let Some(settings) = item.settings {
                    (settings.foreground.or(item.color), settings.font_style.or(item.font_style))
                } else {
                    (item.color, item.font_style)
                };
                if foreground.is_none() && font_style.is_none() {
                    return None;
                }
                Some(ThemeTokenColor {
                    scope,
                    foreground,
                    font_style,
                })
            })
            .collect();

        registry.themes.push(ThemePlugin {
            id: id.clone(),
            name: parsed.name.unwrap_or(id),
            appearance,
            colors: parsed.colors,
            token_colors,
            source_path: path.display().to_string(),
        });
    }
}

fn parse_scope_list(value: Option<serde_json::Value>) -> Option<Vec<String>> {
    match value? {
        serde_json::Value::String(s) => {
            let scopes: Vec<String> = s
                .split(',')
                .map(|part| part.trim().to_string())
                .filter(|part| !part.is_empty())
                .collect();
            (!scopes.is_empty()).then_some(scopes)
        }
        serde_json::Value::Array(arr) => {
            let scopes: Vec<String> = arr
                .into_iter()
                .filter_map(|item| item.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect();
            (!scopes.is_empty()).then_some(scopes)
        }
        _ => None,
    }
}

fn infer_appearance(colors: &BTreeMap<String, String>) -> String {
    let Some(bg) = colors
        .get("editor.background")
        .or_else(|| colors.get("background"))
    else {
        return "dark".into();
    };
    let hex = bg.trim().trim_start_matches('#');
    if hex.len() >= 6
        && let (Ok(r), Ok(g), Ok(b)) = (
            u8::from_str_radix(&hex[0..2], 16),
            u8::from_str_radix(&hex[2..4], 16),
            u8::from_str_radix(&hex[4..6], 16),
        )
    {
        let luma = 0.299 * f32::from(r) + 0.587 * f32::from(g) + 0.114 * f32::from(b);
        return if luma >= 140.0 { "light".into() } else { "dark".into() };
    }
    "dark".into()
}

#[derive(Debug, Deserialize)]
struct PluginManifest {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    languages: Vec<String>,
    #[serde(default)]
    extensions: Vec<String>,
    #[serde(default)]
    lsp: Option<RawLspSection>,
    #[serde(default)]
    formatter: Option<RawFormatterSection>,
    #[serde(default)]
    grammar: Option<RawGrammarRef>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RawGrammarRef {
    Path(String),
    Table { path: String },
}

#[derive(Debug, Deserialize)]
struct RawLspSection {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    languages: Vec<String>,
    #[serde(default)]
    extensions: Vec<String>,
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    initialization_options: Option<toml::Value>,
    #[serde(default)]
    root_markers: Vec<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
    #[serde(default = "default_venv_dirs")]
    venv_dirs: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct RawFormatterSection {
    #[serde(default)]
    languages: Vec<String>,
    #[serde(default)]
    extensions: Vec<String>,
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    fix_args: Option<Vec<String>>,
    #[serde(default = "default_timeout_ms")]
    timeout_ms: u64,
}

fn load_language_manifests(dir: &Path, registry: &mut PluginRegistry) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let plugin_dir = entry.path();
        if !plugin_dir.is_dir() {
            continue;
        }
        let manifest_path = plugin_dir.join("plugin.toml");
        if !manifest_path.is_file() {
            continue;
        }
        let id = plugin_dir
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("language")
            .to_string();
        let raw = match fs::read_to_string(&manifest_path) {
            Ok(raw) => raw,
            Err(err) => {
                registry
                    .warnings
                    .push(format!("language {id}: failed to read plugin.toml: {err}"));
                continue;
            }
        };
        let manifest = match toml::from_str::<PluginManifest>(&raw) {
            Ok(manifest) => manifest,
            Err(err) => {
                registry
                    .warnings
                    .push(format!("language {id}: invalid plugin.toml: {err}"));
                continue;
            }
        };

        let shared_langs = normalize_list(manifest.languages, false);
        let shared_exts = normalize_list(manifest.extensions, true);

        let mut plugin_langs = shared_langs.clone();
        let mut plugin_exts = shared_exts.clone();

        if let Some(lsp) = manifest.lsp {
            let languages = if lsp.languages.is_empty() {
                shared_langs.clone()
            } else {
                normalize_list(lsp.languages, false)
            };
            let extensions = if lsp.extensions.is_empty() {
                shared_exts.clone()
            } else {
                normalize_list(lsp.extensions, true)
            };
            if plugin_langs.is_empty() {
                plugin_langs = languages.clone();
            }
            if plugin_exts.is_empty() {
                plugin_exts = extensions.clone();
            }
            registry.lsp_plugins.push(LspPlugin {
                id: id.clone(),
                name: lsp.name.or_else(|| manifest.name.clone()).unwrap_or_else(|| id.clone()),
                languages,
                extensions,
                command: lsp.command,
                args: lsp.args,
                initialization_options: lsp.initialization_options.map(toml_to_json),
                root_markers: lsp.root_markers,
                env: lsp.env,
                venv_dirs: lsp.venv_dirs,
                source_path: manifest_path.display().to_string(),
            });
        }

        if let Some(fmt) = manifest.formatter {
            let languages = if fmt.languages.is_empty() {
                plugin_langs.clone()
            } else {
                normalize_list(fmt.languages, false)
            };
            let extensions = if fmt.extensions.is_empty() {
                plugin_exts.clone()
            } else {
                normalize_list(fmt.extensions, true)
            };
            registry.formatter_plugins.push(FormatterPlugin {
                id: id.clone(),
                languages,
                extensions,
                command: fmt.command,
                args: fmt.args,
                fix_args: fmt.fix_args,
                timeout_ms: fmt.timeout_ms.max(1),
                source_path: manifest_path.display().to_string(),
            });
        }

        if let Some(grammar_ref) = manifest.grammar {
            let rel_path = match grammar_ref {
                RawGrammarRef::Path(path) | RawGrammarRef::Table { path } => path,
            };
            let grammar_path = plugin_dir.join(rel_path);
            match load_tm_grammar(&id, &plugin_langs, &plugin_exts, &grammar_path) {
                Ok(grammar) => registry.grammars.push(grammar),
                Err(err) => registry
                    .warnings
                    .push(format!("language {id}: grammar error: {err}")),
            }
        }
    }
}

fn load_formatter_manifests(dir: &Path, registry: &mut PluginRegistry) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let plugin_dir = entry.path();
        if !plugin_dir.is_dir() {
            continue;
        }
        let manifest_path = plugin_dir.join("plugin.toml");
        if !manifest_path.is_file() {
            continue;
        }
        let id = plugin_dir
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("formatter")
            .to_string();
        let raw = match fs::read_to_string(&manifest_path) {
            Ok(raw) => raw,
            Err(err) => {
                registry
                    .warnings
                    .push(format!("formatter {id}: failed to read plugin.toml: {err}"));
                continue;
            }
        };
        let manifest = match toml::from_str::<PluginManifest>(&raw) {
            Ok(manifest) => manifest,
            Err(err) => {
                registry
                    .warnings
                    .push(format!("formatter {id}: invalid plugin.toml: {err}"));
                continue;
            }
        };

        let Some(fmt) = manifest.formatter else {
            registry
                .warnings
                .push(format!("formatter {id}: missing [formatter] block"));
            continue;
        };
        let languages = if fmt.languages.is_empty() {
            normalize_list(manifest.languages, false)
        } else {
            normalize_list(fmt.languages, false)
        };
        let extensions = if fmt.extensions.is_empty() {
            normalize_list(manifest.extensions, true)
        } else {
            normalize_list(fmt.extensions, true)
        };
        registry.formatter_plugins.push(FormatterPlugin {
            id,
            languages,
            extensions,
            command: fmt.command,
            args: fmt.args,
            fix_args: fmt.fix_args,
            timeout_ms: fmt.timeout_ms.max(1),
            source_path: manifest_path.display().to_string(),
        });
    }
}

fn load_tm_grammar(
    id: &str,
    languages: &[String],
    extensions: &[String],
    path: &Path,
) -> Result<GrammarPlugin, String> {
    let raw = fs::read_to_string(path).map_err(|err| format!("failed to read grammar: {err}"))?;
    let json =
        serde_json::from_str::<serde_json::Value>(&raw).map_err(|err| format!("invalid JSON: {err}"))?;

    let scope_name = json
        .get("scopeName")
        .and_then(|v| v.as_str())
        .unwrap_or(id)
        .to_string();
    let repo = json.get("repository").and_then(|v| v.as_object());
    let mut rules = Vec::new();
    let mut visited = HashSet::new();

    if let Some(patterns) = json.get("patterns").and_then(|v| v.as_array()) {
        collect_tm_patterns(patterns, repo, &mut visited, &mut rules);
    }

    Ok(GrammarPlugin {
        id: id.to_string(),
        languages: languages.to_vec(),
        extensions: extensions.to_vec(),
        scope_name,
        rules,
    })
}

fn collect_tm_patterns(
    patterns: &[serde_json::Value],
    repo: Option<&serde_json::Map<String, serde_json::Value>>,
    visited: &mut HashSet<String>,
    out: &mut Vec<GrammarRule>,
) {
    for item in patterns {
        if out.len() >= MAX_GRAMMAR_RULES {
            return;
        }
        if let Some(include) = item.get("include").and_then(|v| v.as_str())
            && let Some(key) = include.strip_prefix('#')
            && visited.insert(key.to_string())
            && let Some(target) = repo.and_then(|r| r.get(key))
        {
            if let Some(sub_patterns) = target.get("patterns").and_then(|v| v.as_array()) {
                collect_tm_patterns(sub_patterns, repo, visited, out);
            } else {
                collect_tm_patterns(std::slice::from_ref(target), repo, visited, out);
            }
            continue;
        }

        if let Some(pattern) = item.get("match").and_then(|v| v.as_str())
            && let Some(scope) = item.get("name").and_then(|v| v.as_str())
        {
            out.push(GrammarRule {
                pattern: pattern.to_string(),
                scope: scope.to_string(),
            });
        } else if let Some(begin) = item.get("begin").and_then(|v| v.as_str())
            && let Some(scope) = item.get("name").and_then(|v| v.as_str())
        {
            out.push(GrammarRule {
                pattern: begin.to_string(),
                scope: scope.to_string(),
            });
        }
    }
}

fn toml_to_json(value: toml::Value) -> serde_json::Value {
    match value {
        toml::Value::String(s) => serde_json::Value::String(s),
        toml::Value::Integer(i) => serde_json::Value::Number(i.into()),
        toml::Value::Float(f) => serde_json::Number::from_f64(f)
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null),
        toml::Value::Boolean(b) => serde_json::Value::Bool(b),
        toml::Value::Datetime(dt) => serde_json::Value::String(dt.to_string()),
        toml::Value::Array(arr) => {
            serde_json::Value::Array(arr.into_iter().map(toml_to_json).collect())
        }
        toml::Value::Table(map) => {
            let mut obj = serde_json::Map::new();
            for (k, v) in map {
                obj.insert(k, toml_to_json(v));
            }
            serde_json::Value::Object(obj)
        }
    }
}

/// Resolves an LSP server binary via workspace virtualenvs, `$VIRTUAL_ENV`, or bare `PATH` name.
pub fn resolve_lsp_command(plugin: &LspPlugin, workspace_root: &Path) -> PathBuf {
    let raw = Path::new(&plugin.command);
    if raw.is_absolute() || plugin.command.contains(['/', '\\']) {
        return raw.to_path_buf();
    }

    for venv_dir in &plugin.venv_dirs {
        let candidate = venv_binary_path(&workspace_root.join(venv_dir), &plugin.command);
        if candidate.is_file() {
            return candidate;
        }
    }

    if let Some(active_venv) = env::var_os("VIRTUAL_ENV")
        && !active_venv.is_empty()
    {
        let candidate = venv_binary_path(Path::new(&active_venv), &plugin.command);
        if candidate.is_file() {
            return candidate;
        }
    }

    PathBuf::from(&plugin.command)
}

fn venv_binary_path(venv_root: &Path, command: &str) -> PathBuf {
    #[cfg(windows)]
    {
        let exe_name = if command.ends_with(".exe") {
            command.to_string()
        } else {
            format!("{command}.exe")
        };
        venv_root.join("Scripts").join(exe_name)
    }
    #[cfg(not(windows))]
    {
        venv_root.join("bin").join(command)
    }
}

/// Walks ancestors from `file_path`'s parent (bounded by `project_root`) looking for `root_markers`.
pub fn resolve_workspace_root(
    plugin: &LspPlugin,
    file_path: &Path,
    project_root: Option<&Path>,
) -> PathBuf {
    let start = file_path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .or(project_root)
        .unwrap_or_else(|| Path::new("."));

    let bound = project_root
        .and_then(|root| fs::canonicalize(root).ok())
        .or_else(|| project_root.map(Path::to_path_buf));

    if !plugin.root_markers.is_empty() {
        let mut cursor = fs::canonicalize(start).unwrap_or_else(|_| start.to_path_buf());
        loop {
            if plugin
                .root_markers
                .iter()
                .any(|marker| cursor.join(marker).exists())
            {
                return cursor;
            }
            if bound.as_deref() == Some(cursor.as_path()) {
                break;
            }
            let Some(parent) = cursor.parent() else {
                break;
            };
            if parent == cursor {
                break;
            }
            let parent_buf = parent.to_path_buf();
            if let Some(ref b) = bound
                && !parent_buf.starts_with(b)
            {
                break;
            }
            cursor = parent_buf;
        }
    }

    if let Some(root) = project_root {
        return root.to_path_buf();
    }
    start.to_path_buf()
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static NEXT_PLUGIN_TEST: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let id = NEXT_PLUGIN_TEST.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "bare-plugins-{label}-{}-{id}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn loads_themes_lsp_formatter_grammars_and_records_warnings() {
        let dir = TempDir::new("load");
        let plugins_root = dir.path();

        // Theme plugin (VS Code format).
        fs::create_dir_all(plugins_root.join("themes")).expect("create themes dir");
        fs::write(
            plugins_root.join("themes/nord-dark.json"),
            r##"{
              "name": "Nord Dark",
              "type": "dark",
              "colors": { "editor.background": "#2e3440", "editor.foreground": "#d8dee9" },
              "tokenColors": [
                { "scope": ["keyword", "storage"], "settings": { "foreground": "#81a1c1", "fontStyle": "bold" } }
              ]
            }"##,
        )
        .expect("write theme");
        fs::write(plugins_root.join("themes/broken.json"), "{ not json").expect("write broken theme");

        // Combined language plugin (`[lsp]`, `[formatter]`, and TextMate grammar).
        let py_dir = plugins_root.join("languages/python");
        fs::create_dir_all(&py_dir).expect("create python plugin dir");
        fs::write(
            py_dir.join("plugin.toml"),
            r#"
grammar = "python.tmLanguage.json"

[lsp]
languages = ["python"]
extensions = [".py"]
command = "pyright-langserver"
args = ["--stdio"]
root_markers = ["pyproject.toml"]

[lsp.initialization_options]
autoSearchPaths = true

[formatter]
languages = ["python"]
extensions = ["py"]
command = "ruff"
args = ["format", "--stdin-filename", "{file}", "-"]
fix_args = ["check", "--fix", "--stdin-filename", "{file}", "-"]
timeout_ms = 2500
"#,
        )
        .expect("write python plugin.toml");
        fs::write(
            py_dir.join("python.tmLanguage.json"),
            r##"{
              "scopeName": "source.python",
              "patterns": [{ "include": "#keywords" }, { "match": "#.*$", "name": "comment.line" }],
              "repository": {
                "keywords": {
                  "patterns": [{ "match": "\\b(def|return)\\b", "name": "keyword.control" }]
                }
              }
            }"##,
        )
        .expect("write grammar");

        // Standalone formatter plugin.
        let fmt_dir = plugins_root.join("formatters/prettier");
        fs::create_dir_all(&fmt_dir).expect("create prettier plugin dir");
        fs::write(
            fmt_dir.join("plugin.toml"),
            r#"
[formatter]
languages = ["json"]
extensions = ["json"]
command = "prettier"
args = ["--stdin-filepath", "{file}"]
"#,
        )
        .expect("write prettier plugin.toml");

        let registry = load_plugins_from(plugins_root);
        assert_eq!(registry.themes.len(), 1);
        assert_eq!(registry.themes[0].name, "Nord Dark");
        assert_eq!(registry.themes[0].appearance, "dark");
        assert_eq!(registry.themes[0].token_colors.len(), 1);
        assert_eq!(registry.themes[0].token_colors[0].foreground.as_deref(), Some("#81a1c1"));

        let lsp = registry.find_lsp("python", "/tmp/app/main.py").expect("python lsp");
        assert_eq!(lsp.command, "pyright-langserver");
        assert_eq!(
            lsp.initialization_options
                .as_ref()
                .and_then(|v| v.get("autoSearchPaths"))
                .and_then(|v| v.as_bool()),
            Some(true)
        );

        let py_fmt = registry.find_formatter("python", "/tmp/app/main.py").expect("python fmt");
        assert_eq!(py_fmt.command, "ruff");
        assert_eq!(py_fmt.timeout_ms, 2500);
        assert!(py_fmt.fix_args.is_some());

        let json_fmt = registry.find_formatter("plaintext", "/tmp/data.json").expect("json fmt");
        assert_eq!(json_fmt.command, "prettier");
        assert_eq!(json_fmt.timeout_ms, 5000);

        assert_eq!(registry.grammars.len(), 1);
        assert_eq!(registry.grammars[0].scope_name, "source.python");
        assert_eq!(registry.grammars[0].rules.len(), 2);

        assert_eq!(registry.warnings.len(), 1);
        assert!(registry.warnings[0].contains("broken"));
    }

    #[test]
    fn resolves_workspace_root_and_venv_binary() {
        let dir = TempDir::new("resolve");
        let root = dir.path();
        let pkg = root.join("services/api");
        let src = pkg.join("src");
        fs::create_dir_all(&src).expect("create src");
        fs::write(pkg.join("pyproject.toml"), "[project]\nname = \"api\"\n").expect("write marker");

        let bin_dir = if cfg!(windows) {
            pkg.join(".venv/Scripts")
        } else {
            pkg.join(".venv/bin")
        };
        fs::create_dir_all(&bin_dir).expect("create venv bin");
        let exe = bin_dir.join(if cfg!(windows) {
            "pyright-langserver.exe"
        } else {
            "pyright-langserver"
        });
        fs::write(&exe, "").expect("write stub binary");

        let plugin = LspPlugin {
            id: "python".into(),
            name: "Python".into(),
            languages: vec!["python".into()],
            extensions: vec!["py".into()],
            command: "pyright-langserver".into(),
            args: vec!["--stdio".into()],
            initialization_options: None,
            root_markers: vec!["pyproject.toml".into()],
            env: BTreeMap::new(),
            venv_dirs: vec![".venv".into(), "venv".into()],
            source_path: String::new(),
        };

        let file = src.join("main.py");
        let ws = resolve_workspace_root(&plugin, &file, Some(root));
        assert_eq!(ws, fs::canonicalize(&pkg).expect("canonical pkg"));

        let resolved_bin = resolve_lsp_command(&plugin, &ws);
        assert_eq!(resolved_bin, fs::canonicalize(&exe).expect("canonical exe"));
    }
}
