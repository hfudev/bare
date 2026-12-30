//! Shared declarative plugin catalog, installer, and managed binary resolver.
//!
//! Used by both `bare` CLI and `bare-desktop` with zero extra network crates: remote manifests
//! and official LSP/formatter releases are fetched via system `curl`, `gzip`, `tar`, or standard
//! language toolchains (`go`, `rustup`, `uv`, `npm`).

use std::collections::HashSet;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
#[cfg(unix)]
use std::sync::OnceLock;
#[cfg(unix)]
use std::time::{Duration, Instant};

use serde::Serialize;

/// Curated entry status returned to `bare plugin list` and the in-app Plugins dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CatalogItemStatus {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub description: String,
    pub installed: bool,
    pub lsp_command: Option<String>,
    pub lsp_installed: bool,
    pub formatter_command: Option<String>,
    pub formatter_installed: bool,
}

/// Summary returned after installing a built-in or remote plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InstallResult {
    pub id: String,
    pub kind: String,
    pub manifest_path: String,
    pub messages: Vec<String>,
}

/// Binary readiness entry reported by `bare doctor` and the in-app Plugins dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DoctorBinaryStatus {
    pub role: String,
    pub command: String,
    pub resolved_path: Option<String>,
    pub installed: bool,
}

/// Per-plugin status returned by `doctor_check` and `doctor_fix`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DoctorPluginStatus {
    pub id: String,
    pub name: String,
    pub installed: bool,
    pub ready: bool,
    pub binaries: Vec<DoctorBinaryStatus>,
    pub messages: Vec<String>,
    pub error: Option<String>,
}

/// Aggregate result returned by `doctor_check` and `doctor_fix`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DoctorReport {
    pub plugins: Vec<DoctorPluginStatus>,
    pub ready_count: usize,
    pub missing_count: usize,
}

struct CatalogEntry {
    id: &'static str,
    name: &'static str,
    kind: &'static str,
    description: &'static str,
    lsp_command: Option<&'static str>,
    formatter_command: Option<&'static str>,
    manifest: &'static str,
}

const CATALOG: &[CatalogEntry] = &[
    CatalogEntry {
        id: "go",
        name: "Go",
        kind: "language",
        description: "gopls (definition + callers/callees) and gofmt",
        lsp_command: Some("gopls"),
        formatter_command: Some("gofmt"),
        manifest: r#"[lsp]
languages = ["go"]
extensions = ["go"]
command = "gopls"
args = ["serve"]
root_markers = ["go.mod", "go.work"]

[formatter]
languages = ["go"]
extensions = ["go"]
command = "gofmt"
args = []
"#,
    },
    CatalogEntry {
        id: "rust",
        name: "Rust",
        kind: "language",
        description: "rust-analyzer (definition + callers/callees) and rustfmt",
        lsp_command: Some("rust-analyzer"),
        formatter_command: Some("rustfmt"),
        manifest: r#"[lsp]
languages = ["rust"]
extensions = ["rs"]
command = "rust-analyzer"
args = []
root_markers = ["Cargo.toml"]

[formatter]
languages = ["rust"]
extensions = ["rs"]
command = "rustfmt"
args = ["--edition", "2024"]
"#,
    },
    CatalogEntry {
        id: "python",
        name: "Python",
        kind: "language",
        description: "basedpyright/pyright LSP and ruff formatter",
        lsp_command: Some("basedpyright-langserver"),
        formatter_command: Some("ruff"),
        manifest: r#"[lsp]
languages = ["python"]
extensions = ["py", "pyi"]
command = "basedpyright-langserver"
args = ["--stdio"]
root_markers = ["pyproject.toml", "setup.py", "requirements.txt", ".git"]

[formatter]
languages = ["python"]
extensions = ["py", "pyi"]
command = "ruff"
args = ["format", "--stdin-filename", "{file}", "-"]
timeout_ms = 5000
"#,
    },
    CatalogEntry {
        id: "typescript",
        name: "TypeScript / JS",
        kind: "language",
        description: "typescript-language-server (definition + callers/callees)",
        lsp_command: Some("typescript-language-server"),
        formatter_command: None,
        manifest: r#"[lsp]
languages = ["typescript", "javascript"]
extensions = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"]
command = "typescript-language-server"
args = ["--stdio"]
root_markers = ["tsconfig.json", "jsconfig.json", "package.json"]
"#,
    },
    CatalogEntry {
        id: "cpp",
        name: "C / C++",
        kind: "language",
        description: "clangd (definition + callers/callees)",
        lsp_command: Some("clangd"),
        formatter_command: None,
        manifest: r#"[lsp]
languages = ["c", "cpp"]
extensions = ["c", "h", "cpp", "cc", "cxx", "hpp", "hh", "hxx"]
command = "clangd"
args = []
root_markers = ["compile_commands.json", "CMakeLists.txt", ".git"]
"#,
    },
    CatalogEntry {
        id: "yaml",
        name: "YAML",
        kind: "language",
        description: "yaml-language-server (schema & navigation)",
        lsp_command: Some("yaml-language-server"),
        formatter_command: None,
        manifest: r#"[lsp]
languages = ["yaml"]
extensions = ["yml", "yaml"]
command = "yaml-language-server"
args = ["--stdio"]
root_markers = [".git"]
"#,
    },
    CatalogEntry {
        id: "toml",
        name: "TOML",
        kind: "language",
        description: "taplo LSP and formatter",
        lsp_command: Some("taplo"),
        formatter_command: Some("taplo"),
        manifest: r#"[lsp]
languages = ["toml"]
extensions = ["toml"]
command = "taplo"
args = ["lsp", "stdio"]
root_markers = ["Cargo.toml", "pyproject.toml", ".git"]

[formatter]
languages = ["toml"]
extensions = ["toml"]
command = "taplo"
args = ["format", "-"]
"#,
    },
    CatalogEntry {
        id: "shell",
        name: "Shell / Bash",
        kind: "language",
        description: "bash-language-server (definition + references)",
        lsp_command: Some("bash-language-server"),
        formatter_command: None,
        manifest: r#"[lsp]
languages = ["shell"]
extensions = ["sh", "bash", "zsh"]
command = "bash-language-server"
args = ["start"]
root_markers = [".git"]
"#,
    },
    CatalogEntry {
        id: "json",
        name: "JSON / JSONC",
        kind: "language",
        description: "vscode-json-language-server (schema & navigation)",
        lsp_command: Some("vscode-json-language-server"),
        formatter_command: None,
        manifest: r#"[lsp]
languages = ["json"]
extensions = ["json", "jsonc"]
command = "vscode-json-language-server"
args = ["--stdio"]
root_markers = ["package.json", ".git"]
"#,
    },
    CatalogEntry {
        id: "catppuccin-mocha",
        name: "Catppuccin Mocha",
        kind: "theme",
        description: "Soft dark pastel theme",
        lsp_command: None,
        formatter_command: None,
        manifest: r##"{
  "name": "Catppuccin Mocha",
  "type": "dark",
  "colors": {
    "editor.background": "#1e1e2e",
    "editor.foreground": "#cdd6f4",
    "sideBar.background": "#181825",
    "statusBar.background": "#11111b",
    "descriptionForeground": "#a6adc8",
    "editorLineNumber.foreground": "#6c7086",
    "panel.border": "#313244",
    "focusBorder": "#cba6f7",
    "editorError.foreground": "#f38ba8",
    "editorWarning.foreground": "#f9e2af"
  },
  "tokenColors": [
    { "scope": ["comment"], "settings": { "foreground": "#6c7086", "fontStyle": "italic" } },
    { "scope": ["keyword", "storage"], "settings": { "foreground": "#cba6f7" } },
    { "scope": ["string"], "settings": { "foreground": "#a6e3a1" } },
    { "scope": ["constant.numeric", "constant.language"], "settings": { "foreground": "#fab387" } },
    { "scope": ["entity.name.function", "support.function"], "settings": { "foreground": "#89b4fa" } },
    { "scope": ["entity.name.type", "entity.name.class", "support.type"], "settings": { "foreground": "#f9e2af" } },
    { "scope": ["variable.other.property", "support.type.property-name", "entity.other.attribute-name"], "settings": { "foreground": "#94e2d5" } },
    { "scope": ["entity.name.tag"], "settings": { "foreground": "#f38ba8" } },
    { "scope": ["markup.heading"], "settings": { "foreground": "#89b4fa", "fontStyle": "bold" } },
    { "scope": ["markup.inserted"], "settings": { "foreground": "#a6e3a1" } },
    { "scope": ["markup.deleted"], "settings": { "foreground": "#f38ba8" } }
  ]
}
"##,
    },
    CatalogEntry {
        id: "tokyo-night",
        name: "Tokyo Night",
        kind: "theme",
        description: "Deep indigo night theme",
        lsp_command: None,
        formatter_command: None,
        manifest: r##"{
  "name": "Tokyo Night",
  "type": "dark",
  "colors": {
    "editor.background": "#1a1b26",
    "editor.foreground": "#c0caf5",
    "sideBar.background": "#16161e",
    "statusBar.background": "#13131a",
    "descriptionForeground": "#9aa5ce",
    "editorLineNumber.foreground": "#565f89",
    "panel.border": "#292e42",
    "focusBorder": "#7aa2f7",
    "editorError.foreground": "#f7768e",
    "editorWarning.foreground": "#e0af68"
  },
  "tokenColors": [
    { "scope": ["comment"], "settings": { "foreground": "#565f89", "fontStyle": "italic" } },
    { "scope": ["keyword", "storage"], "settings": { "foreground": "#bb9af7" } },
    { "scope": ["string"], "settings": { "foreground": "#9ece6a" } },
    { "scope": ["constant.numeric", "constant.language"], "settings": { "foreground": "#ff9e64" } },
    { "scope": ["entity.name.function", "support.function"], "settings": { "foreground": "#7aa2f7" } },
    { "scope": ["entity.name.type", "entity.name.class", "support.type"], "settings": { "foreground": "#2ac3de" } },
    { "scope": ["variable.other.property", "support.type.property-name", "entity.other.attribute-name"], "settings": { "foreground": "#73daca" } },
    { "scope": ["entity.name.tag"], "settings": { "foreground": "#f7768e" } },
    { "scope": ["markup.heading"], "settings": { "foreground": "#7aa2f7", "fontStyle": "bold" } },
    { "scope": ["markup.inserted"], "settings": { "foreground": "#9ece6a" } },
    { "scope": ["markup.deleted"], "settings": { "foreground": "#f7768e" } }
  ]
}
"##,
    },
    CatalogEntry {
        id: "github-light",
        name: "GitHub Light",
        kind: "theme",
        description: "Crisp high-contrast light theme",
        lsp_command: None,
        formatter_command: None,
        manifest: r##"{
  "name": "GitHub Light",
  "type": "light",
  "colors": {
    "editor.background": "#ffffff",
    "editor.foreground": "#1f2328",
    "sideBar.background": "#f6f8fa",
    "statusBar.background": "#eff1f3",
    "descriptionForeground": "#57606a",
    "editorLineNumber.foreground": "#8c959f",
    "panel.border": "#d0d7de",
    "focusBorder": "#0969da",
    "editorError.foreground": "#cf222e",
    "editorWarning.foreground": "#9a6700"
  },
  "tokenColors": [
    { "scope": ["comment"], "settings": { "foreground": "#6e7781", "fontStyle": "italic" } },
    { "scope": ["keyword", "storage"], "settings": { "foreground": "#cf222e" } },
    { "scope": ["string"], "settings": { "foreground": "#0a3069" } },
    { "scope": ["constant.numeric", "constant.language"], "settings": { "foreground": "#0550ae" } },
    { "scope": ["entity.name.function", "support.function"], "settings": { "foreground": "#8250df" } },
    { "scope": ["entity.name.type", "entity.name.class", "support.type"], "settings": { "foreground": "#953800" } },
    { "scope": ["variable.other.property", "support.type.property-name", "entity.other.attribute-name"], "settings": { "foreground": "#0550ae" } },
    { "scope": ["entity.name.tag"], "settings": { "foreground": "#116329" } },
    { "scope": ["markup.heading"], "settings": { "foreground": "#0550ae", "fontStyle": "bold" } },
    { "scope": ["markup.inserted"], "settings": { "foreground": "#116329" } },
    { "scope": ["markup.deleted"], "settings": { "foreground": "#82071e" } }
  ]
}
"##,
    },
];

/// Resolves `~/.config/bare` (honoring `BARE_CONFIG_DIR` and `XDG_CONFIG_HOME`).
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

    #[cfg(windows)]
    if let Some(appdata) = env::var_os("APPDATA")
        && !appdata.is_empty()
    {
        return PathBuf::from(appdata).join("bare");
    }

    env::temp_dir().join("bare-config")
}

pub fn plugins_dir_in(config_root: &Path) -> PathBuf {
    config_root.join("plugins")
}

pub fn plugins_dir() -> PathBuf {
    plugins_dir_in(&config_dir())
}

pub fn managed_bin_dir_in(config_root: &Path) -> PathBuf {
    config_root.join("bin")
}

pub fn managed_bin_dir() -> PathBuf {
    managed_bin_dir_in(&config_dir())
}

fn extra_bin_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(unix)]
    {
        if let Some(home) = env::var_os("HOME").filter(|v| !v.is_empty()) {
            let h = PathBuf::from(home);
            dirs.push(h.join(".local/bin"));
            dirs.push(h.join("go/bin"));
            dirs.push(h.join(".cargo/bin"));
            dirs.push(h.join(".volta/bin"));
            dirs.push(h.join(".asdf/shims"));
            dirs.push(h.join(".local/share/mise/shims"));
            dirs.push(h.join(".bun/bin"));
            dirs.push(h.join("bin"));
        }
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/opt/homebrew/sbin"));
        dirs.push(PathBuf::from("/opt/homebrew/opt/rustup/bin"));
        dirs.push(PathBuf::from("/usr/local/go/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from("/usr/local/sbin"));
    }
    dirs
}

#[cfg(unix)]
fn path_looks_minimal() -> bool {
    let Some(path_var) = env::var_os("PATH") else {
        return true;
    };
    let home = env::var_os("HOME").filter(|v| !v.is_empty()).map(PathBuf::from);
    let has_homebrew = env::split_paths(&path_var).any(|p| p == Path::new("/opt/homebrew/bin"));
    let has_home_entry = home
        .as_ref()
        .is_some_and(|h| env::split_paths(&path_var).any(|p| p.starts_with(h)));
    !has_homebrew && !has_home_entry
}

#[cfg(unix)]
fn login_shell_path_dirs() -> &'static [PathBuf] {
    static CACHED: OnceLock<Vec<PathBuf>> = OnceLock::new();
    CACHED.get_or_init(|| {
        if cfg!(test) || env::var_os("BARE_SKIP_SHELL_PATH").is_some() || !path_looks_minimal() {
            return Vec::new();
        }
        let shell = env::var_os("SHELL")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/bin/zsh"));
        let is_fish = shell
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n == "fish");
        let script = if is_fish {
            "printf '__BARE_PATH_START__%s__BARE_PATH_END__' (string join : $PATH)"
        } else {
            "printf '__BARE_PATH_START__%s__BARE_PATH_END__' \"$PATH\""
        };
        let Ok(mut child) = Command::new(&shell)
            .args(["-lc", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        else {
            return Vec::new();
        };

        let deadline = Instant::now() + Duration::from_millis(1500);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    if !status.success() {
                        return Vec::new();
                    }
                    break;
                }
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Vec::new();
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(_) => return Vec::new(),
            }
        }

        let Ok(output) = child.wait_with_output() else {
            return Vec::new();
        };
        let stdout = String::from_utf8_lossy(&output.stdout);
        let Some((_, after_start)) = stdout.split_once("__BARE_PATH_START__") else {
            return Vec::new();
        };
        let Some((raw_path, _)) = after_start.split_once("__BARE_PATH_END__") else {
            return Vec::new();
        };
        env::split_paths(raw_path)
            .filter(|dir| !dir.as_os_str().is_empty())
            .collect()
    })
}

/// Builds an augmented `PATH` for child LSP, formatter, and installer subprocesses.
///
/// Priority order (deduplicated): `prefix_dirs`, managed `<config>/bin`, current `$PATH`,
/// login-shell `$PATH` (Unix GUI launches only), and existing well-known toolchain directories.
pub fn augmented_path_in(config_root: &Path, prefix_dirs: &[PathBuf]) -> OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut push_unique = |dir: PathBuf| {
        if !dir.as_os_str().is_empty() && seen.insert(dir.clone()) {
            dirs.push(dir);
        }
    };

    for dir in prefix_dirs {
        push_unique(dir.clone());
    }
    push_unique(managed_bin_dir_in(config_root));
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            push_unique(dir);
        }
    }
    #[cfg(unix)]
    for dir in login_shell_path_dirs() {
        push_unique(dir.clone());
    }
    for dir in extra_bin_dirs() {
        if dir.is_dir() {
            push_unique(dir);
        }
    }

    env::join_paths(dirs)
        .unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default())
}

/// Builds an augmented `PATH` using the default `bare` config directory.
pub fn augmented_path(prefix_dirs: &[PathBuf]) -> OsString {
    augmented_path_in(&config_dir(), prefix_dirs)
}

fn executable_name(command: &str) -> String {
    #[cfg(windows)]
    {
        if command.ends_with(".exe") || command.ends_with(".cmd") {
            command.to_string()
        } else {
            format!("{command}.exe")
        }
    }
    #[cfg(not(windows))]
    {
        command.to_string()
    }
}

/// Resolves a CLI/LSP binary from `<config>/bin`, `$PATH`, and common user/Homebrew directories.
pub fn resolve_command_in(config_root: &Path, command: &str) -> Option<PathBuf> {
    let raw = Path::new(command);
    if raw.is_absolute() || command.contains(['/', '\\']) {
        return raw.is_file().then(|| raw.to_path_buf());
    }

    let name = executable_name(command);
    let managed = managed_bin_dir_in(config_root).join(&name);
    if managed.is_file() {
        return Some(managed);
    }

    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            let candidate = dir.join(&name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    #[cfg(unix)]
    for dir in login_shell_path_dirs() {
        let candidate = dir.join(&name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    for dir in extra_bin_dirs() {
        let candidate = dir.join(&name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    None
}

pub fn resolve_command(command: &str) -> Option<PathBuf> {
    resolve_command_in(&config_dir(), command)
}

fn manifest_path_for(plugins_root: &Path, kind: &str, id: &str) -> PathBuf {
    if kind == "theme" {
        plugins_root.join("themes").join(format!("{id}.json"))
    } else {
        plugins_root.join("languages").join(id).join("plugin.toml")
    }
}

/// Resolves a catalog plugin binary, including Python (`pyright-langserver`) and macOS `clangd` fallbacks.
fn resolve_catalog_binary(config_root: &Path, plugin_id: &str, command: &str) -> Option<PathBuf> {
    if let Some(found) = resolve_command_in(config_root, command) {
        return Some(found);
    }
    if plugin_id == "python" && command == "basedpyright-langserver" {
        return resolve_command_in(config_root, "pyright-langserver");
    }
    if plugin_id == "cpp" && command == "clangd" && Path::new("/usr/bin/clangd").is_file() {
        return Some(PathBuf::from("/usr/bin/clangd"));
    }
    None
}

/// Lists built-in catalog items with installation and binary readiness status.
pub fn list_catalog_in(config_root: &Path) -> Vec<CatalogItemStatus> {
    let plugins_root = plugins_dir_in(config_root);
    CATALOG
        .iter()
        .map(|entry| {
            let installed = manifest_path_for(&plugins_root, entry.kind, entry.id).is_file();
            let lsp_installed = entry
                .lsp_command
                .is_some_and(|cmd| resolve_catalog_binary(config_root, entry.id, cmd).is_some());
            let formatter_installed = entry
                .formatter_command
                .is_some_and(|cmd| resolve_catalog_binary(config_root, entry.id, cmd).is_some());

            CatalogItemStatus {
                id: entry.id.into(),
                name: entry.name.into(),
                kind: entry.kind.into(),
                description: entry.description.into(),
                installed,
                lsp_command: entry.lsp_command.map(Into::into),
                lsp_installed,
                formatter_command: entry.formatter_command.map(Into::into),
                formatter_installed,
            }
        })
        .collect()
}

pub fn list_catalog() -> Vec<CatalogItemStatus> {
    list_catalog_in(&config_dir())
}

const SEEDED_LANGUAGES_FILE: &str = ".seeded-languages.json";

/// Seeds all built-in language plugin manifests once per config directory (zero network I/O)
/// so newly shipped languages are installed by default without resurrecting removed ones.
pub fn ensure_default_language_plugins_in(config_root: &Path) -> Result<Vec<String>, String> {
    let plugins_root = plugins_dir_in(config_root);
    fs::create_dir_all(&plugins_root)
        .map_err(|err| format!("failed to create {}: {err}", plugins_root.display()))?;
    let marker_path = plugins_root.join(SEEDED_LANGUAGES_FILE);
    let mut seeded: Vec<String> = fs::read_to_string(&marker_path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();

    let mut newly_seeded = Vec::new();
    let mut marker_dirty = false;

    for entry in CATALOG.iter().filter(|item| item.kind == "language") {
        if seeded.iter().any(|id| id == entry.id) {
            continue;
        }
        let manifest_path = manifest_path_for(&plugins_root, entry.kind, entry.id);
        if !manifest_path.is_file() {
            install_plugin_in(config_root, entry.id, false)?;
            newly_seeded.push(entry.id.to_string());
        }
        seeded.push(entry.id.to_string());
        marker_dirty = true;
    }

    if marker_dirty {
        seeded.sort();
        seeded.dedup();
        let body = serde_json::to_string_pretty(&seeded)
            .map_err(|err| format!("failed to serialize {SEEDED_LANGUAGES_FILE}: {err}"))?;
        fs::write(&marker_path, format!("{body}\n"))
            .map_err(|err| format!("failed to write {}: {err}", marker_path.display()))?;
    }

    Ok(newly_seeded)
}

pub fn ensure_default_language_plugins() -> Result<Vec<String>, String> {
    ensure_default_language_plugins_in(&config_dir())
}

fn check_entry_binaries(config_root: &Path, entry: &CatalogEntry) -> Vec<DoctorBinaryStatus> {
    let mut binaries = Vec::new();
    if let Some(cmd) = entry.lsp_command {
        let resolved = resolve_catalog_binary(config_root, entry.id, cmd);
        binaries.push(DoctorBinaryStatus {
            role: "lsp".into(),
            command: cmd.into(),
            installed: resolved.is_some(),
            resolved_path: resolved.map(|p| p.display().to_string()),
        });
    }
    if let Some(cmd) = entry.formatter_command {
        let resolved = resolve_catalog_binary(config_root, entry.id, cmd);
        binaries.push(DoctorBinaryStatus {
            role: "formatter".into(),
            command: cmd.into(),
            installed: resolved.is_some(),
            resolved_path: resolved.map(|p| p.display().to_string()),
        });
    }
    binaries
}

fn select_doctor_entries(
    plugins_root: &Path,
    targets: &[String],
) -> Vec<&'static CatalogEntry> {
    if !targets.is_empty() {
        let wanted: Vec<String> = targets.iter().map(|t| t.trim().to_lowercase()).collect();
        return CATALOG
            .iter()
            .filter(|entry| entry.kind == "language" && wanted.iter().any(|w| w == entry.id))
            .collect();
    }
    CATALOG
        .iter()
        .filter(|entry| {
            entry.kind == "language"
                && manifest_path_for(plugins_root, entry.kind, entry.id).is_file()
        })
        .collect()
}

type BinaryInstallOutcome = (Vec<String>, Option<(&'static str, &'static str)>);

fn install_language_binaries(
    config_root: &Path,
    bin_dir: &Path,
    id: &str,
) -> Result<BinaryInstallOutcome, String> {
    let mut messages = Vec::new();
    let mut replacement = None;

    match id {
        "go" => {
            if let Some(found) = resolve_command_in(config_root, "gopls") {
                messages.push(format!("gopls already available at {}", found.display()));
            } else {
                messages.push(install_gopls(config_root, bin_dir)?);
            }
            if let Some(found) = resolve_command_in(config_root, "gofmt") {
                messages.push(format!("gofmt already available at {}", found.display()));
            } else {
                messages.push("gofmt not found (install Go toolchain)".into());
            }
        }
        "rust" => {
            if let Some(found) = resolve_command_in(config_root, "rust-analyzer") {
                messages.push(format!(
                    "rust-analyzer already available at {}",
                    found.display()
                ));
            } else {
                messages.push(install_rust_analyzer(config_root, bin_dir)?);
            }
            if let Some(found) = resolve_command_in(config_root, "rustfmt") {
                messages.push(format!("rustfmt already available at {}", found.display()));
            } else {
                messages.push("rustfmt not found (run: rustup component add rustfmt)".into());
            }
        }
        "python" => {
            let (chosen_cmd, msg) = install_python_lsp(config_root, bin_dir)?;
            messages.push(msg);
            if chosen_cmd != "basedpyright-langserver" {
                replacement = Some(("basedpyright-langserver", chosen_cmd));
            }
            if let Some(found) = resolve_command_in(config_root, "ruff") {
                messages.push(format!("ruff already available at {}", found.display()));
            } else {
                messages.push(install_ruff(config_root, bin_dir)?);
            }
        }
        "typescript" => {
            if let Some(found) = resolve_command_in(config_root, "typescript-language-server") {
                messages.push(format!(
                    "typescript-language-server already available at {}",
                    found.display()
                ));
            } else {
                messages.push(install_npm_tool(
                    config_root,
                    bin_dir,
                    "typescript",
                    &["typescript", "typescript-language-server"],
                    "typescript-language-server",
                )?);
            }
        }
        "yaml" => {
            if let Some(found) = resolve_command_in(config_root, "yaml-language-server") {
                messages.push(format!(
                    "yaml-language-server already available at {}",
                    found.display()
                ));
            } else {
                messages.push(install_npm_tool(
                    config_root,
                    bin_dir,
                    "yaml",
                    &["yaml-language-server"],
                    "yaml-language-server",
                )?);
            }
        }
        "toml" => {
            if let Some(found) = resolve_command_in(config_root, "taplo") {
                messages.push(format!("taplo already available at {}", found.display()));
            } else {
                messages.push(install_taplo(config_root, bin_dir)?);
            }
        }
        "shell" => {
            if let Some(found) = resolve_command_in(config_root, "bash-language-server") {
                messages.push(format!(
                    "bash-language-server already available at {}",
                    found.display()
                ));
            } else {
                messages.push(install_npm_tool(
                    config_root,
                    bin_dir,
                    "shell",
                    &["bash-language-server"],
                    "bash-language-server",
                )?);
            }
        }
        "json" => {
            if let Some(found) = resolve_command_in(config_root, "vscode-json-language-server") {
                messages.push(format!(
                    "vscode-json-language-server already available at {}",
                    found.display()
                ));
            } else {
                messages.push(install_npm_tool(
                    config_root,
                    bin_dir,
                    "json",
                    &["vscode-langservers-extracted"],
                    "vscode-json-language-server",
                )?);
            }
        }
        "cpp" => {
            if let Some(found) = resolve_command_in(config_root, "clangd") {
                messages.push(format!("clangd already available at {}", found.display()));
            } else if Path::new("/usr/bin/clangd").is_file() {
                messages.push("clangd available at /usr/bin/clangd".into());
            } else {
                messages.push(
                    "clangd not found (install Xcode Command Line Tools or llvm via Homebrew)"
                        .into(),
                );
            }
        }
        _ => {}
    }

    Ok((messages, replacement))
}

fn summarize_doctor(plugins: Vec<DoctorPluginStatus>) -> DoctorReport {
    let ready_count = plugins.iter().filter(|p| p.ready).count();
    let missing_count = plugins.len().saturating_sub(ready_count);
    DoctorReport {
        plugins,
        ready_count,
        missing_count,
    }
}

/// Checks LSP/formatter binary availability for installed language plugins (or `targets`).
pub fn doctor_check_in(config_root: &Path, targets: &[String]) -> DoctorReport {
    let plugins_root = plugins_dir_in(config_root);
    let statuses = select_doctor_entries(&plugins_root, targets)
        .into_iter()
        .map(|entry| {
            let installed = manifest_path_for(&plugins_root, entry.kind, entry.id).is_file();
            let binaries = check_entry_binaries(config_root, entry);
            let ready = binaries.iter().all(|b| b.installed);
            DoctorPluginStatus {
                id: entry.id.into(),
                name: entry.name.into(),
                installed,
                ready,
                binaries,
                messages: Vec::new(),
                error: None,
            }
        })
        .collect();
    summarize_doctor(statuses)
}

pub fn doctor_check(targets: &[String]) -> DoctorReport {
    doctor_check_in(&config_dir(), targets)
}

/// Seeds default language manifests and downloads missing LSP/formatter binaries without
/// stopping on individual plugin errors.
pub fn doctor_fix_in(config_root: &Path, targets: &[String]) -> DoctorReport {
    let _ = ensure_default_language_plugins_in(config_root);
    let plugins_root = plugins_dir_in(config_root);
    let bin_dir = managed_bin_dir_in(config_root);
    let _ = fs::create_dir_all(&bin_dir);

    let statuses = select_doctor_entries(&plugins_root, targets)
        .into_iter()
        .map(|entry| {
            let manifest_path = manifest_path_for(&plugins_root, entry.kind, entry.id);
            let mut installed = manifest_path.is_file();
            let mut messages = Vec::new();
            let mut error = None;

            if !installed
                && !targets.is_empty()
                && install_plugin_in(config_root, entry.id, false).is_ok()
            {
                installed = true;
                messages.push(format!("Installed {} manifest", entry.id));
            }

            let before = check_entry_binaries(config_root, entry);
            if before.iter().any(|b| !b.installed) {
                match install_language_binaries(config_root, &bin_dir, entry.id) {
                    Ok((install_msgs, replacement)) => {
                        messages.extend(install_msgs);
                        if let Some((from, to)) = replacement
                            && let Ok(existing) = fs::read_to_string(&manifest_path)
                            && existing.contains(from)
                        {
                            let _ = fs::write(&manifest_path, existing.replace(from, to));
                        }
                    }
                    Err(err) => {
                        error = Some(err);
                    }
                }
            }

            let binaries = check_entry_binaries(config_root, entry);
            let ready = binaries.iter().all(|b| b.installed);
            DoctorPluginStatus {
                id: entry.id.into(),
                name: entry.name.into(),
                installed,
                ready,
                binaries,
                messages,
                error,
            }
        })
        .collect();

    summarize_doctor(statuses)
}

pub fn doctor_fix(targets: &[String]) -> DoctorReport {
    doctor_fix_in(&config_dir(), targets)
}

/// Installs a built-in plugin by ID or downloads a remote `.toml` / `.json` manifest URL.
pub fn install_plugin_in(
    config_root: &Path,
    target: &str,
    install_binaries: bool,
) -> Result<InstallResult, String> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err("plugin target cannot be empty".into());
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return install_from_url(config_root, trimmed);
    }

    let key = trimmed.to_lowercase();
    let Some(entry) = CATALOG.iter().find(|item| item.id == key) else {
        let available: Vec<&str> = CATALOG.iter().map(|item| item.id).collect();
        return Err(format!(
            "unknown plugin '{trimmed}'. Available: {} (or pass an https:// URL to a .toml/.json file)",
            available.join(", ")
        ));
    };

    let plugins_root = plugins_dir_in(config_root);
    let mut messages = Vec::new();
    let mut manifest_text = entry.manifest.to_string();

    if install_binaries && entry.kind == "language" {
        let bin_dir = managed_bin_dir_in(config_root);
        fs::create_dir_all(&bin_dir)
            .map_err(|err| format!("failed to create {}: {err}", bin_dir.display()))?;

        let (install_msgs, replacement) = install_language_binaries(config_root, &bin_dir, entry.id)?;
        messages.extend(install_msgs);
        if let Some((from, to)) = replacement {
            manifest_text = manifest_text.replace(from, to);
        }
    } else if !install_binaries
        && entry.id == "python"
        && resolve_command_in(config_root, "basedpyright-langserver").is_none()
        && resolve_command_in(config_root, "pyright-langserver").is_some()
    {
        manifest_text = manifest_text.replace("basedpyright-langserver", "pyright-langserver");
    }

    let manifest_path = manifest_path_for(&plugins_root, entry.kind, entry.id);
    if let Some(parent) = manifest_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("failed to create {}: {err}", parent.display()))?;
    }
    fs::write(&manifest_path, manifest_text)
        .map_err(|err| format!("failed to write {}: {err}", manifest_path.display()))?;

    Ok(InstallResult {
        id: entry.id.into(),
        kind: entry.kind.into(),
        manifest_path: manifest_path.display().to_string(),
        messages,
    })
}

pub fn install_plugin(target: &str, install_binaries: bool) -> Result<InstallResult, String> {
    install_plugin_in(&config_dir(), target, install_binaries)
}

fn sanitize_plugin_id(raw: &str) -> Result<String, String> {
    let cleaned: String = raw
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
        .collect();
    if cleaned.is_empty() {
        return Err(format!("could not derive a valid plugin ID from '{raw}'"));
    }
    Ok(cleaned.to_lowercase())
}

fn install_from_url(config_root: &Path, url: &str) -> Result<InstallResult, String> {
    let clean_url = url.split(['?', '#']).next().unwrap_or(url);
    let file_name = clean_url.rsplit('/').next().unwrap_or_default();
    let lower = file_name.to_lowercase();

    let (kind, id) = if let Some(stem) = lower.strip_suffix(".json") {
        ("theme", sanitize_plugin_id(stem)?)
    } else if lower == "plugin.toml" {
        let parent = clean_url
            .trim_end_matches("plugin.toml")
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap_or("remote");
        ("language", sanitize_plugin_id(parent)?)
    } else if let Some(stem) = lower.strip_suffix(".toml") {
        ("language", sanitize_plugin_id(stem)?)
    } else {
        return Err("URL must point to a .toml plugin manifest or .json theme file".into());
    };

    let output = Command::new("curl")
        .args(["-fsSL", "--max-time", "20", url])
        .output()
        .map_err(|err| format!("failed to run curl: {err}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("curl failed with {}", output.status)
        } else {
            format!("download failed: {stderr}")
        });
    }

    let body = String::from_utf8(output.stdout)
        .map_err(|err| format!("downloaded file is not valid UTF-8: {err}"))?;
    if kind == "theme" {
        serde_json::from_str::<serde_json::Value>(&body)
            .map_err(|err| format!("downloaded theme is not valid JSON: {err}"))?;
    }

    let manifest_path = manifest_path_for(&plugins_dir_in(config_root), kind, &id);
    if let Some(parent) = manifest_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("failed to create {}: {err}", parent.display()))?;
    }
    fs::write(&manifest_path, body)
        .map_err(|err| format!("failed to write {}: {err}", manifest_path.display()))?;

    Ok(InstallResult {
        id,
        kind: kind.into(),
        manifest_path: manifest_path.display().to_string(),
        messages: vec![format!("Downloaded {url}")],
    })
}

/// Removes an installed language or theme plugin by ID.
pub fn remove_plugin_in(config_root: &Path, id: &str) -> Result<bool, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.contains(['/', '\\']) || trimmed == "." || trimmed == ".." {
        return Err(format!("invalid plugin ID: '{id}'"));
    }

    let plugins_root = plugins_dir_in(config_root);
    let mut removed = false;

    let lang_dir = plugins_root.join("languages").join(trimmed);
    if lang_dir.is_dir() {
        fs::remove_dir_all(&lang_dir)
            .map_err(|err| format!("failed to remove {}: {err}", lang_dir.display()))?;
        removed = true;
    }

    let theme_path = plugins_root.join("themes").join(format!("{trimmed}.json"));
    if theme_path.is_file() {
        fs::remove_file(&theme_path)
            .map_err(|err| format!("failed to remove {}: {err}", theme_path.display()))?;
        removed = true;
    }

    Ok(removed)
}

pub fn remove_plugin(id: &str) -> Result<bool, String> {
    remove_plugin_in(&config_dir(), id)
}

fn install_gopls(config_root: &Path, bin_dir: &Path) -> Result<String, String> {
    let Some(go_bin) = resolve_command_in(config_root, "go") else {
        return Err("go toolchain not found; install Go to download gopls".into());
    };
    let status = Command::new(go_bin)
        .args(["install", "golang.org/x/tools/gopls@latest"])
        .env("PATH", augmented_path_in(config_root, &[]))
        .env("GOBIN", bin_dir)
        .status()
        .map_err(|err| format!("failed to run go install: {err}"))?;
    if !status.success() {
        return Err(format!("go install gopls failed with {status}"));
    }
    Ok(format!("Installed gopls into {}", bin_dir.display()))
}

fn rust_analyzer_target() -> Option<&'static str> {
    match (env::consts::OS, env::consts::ARCH) {
        ("macos", "aarch64") => Some("aarch64-apple-darwin"),
        ("macos", "x86_64") => Some("x86_64-apple-darwin"),
        ("linux", "aarch64") => Some("aarch64-unknown-linux-gnu"),
        ("linux", "x86_64") => Some("x86_64-unknown-linux-gnu"),
        _ => None,
    }
}

fn install_rust_analyzer(config_root: &Path, bin_dir: &Path) -> Result<String, String> {
    if let Some(target) = rust_analyzer_target() {
        let url = format!(
            "https://github.com/rust-lang/rust-analyzer/releases/latest/download/rust-analyzer-{target}.gz"
        );
        let dest = bin_dir.join(executable_name("rust-analyzer"));
        let gz_path = bin_dir.join(".rust-analyzer.gz");

        let dl_ok = Command::new("curl")
            .args(["-fsSL", "--max-time", "120", "-o"])
            .arg(&gz_path)
            .arg(&url)
            .status()
            .is_ok_and(|s| s.success());

        if dl_ok {
            let unpacked = Command::new("gzip").args(["-dc"]).arg(&gz_path).output();
            let _ = fs::remove_file(&gz_path);
            if let Ok(out) = unpacked
                && out.status.success()
            {
                fs::write(&dest, out.stdout)
                    .map_err(|err| format!("failed to write {}: {err}", dest.display()))?;
                make_executable(&dest)?;
                return Ok(format!("Downloaded rust-analyzer to {}", dest.display()));
            }
        } else {
            let _ = fs::remove_file(&gz_path);
        }
    }

    if let Some(rustup) = resolve_command_in(config_root, "rustup") {
        let status = Command::new(rustup)
            .args(["component", "add", "rust-analyzer"])
            .env("PATH", augmented_path_in(config_root, &[]))
            .status()
            .map_err(|err| format!("failed to run rustup: {err}"))?;
        if status.success() {
            return Ok("Installed rust-analyzer via rustup component add".into());
        }
    }

    Err("failed to download rust-analyzer (install via rustup component add rust-analyzer)".into())
}

fn install_python_lsp(
    config_root: &Path,
    bin_dir: &Path,
) -> Result<(&'static str, String), String> {
    if let Some(found) = resolve_command_in(config_root, "basedpyright-langserver") {
        return Ok((
            "basedpyright-langserver",
            format!("basedpyright-langserver already available at {}", found.display()),
        ));
    }
    if let Some(found) = resolve_command_in(config_root, "pyright-langserver") {
        return Ok((
            "pyright-langserver",
            format!("Using existing pyright-langserver at {}", found.display()),
        ));
    }

    if let Some(uv) = resolve_command_in(config_root, "uv") {
        let status = Command::new(uv)
            .args(["tool", "install", "basedpyright"])
            .env("PATH", augmented_path_in(config_root, &[]))
            .env("UV_TOOL_BIN_DIR", bin_dir)
            .status()
            .map_err(|err| format!("failed to run uv: {err}"))?;
        if status.success() {
            return Ok((
                "basedpyright-langserver",
                format!("Installed basedpyright into {}", bin_dir.display()),
            ));
        }
    }

    if let Some(npm) = resolve_command_in(config_root, "npm") {
        let prefix = config_root.join("tools/python");
        fs::create_dir_all(&prefix)
            .map_err(|err| format!("failed to create {}: {err}", prefix.display()))?;
        let status = Command::new(npm)
            .args(["install", "--no-audit", "--no-fund", "--prefix"])
            .arg(&prefix)
            .arg("basedpyright")
            .env("PATH", augmented_path_in(config_root, &[]))
            .status()
            .map_err(|err| format!("failed to run npm: {err}"))?;
        if status.success() {
            let src = prefix.join("node_modules/.bin/basedpyright-langserver");
            let dst = bin_dir.join(executable_name("basedpyright-langserver"));
            link_or_copy(&src, &dst)?;
            return Ok((
                "basedpyright-langserver",
                format!("Installed basedpyright-langserver into {}", bin_dir.display()),
            ));
        }
    }

    Err("neither uv nor npm succeeded while installing basedpyright".into())
}

fn ruff_target() -> Option<&'static str> {
    match (env::consts::OS, env::consts::ARCH) {
        ("macos", "aarch64") => Some("aarch64-apple-darwin"),
        ("macos", "x86_64") => Some("x86_64-apple-darwin"),
        ("linux", "aarch64") => Some("aarch64-unknown-linux-gnu"),
        ("linux", "x86_64") => Some("x86_64-unknown-linux-gnu"),
        _ => None,
    }
}

fn install_ruff(config_root: &Path, bin_dir: &Path) -> Result<String, String> {
    if let Some(uv) = resolve_command_in(config_root, "uv") {
        let status = Command::new(uv)
            .args(["tool", "install", "ruff"])
            .env("PATH", augmented_path_in(config_root, &[]))
            .env("UV_TOOL_BIN_DIR", bin_dir)
            .status()
            .map_err(|err| format!("failed to run uv: {err}"))?;
        if status.success() {
            return Ok(format!("Installed ruff into {}", bin_dir.display()));
        }
    }

    if let Some(target) = ruff_target() {
        let url = format!(
            "https://github.com/astral-sh/ruff/releases/latest/download/ruff-{target}.tar.gz"
        );
        let tarball = bin_dir.join(".ruff.tar.gz");
        let dl_ok = Command::new("curl")
            .args(["-fsSL", "--max-time", "120", "-o"])
            .arg(&tarball)
            .arg(&url)
            .status()
            .is_ok_and(|s| s.success());
        if dl_ok {
            let unpacked = Command::new("tar")
                .args(["-xzf"])
                .arg(&tarball)
                .args(["--strip-components=1", "-C"])
                .arg(bin_dir)
                .arg(format!("ruff-{target}/ruff"))
                .status();
            let _ = fs::remove_file(&tarball);
            if unpacked.is_ok_and(|s| s.success()) {
                let dest = bin_dir.join(executable_name("ruff"));
                make_executable(&dest)?;
                return Ok(format!("Downloaded ruff to {}", dest.display()));
            }
        } else {
            let _ = fs::remove_file(&tarball);
        }
    }

    Err("failed to install ruff (install via uv tool install ruff or brew install ruff)".into())
}

fn install_npm_tool(
    config_root: &Path,
    bin_dir: &Path,
    tool_dir: &str,
    packages: &[&str],
    bin_name: &str,
) -> Result<String, String> {
    let Some(npm) = resolve_command_in(config_root, "npm") else {
        return Err(format!("npm not found; install Node.js to download {bin_name}"));
    };
    let prefix = config_root.join("tools").join(tool_dir);
    fs::create_dir_all(&prefix)
        .map_err(|err| format!("failed to create {}: {err}", prefix.display()))?;
    let status = Command::new(npm)
        .args(["install", "--no-audit", "--no-fund", "--prefix"])
        .arg(&prefix)
        .args(packages)
        .env("PATH", augmented_path_in(config_root, &[]))
        .status()
        .map_err(|err| format!("failed to run npm: {err}"))?;
    if !status.success() {
        return Err(format!("npm install {bin_name} failed with {status}"));
    }
    let src = prefix.join("node_modules/.bin").join(bin_name);
    let dst = bin_dir.join(executable_name(bin_name));
    link_or_copy(&src, &dst)?;
    Ok(format!("Installed {bin_name} into {}", bin_dir.display()))
}

fn taplo_target() -> Option<&'static str> {
    match (env::consts::OS, env::consts::ARCH) {
        ("macos", "aarch64") => Some("darwin-aarch64"),
        ("macos", "x86_64") => Some("darwin-x86_64"),
        ("linux", "aarch64") => Some("linux-aarch64"),
        ("linux", "x86_64") => Some("linux-x86_64"),
        _ => None,
    }
}

fn install_taplo(config_root: &Path, bin_dir: &Path) -> Result<String, String> {
    if let Some(target) = taplo_target() {
        let url = format!(
            "https://github.com/tamasfe/taplo/releases/latest/download/taplo-{target}.gz"
        );
        let dest = bin_dir.join(executable_name("taplo"));
        let gz_path = bin_dir.join(".taplo.gz");

        let dl_ok = Command::new("curl")
            .args(["-fsSL", "--max-time", "120", "-o"])
            .arg(&gz_path)
            .arg(&url)
            .status()
            .is_ok_and(|s| s.success());

        if dl_ok {
            let unpacked = Command::new("gzip").args(["-dc"]).arg(&gz_path).output();
            let _ = fs::remove_file(&gz_path);
            if let Ok(out) = unpacked
                && out.status.success()
            {
                fs::write(&dest, out.stdout)
                    .map_err(|err| format!("failed to write {}: {err}", dest.display()))?;
                make_executable(&dest)?;
                return Ok(format!("Downloaded taplo to {}", dest.display()));
            }
        } else {
            let _ = fs::remove_file(&gz_path);
        }
    }

    if let Some(cargo) = resolve_command_in(config_root, "cargo") {
        let status = Command::new(cargo)
            .args(["install", "taplo-cli", "--locked"])
            .env("PATH", augmented_path_in(config_root, &[]))
            .status()
            .map_err(|err| format!("failed to run cargo: {err}"))?;
        if status.success() {
            return Ok("Installed taplo via cargo install taplo-cli --locked".into());
        }
    }

    Err("failed to download taplo (install via brew install taplo or cargo install taplo-cli --locked)".into())
}

fn make_executable(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::Permissions::from_mode(0o755);
        fs::set_permissions(path, perms)
            .map_err(|err| format!("failed to chmod {}: {err}", path.display()))?;
    }
    let _ = path;
    Ok(())
}

fn link_or_copy(src: &Path, dst: &Path) -> Result<(), String> {
    if dst.exists() || dst.symlink_metadata().is_ok() {
        let _ = fs::remove_file(dst);
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(src, dst)
            .map_err(|err| format!("failed to link {}: {err}", dst.display()))?;
    }
    #[cfg(not(unix))]
    {
        fs::copy(src, dst).map_err(|err| format!("failed to copy {}: {err}", dst.display()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static NEXT_TEST_ID: AtomicU64 = AtomicU64::new(0);

    struct TempConfig(PathBuf);

    impl TempConfig {
        fn new(label: &str) -> Self {
            let id = NEXT_TEST_ID.fetch_add(1, Ordering::Relaxed);
            let path = env::temp_dir().join(format!(
                "bare-plugin-catalog-{label}-{}-{id}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp config");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempConfig {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn installs_lists_and_removes_catalog_plugins() {
        let cfg = TempConfig::new("lifecycle");

        let before = list_catalog_in(cfg.path());
        assert!(before.iter().any(|item| item.id == "go" && !item.installed));
        assert!(
            before
                .iter()
                .any(|item| item.id == "catppuccin-mocha" && !item.installed)
        );

        let go_res = install_plugin_in(cfg.path(), "go", false).expect("install go");
        assert_eq!(go_res.kind, "language");
        assert!(Path::new(&go_res.manifest_path).is_file());

        let theme_res =
            install_plugin_in(cfg.path(), "catppuccin-mocha", false).expect("install theme");
        assert_eq!(theme_res.kind, "theme");
        let theme_raw = fs::read_to_string(&theme_res.manifest_path).expect("read theme");
        serde_json::from_str::<serde_json::Value>(&theme_raw).expect("valid theme json");

        let mid = list_catalog_in(cfg.path());
        assert!(mid.iter().any(|item| item.id == "go" && item.installed));
        assert!(
            mid.iter()
                .any(|item| item.id == "catppuccin-mocha" && item.installed)
        );

        assert!(remove_plugin_in(cfg.path(), "go").expect("remove go"));
        assert!(!remove_plugin_in(cfg.path(), "go").expect("remove go again"));
        assert!(remove_plugin_in(cfg.path(), "catppuccin-mocha").expect("remove theme"));

        for extra_id in ["yaml", "toml", "shell", "json"] {
            assert!(
                before
                    .iter()
                    .any(|item| item.id == extra_id && !item.installed),
                "expected catalog entry {extra_id}"
            );
            let res = install_plugin_in(cfg.path(), extra_id, false).expect("install extra lsp");
            assert_eq!(res.kind, "language");
            assert!(Path::new(&res.manifest_path).is_file());
            assert!(remove_plugin_in(cfg.path(), extra_id).expect("remove extra lsp"));
        }
    }

    #[test]
    fn resolves_managed_bin_and_rejects_bad_targets() {
        let cfg = TempConfig::new("bin");
        let bin = managed_bin_dir_in(cfg.path());
        fs::create_dir_all(&bin).expect("create managed bin");
        let fake = bin.join(executable_name("bare-fake-lsp"));
        fs::write(&fake, "").expect("write fake lsp");

        assert_eq!(resolve_command_in(cfg.path(), "bare-fake-lsp"), Some(fake));
        assert!(install_plugin_in(cfg.path(), "does-not-exist", false).is_err());
        assert!(install_plugin_in(cfg.path(), "https://example.com/plugin.sh", false).is_err());
        assert!(remove_plugin_in(cfg.path(), "../escape").is_err());
    }

    #[test]
    fn seeds_default_language_plugins_once_and_respects_removal() {
        let cfg = TempConfig::new("seed");

        let seeded = ensure_default_language_plugins_in(cfg.path()).expect("seed defaults");
        for lang in [
            "go",
            "rust",
            "python",
            "typescript",
            "cpp",
            "yaml",
            "toml",
            "shell",
            "json",
        ] {
            assert!(seeded.iter().any(|id| id == lang), "expected seeded {lang}");
        }

        // Remove one plugin and ensure re-seeding does not resurrect it.
        assert!(remove_plugin_in(cfg.path(), "go").expect("remove go"));
        let again = ensure_default_language_plugins_in(cfg.path()).expect("re-seed");
        assert!(again.is_empty());
        let catalog = list_catalog_in(cfg.path());
        assert!(catalog.iter().any(|item| item.id == "go" && !item.installed));
        assert!(catalog.iter().any(|item| item.id == "rust" && item.installed));
    }

    #[test]
    fn doctor_check_reports_ready_and_missing_binaries() {
        let cfg = TempConfig::new("doctor");
        ensure_default_language_plugins_in(cfg.path()).expect("seed defaults");
        let bin = managed_bin_dir_in(cfg.path());
        fs::create_dir_all(&bin).expect("create managed bin");
        fs::write(bin.join(executable_name("taplo")), "").expect("write stub taplo");

        let report = doctor_check_in(cfg.path(), &["toml".into()]);
        assert_eq!(report.plugins.len(), 1);
        assert_eq!(report.ready_count, 1);
        assert_eq!(report.missing_count, 0);
        assert!(report.plugins[0].binaries.iter().all(|b| b.installed));

        let all = doctor_check_in(cfg.path(), &[]);
        assert_eq!(all.plugins.len(), 9);
        assert_eq!(all.ready_count + all.missing_count, 9);
    }

    #[test]
    fn augmented_path_prepends_prefix_and_managed_bin_without_duplicates() {
        let cfg = TempConfig::new("aug-path");
        let prefix = cfg.path().join("custom-bin");
        let managed = managed_bin_dir_in(cfg.path());
        let joined = augmented_path_in(cfg.path(), &[prefix.clone(), prefix.clone()]);
        let entries: Vec<PathBuf> = env::split_paths(&joined).collect();

        assert_eq!(entries.first(), Some(&prefix));
        assert_eq!(entries.get(1), Some(&managed));
        assert_eq!(
            entries.iter().filter(|p| *p == &prefix).count(),
            1,
            "duplicate prefix entry should be deduplicated"
        );
        if let Some(existing) = env::var_os("PATH") {
            for dir in env::split_paths(&existing) {
                if !dir.as_os_str().is_empty() {
                    assert!(entries.contains(&dir), "missing existing PATH entry {dir:?}");
                }
            }
        }
    }
}
