//! `.gitignore`-aware project file tree, quick open listing, text search, and file sync helpers.

use std::cmp::Ordering;
use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::path::{Component, Path, PathBuf};

use ignore::WalkBuilder;
use regex::RegexBuilder;
use serde::Serialize;

const DEFAULT_FILE_LIMIT: usize = 5_000;
const DEFAULT_SEARCH_LIMIT: usize = 200;
const MAX_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_EDITOR_FILE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_SEARCH_LINE_CHARS: usize = 400;

#[derive(Debug, Clone, Serialize)]
pub struct FileEntry {
    pub name: String,
    pub rel_path: String,
    pub abs_path: String,
    pub is_dir: bool,
    pub ignored: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProjectFile {
    pub name: String,
    pub rel_path: String,
    pub abs_path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchMatch {
    pub rel_path: String,
    pub abs_path: String,
    pub line: usize,
    pub col: usize,
    pub line_text: String,
    pub match_start: usize,
    pub match_len: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchResponse {
    pub matches: Vec<SearchMatch>,
    pub truncated: bool,
    pub files_searched: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileReadResult {
    pub path: String,
    pub content: String,
}

fn new_walker(path: &Path) -> WalkBuilder {
    let mut builder = WalkBuilder::new(path);
    builder
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .ignore(true)
        .parents(true)
        .filter_entry(|entry| entry.file_name() != ".git");
    builder
}

fn resolve_contained_dir(root_path: &str, rel_path: &str) -> Result<(PathBuf, PathBuf), String> {
    let root = fs::canonicalize(root_path)
        .map_err(|err| format!("invalid project root {root_path}: {err}"))?;
    if !root.is_dir() {
        return Err(format!("project root is not a directory: {root_path}"));
    }

    let trimmed = rel_path.trim().trim_start_matches(['/', '\\']);
    if trimmed.is_empty() || trimmed == "." {
        return Ok((root.clone(), root));
    }

    let mut candidate = root.clone();
    for component in Path::new(trimmed).components() {
        match component {
            Component::Normal(part) => candidate.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("path escapes project root: {rel_path}"));
            }
        }
    }

    let canonical_target = fs::canonicalize(&candidate)
        .map_err(|err| format!("cannot access directory {rel_path}: {err}"))?;
    if !canonical_target.starts_with(&root) {
        return Err(format!("directory escapes project root: {rel_path}"));
    }
    if !canonical_target.is_dir() {
        return Err(format!("not a directory: {rel_path}"));
    }
    Ok((root, canonical_target))
}

fn to_rel_path(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn sort_dir_entries(entries: &mut [FileEntry]) {
    entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        _ => a
            .name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name)),
    });
}

/// Lists direct children of `rel_path` inside `root_path`, showing `.gitignore`d entries dimmed
/// while keeping `.git` hidden.
pub fn list_directory(root_path: &str, rel_path: &str) -> Result<Vec<FileEntry>, String> {
    let (root, target) = resolve_contained_dir(root_path, rel_path)?;
    let non_ignored: HashSet<OsString> = new_walker(&target)
        .max_depth(Some(1))
        .build()
        .filter_map(Result::ok)
        .filter(|entry| entry.depth() == 1)
        .map(|entry| entry.file_name().to_os_string())
        .collect();

    let read_dir = fs::read_dir(&target)
        .map_err(|err| format!("failed to read directory {}: {err}", target.display()))?;
    let mut entries = Vec::new();

    for result in read_dir {
        let Ok(entry) = result else {
            continue;
        };
        let file_name = entry.file_name();
        if file_name == ".git" {
            continue;
        }
        let path = entry.path();
        let is_dir = entry
            .file_type()
            .map(|ft| ft.is_dir() || (ft.is_symlink() && path.is_dir()))
            .unwrap_or_else(|_| path.is_dir());
        let ignored = !non_ignored.contains(&file_name);
        let name = file_name.to_string_lossy().into_owned();
        entries.push(FileEntry {
            name,
            rel_path: to_rel_path(&root, &path),
            abs_path: path.display().to_string(),
            is_dir,
            ignored,
        });
    }

    sort_dir_entries(&mut entries);
    Ok(entries)
}

fn is_env_file_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    lower == ".env" || lower.starts_with(".env.")
}

/// Walks regular files under `root_path`, honoring `.gitignore` rules while also surfacing
/// `.env` / `.env.*` files inside non-ignored directories, capped at `limit`.
pub fn list_project_files(root_path: &str, limit: Option<usize>) -> Result<Vec<ProjectFile>, String> {
    let root = fs::canonicalize(root_path)
        .map_err(|err| format!("invalid project root {root_path}: {err}"))?;
    if !root.is_dir() {
        return Err(format!("project root is not a directory: {root_path}"));
    }

    let cap = limit.unwrap_or(DEFAULT_FILE_LIMIT).max(1);
    let mut files = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    for result in new_walker(&root).build() {
        let Ok(entry) = result else {
            continue;
        };
        let Some(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_file() {
            let path = entry.path().to_path_buf();
            if seen.insert(path.clone()) {
                files.push(ProjectFile {
                    name: entry.file_name().to_string_lossy().into_owned(),
                    rel_path: to_rel_path(&root, &path),
                    abs_path: path.display().to_string(),
                });
            }
        } else if ft.is_dir() {
            let Ok(dir_entries) = fs::read_dir(entry.path()) else {
                continue;
            };
            for child in dir_entries.flatten() {
                if files.len() >= cap {
                    break;
                }
                let child_name = child.file_name().to_string_lossy().into_owned();
                if !is_env_file_name(&child_name) {
                    continue;
                }
                let child_path = child.path();
                if child.file_type().is_ok_and(|cft| cft.is_file()) && seen.insert(child_path.clone())
                {
                    files.push(ProjectFile {
                        name: child_name,
                        rel_path: to_rel_path(&root, &child_path),
                        abs_path: child_path.display().to_string(),
                    });
                }
            }
        }
        if files.len() >= cap {
            break;
        }
    }

    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(files)
}

fn glob_match_ci(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.to_lowercase().chars().collect();
    let t: Vec<char> = text.to_lowercase().chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti: usize = 0;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn pattern_matches_rel_path(raw_pattern: &str, rel_path: &str) -> bool {
    let pattern = raw_pattern.trim();
    if pattern.is_empty() {
        return false;
    }
    let basename = rel_path.rsplit('/').next().unwrap_or(rel_path);
    if pattern.contains(['*', '?']) {
        glob_match_ci(pattern, rel_path) || glob_match_ci(pattern, basename)
    } else {
        rel_path.to_lowercase().contains(&pattern.to_lowercase())
    }
}

fn matches_file_filter(rel_path: &str, filter: &str) -> bool {
    let mut includes = Vec::new();
    let mut excludes = Vec::new();
    for part in filter.split(',') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(neg) = trimmed.strip_prefix('!') {
            if !neg.trim().is_empty() {
                excludes.push(neg.trim());
            }
        } else {
            includes.push(trimmed);
        }
    }
    if !includes.is_empty() && !includes.iter().any(|p| pattern_matches_rel_path(p, rel_path)) {
        return false;
    }
    if excludes.iter().any(|p| pattern_matches_rel_path(p, rel_path)) {
        return false;
    }
    true
}

/// Searches non-binary text files under `root_path` honoring `.gitignore` rules, optional regex,
/// and comma-separated include/exclude file filters (e.g. `*.rs, src/, !*.md`).
pub fn search_project_text(
    root_path: &str,
    query: &str,
    case_sensitive: bool,
    use_regex: bool,
    include_glob: Option<&str>,
    max_results: Option<usize>,
) -> Result<SearchResponse, String> {
    if query.is_empty() {
        return Ok(SearchResponse {
            matches: Vec::new(),
            truncated: false,
            files_searched: 0,
        });
    }

    let compiled_regex = if use_regex {
        Some(
            RegexBuilder::new(query)
                .case_insensitive(!case_sensitive)
                .build()
                .map_err(|err| format!("invalid regex: {err}"))?,
        )
    } else {
        None
    };

    let filter = include_glob.map(str::trim).filter(|s| !s.is_empty());

    let root = fs::canonicalize(root_path)
        .map_err(|err| format!("invalid project root {root_path}: {err}"))?;
    if !root.is_dir() {
        return Err(format!("project root is not a directory: {root_path}"));
    }

    let cap = max_results.unwrap_or(DEFAULT_SEARCH_LIMIT).max(1);
    let needle_lower = (!case_sensitive && !use_regex).then(|| query.to_lowercase());
    let mut matches = Vec::new();
    let mut truncated = false;
    let mut files_searched = 0usize;

    for result in new_walker(&root).build() {
        let Ok(entry) = result else {
            continue;
        };
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }

        let path = entry.path();
        let rel_path = to_rel_path(&root, path);
        if let Some(active_filter) = filter
            && !matches_file_filter(&rel_path, active_filter)
        {
            continue;
        }

        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.len() > MAX_SEARCH_FILE_BYTES {
            continue;
        }

        let Ok(bytes) = fs::read(path) else {
            continue;
        };
        if bytes.contains(&0) {
            continue;
        }
        let Ok(text) = std::str::from_utf8(&bytes) else {
            continue;
        };

        files_searched += 1;
        let abs_path = path.display().to_string();

        for (idx, line) in text.lines().enumerate() {
            let found = if let Some(ref re) = compiled_regex {
                re.find(line).map(|m| {
                    let start = line[..m.start()].encode_utf16().count();
                    let len = line[m.start()..m.end()].encode_utf16().count();
                    (start, len)
                })
            } else if let Some(ref lower_query) = needle_lower {
                find_utf16_case_insensitive(line, lower_query)
            } else {
                line.find(query).map(|byte_start| {
                    let start = line[..byte_start].encode_utf16().count();
                    let len = query.encode_utf16().count();
                    (start, len)
                })
            };

            if let Some((match_start, match_len)) = found {
                let line_text = truncate_line(line, MAX_SEARCH_LINE_CHARS);
                let line_utf16_len = line_text.encode_utf16().count();
                let clamped_start = match_start.min(line_utf16_len);
                let clamped_len = match_len.min(line_utf16_len.saturating_sub(clamped_start));

                matches.push(SearchMatch {
                    rel_path: rel_path.clone(),
                    abs_path: abs_path.clone(),
                    line: idx + 1,
                    col: match_start + 1,
                    line_text,
                    match_start: clamped_start,
                    match_len: clamped_len,
                });

                if matches.len() >= cap {
                    truncated = true;
                    break;
                }
            }
        }

        if truncated {
            break;
        }
    }

    Ok(SearchResponse {
        matches,
        truncated,
        files_searched,
    })
}

fn find_utf16_case_insensitive(line: &str, lower_query: &str) -> Option<(usize, usize)> {
    let lower_line = line.to_lowercase();
    let byte_start = lower_line.find(lower_query)?;
    // When lowercasing preserves character offsets (almost all text), compute exact UTF-16 slice
    // offsets against the original line.
    if lower_line.len() == line.len()
        && line.is_char_boundary(byte_start)
        && line.is_char_boundary(byte_start + lower_query.len())
    {
        let start = line[..byte_start].encode_utf16().count();
        let len = line[byte_start..byte_start + lower_query.len()]
            .encode_utf16()
            .count();
        Some((start, len))
    } else {
        let start = lower_line[..byte_start].encode_utf16().count();
        let len = lower_query.encode_utf16().count();
        Some((start, len))
    }
}

fn truncate_line(line: &str, max_chars: usize) -> String {
    if line.chars().count() <= max_chars {
        line.to_string()
    } else {
        line.chars().take(max_chars).collect()
    }
}

fn read_text_bytes(path: &Path) -> Result<Vec<u8>, String> {
    let meta = fs::metadata(path).map_err(|err| format!("failed to stat {}: {err}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("not a regular file: {}", path.display()));
    }
    if meta.len() > MAX_EDITOR_FILE_BYTES {
        return Err(format!(
            "file exceeds 10 MiB editor limit: {}",
            path.display()
        ));
    }
    let bytes =
        fs::read(path).map_err(|err| format!("failed to read {}: {err}", path.display()))?;
    if bytes.contains(&0) {
        return Err(format!("binary file is not supported: {}", path.display()));
    }
    Ok(bytes)
}

/// Reads a UTF-8 text file from disk.
pub fn read_file_text(path: &str) -> Result<FileReadResult, String> {
    let file_path = Path::new(path);
    let bytes = read_text_bytes(file_path)?;
    let content = String::from_utf8(bytes)
        .map_err(|err| format!("file is not valid UTF-8 ({path}): {err}"))?;

    Ok(FileReadResult {
        path: file_path.display().to_string(),
        content,
    })
}

/// Writes UTF-8 text to disk.
pub fn write_file_text(path: &str, content: &str) -> Result<(), String> {
    fs::write(path, content.as_bytes()).map_err(|err| format!("failed to write {path}: {err}"))
}

/// Resolves a raw file path (supporting `~` and relative paths against `base_dir`) if it exists
/// as a regular file on disk.
pub fn resolve_existing_file(raw_path: &str, base_dir: Option<&str>) -> Option<String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let expanded = bare_protocol::expand_tilde(trimmed);
    let candidate = if expanded.is_absolute() {
        expanded
    } else {
        let base = base_dir.filter(|s| !s.trim().is_empty())?;
        Path::new(base).join(expanded)
    };
    if !candidate.is_file() {
        return None;
    }
    let canon = fs::canonicalize(&candidate).unwrap_or(candidate);
    Some(canon.display().to_string())
}

fn resolve_contained_rel_path(
    root_path: &str,
    rel_path: &str,
    allow_missing_leaf: bool,
) -> Result<(PathBuf, PathBuf), String> {
    let root = fs::canonicalize(root_path)
        .map_err(|err| format!("invalid project root {root_path}: {err}"))?;
    if !root.is_dir() {
        return Err(format!("project root is not a directory: {root_path}"));
    }

    let trimmed = rel_path.trim().trim_start_matches(['/', '\\']);
    if trimmed.is_empty() || trimmed == "." {
        return Err("path cannot be project root".into());
    }

    let mut candidate = root.clone();
    let mut saw_normal = false;
    for component in Path::new(trimmed).components() {
        match component {
            Component::Normal(part) => {
                if part == ".git" {
                    return Err("cannot modify .git directory".into());
                }
                candidate.push(part);
                saw_normal = true;
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("path escapes project root: {rel_path}"));
            }
        }
    }
    if !saw_normal {
        return Err(format!("invalid path: {rel_path}"));
    }

    if allow_missing_leaf {
        let mut ancestor = candidate.parent();
        while let Some(dir) = ancestor {
            if dir.exists() {
                let canon = fs::canonicalize(dir)
                    .map_err(|err| format!("cannot access parent directory: {err}"))?;
                if !canon.starts_with(&root) {
                    return Err(format!("path escapes project root: {rel_path}"));
                }
                let suffix = candidate
                    .strip_prefix(dir)
                    .map_err(|_| format!("path escapes project root: {rel_path}"))?;
                return Ok((root, canon.join(suffix)));
            }
            if dir == root {
                break;
            }
            ancestor = dir.parent();
        }
        return Ok((root, candidate));
    }

    let meta = fs::symlink_metadata(&candidate)
        .map_err(|err| format!("cannot access {rel_path}: {err}"))?;
    if let Some(parent) = candidate.parent() {
        let canon_parent = fs::canonicalize(parent)
            .map_err(|err| format!("cannot access parent directory: {err}"))?;
        if !canon_parent.starts_with(&root) {
            return Err(format!("path escapes project root: {rel_path}"));
        }
        if meta.file_type().is_symlink() {
            let name = candidate
                .file_name()
                .ok_or_else(|| format!("invalid path: {rel_path}"))?;
            return Ok((root, canon_parent.join(name)));
        }
    }
    let canonical_target = fs::canonicalize(&candidate)
        .map_err(|err| format!("cannot access {rel_path}: {err}"))?;
    if !canonical_target.starts_with(&root) {
        return Err(format!("path escapes project root: {rel_path}"));
    }
    if canonical_target == root {
        return Err("path cannot be project root".into());
    }
    Ok((root, canonical_target))
}

fn entry_for_path(root: &Path, path: &Path, is_dir: bool) -> FileEntry {
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    FileEntry {
        name,
        rel_path: to_rel_path(root, path),
        abs_path: path.display().to_string(),
        is_dir,
        ignored: false,
    }
}

/// Creates a new empty file at `rel_path` inside `root_path` (creating parent directories).
pub fn create_file(root_path: &str, rel_path: &str) -> Result<FileEntry, String> {
    let (root, target) = resolve_contained_rel_path(root_path, rel_path, true)?;
    if target.exists() || target.symlink_metadata().is_ok() {
        return Err(format!("already exists: {rel_path}"));
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("failed to create parent directory: {err}"))?;
    }
    fs::write(&target, b"").map_err(|err| format!("failed to create file {rel_path}: {err}"))?;
    let canon = fs::canonicalize(&target).unwrap_or(target);
    Ok(entry_for_path(&root, &canon, false))
}

/// Creates a new directory at `rel_path` inside `root_path`.
pub fn create_directory(root_path: &str, rel_path: &str) -> Result<FileEntry, String> {
    let (root, target) = resolve_contained_rel_path(root_path, rel_path, true)?;
    if target.exists() || target.symlink_metadata().is_ok() {
        return Err(format!("already exists: {rel_path}"));
    }
    fs::create_dir_all(&target)
        .map_err(|err| format!("failed to create directory {rel_path}: {err}"))?;
    let canon = fs::canonicalize(&target).unwrap_or(target);
    Ok(entry_for_path(&root, &canon, true))
}

/// Renames or moves a file/directory within `root_path`.
pub fn rename_path(
    root_path: &str,
    old_rel_path: &str,
    new_rel_path: &str,
) -> Result<FileEntry, String> {
    let (root, source) = resolve_contained_rel_path(root_path, old_rel_path, false)?;
    let (_, dest) = resolve_contained_rel_path(root_path, new_rel_path, true)?;
    if source == dest {
        let is_dir = source.is_dir();
        return Ok(entry_for_path(&root, &source, is_dir));
    }
    if dest.exists() || dest.symlink_metadata().is_ok() {
        return Err(format!("destination already exists: {new_rel_path}"));
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("failed to create parent directory: {err}"))?;
    }
    fs::rename(&source, &dest)
        .map_err(|err| format!("failed to rename {old_rel_path} to {new_rel_path}: {err}"))?;
    let is_dir = fs::symlink_metadata(&dest)
        .map(|meta| meta.file_type().is_dir())
        .unwrap_or_else(|_| dest.is_dir());
    let canon = if fs::symlink_metadata(&dest).is_ok_and(|m| m.file_type().is_symlink()) {
        dest
    } else {
        fs::canonicalize(&dest).unwrap_or(dest)
    };
    Ok(entry_for_path(&root, &canon, is_dir))
}

/// Deletes a file, symlink, or directory within `root_path`.
pub fn delete_path(root_path: &str, rel_path: &str) -> Result<(), String> {
    let (_, target) = resolve_contained_rel_path(root_path, rel_path, false)?;
    let meta = fs::symlink_metadata(&target)
        .map_err(|err| format!("cannot access {rel_path}: {err}"))?;
    if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
        fs::remove_file(&target)
            .map_err(|err| format!("failed to delete {rel_path}: {err}"))
    } else {
        fs::remove_dir_all(&target)
            .map_err(|err| format!("failed to delete directory {rel_path}: {err}"))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static NEXT_TEST_DIR: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let id = NEXT_TEST_DIR.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "bare-ws-{label}-{}-{id}",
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
    fn honors_gitignore_and_hides_git_dir_across_tree_files_and_search() {
        let dir = TempDir::new("ignore");
        let root = dir.path();

        // Initialize a `.git` marker directory so `ignore` treats `.gitignore` as active.
        fs::create_dir_all(root.join(".git")).expect("create .git dir");
        fs::write(root.join(".git/config"), "needle in git\n").expect("write .git/config");
        fs::write(root.join(".gitignore"), ".env\nignored.log\nbuild/\n").expect("write .gitignore");
        fs::write(root.join(".env"), "SECRET=1\n").expect("write .env");
        fs::write(root.join("ignored.log"), "needle ignored\n").expect("write ignored.log");
        fs::create_dir_all(root.join("build")).expect("create build dir");
        fs::write(root.join("build/out.txt"), "needle build\n").expect("write build/out.txt");
        fs::create_dir_all(root.join("src")).expect("create src dir");
        fs::write(root.join("src/main.rs"), "fn main() { // Needle here\n}\n")
            .expect("write src/main.rs");

        let root_str = root.display().to_string();

        let top = list_directory(&root_str, "").expect("list root dir");
        let find_entry = |name: &str| top.iter().find(|entry| entry.name == name);
        assert!(find_entry("src").is_some_and(|e| !e.ignored));
        assert!(find_entry(".gitignore").is_some_and(|e| !e.ignored));
        assert!(find_entry(".env").is_some_and(|e| e.ignored));
        assert!(find_entry("ignored.log").is_some_and(|e| e.ignored));
        assert!(find_entry("build").is_some_and(|e| e.ignored));
        assert!(find_entry(".git").is_none());

        let build_entries = list_directory(&root_str, "build").expect("list ignored build dir");
        assert!(build_entries.iter().any(|entry| entry.name == "out.txt"));

        let files = list_project_files(&root_str, None).expect("list files");
        let rels: Vec<&str> = files.iter().map(|file| file.rel_path.as_str()).collect();
        assert!(rels.contains(&"src/main.rs"));
        assert!(rels.contains(&".env"));
        assert!(!rels.iter().any(|p| p.starts_with(".git/")));
        assert!(!rels.contains(&"ignored.log"));
        assert!(!rels.contains(&"build/out.txt"));

        let search =
            search_project_text(&root_str, "needle", false, false, None, None)
                .expect("case-insensitive search");
        assert_eq!(search.matches.len(), 1);
        assert_eq!(search.matches[0].rel_path, "src/main.rs");
        assert_eq!(search.matches[0].line, 1);

        let exact =
            search_project_text(&root_str, "needle", true, false, None, None)
                .expect("case-sensitive search");
        assert!(exact.matches.is_empty());

        let regex_res =
            search_project_text(&root_str, r"N\w+e", true, true, None, None)
                .expect("regex search");
        assert_eq!(regex_res.matches.len(), 1);
        assert!(search_project_text(&root_str, "[unclosed", false, true, None, None).is_err());

        fs::write(root.join("README.md"), "Needle in docs\n").expect("write README.md");
        let filtered_rs =
            search_project_text(&root_str, "needle", false, false, Some("*.rs"), None)
                .expect("glob include");
        assert_eq!(filtered_rs.matches.len(), 1);
        assert_eq!(filtered_rs.matches[0].rel_path, "src/main.rs");

        let filtered_excl =
            search_project_text(&root_str, "needle", false, false, Some("src/, !*.md"), None)
                .expect("include and exclude");
        assert_eq!(filtered_excl.matches.len(), 1);
        assert_eq!(filtered_excl.matches[0].rel_path, "src/main.rs");

        let filtered_no_md =
            search_project_text(&root_str, "needle", false, false, Some("!*.md"), None)
                .expect("exclude md");
        assert_eq!(filtered_no_md.matches.len(), 1);
        assert_eq!(filtered_no_md.matches[0].rel_path, "src/main.rs");

        // Guard against directory traversal.
        assert!(list_directory(&root_str, "../").is_err());
    }

    #[test]
    fn reads_and_writes_text_files() {
        let dir = TempDir::new("sync");
        let file = dir.path().join("note.txt");
        let file_str = file.display().to_string();

        write_file_text(&file_str, "hello\n").expect("write initial");
        let read = read_file_text(&file_str).expect("read initial");
        assert_eq!(read.content, "hello\n");

        let binary = dir.path().join("bin.dat");
        fs::write(&binary, b"abc\0def").expect("write binary");
        assert!(read_file_text(&binary.display().to_string()).is_err());
    }

    #[test]
    fn creates_renames_deletes_and_guards_boundaries() {
        let dir = TempDir::new("crud");
        let root = dir.path();
        fs::create_dir_all(root.join(".git")).expect("create .git");
        let root_str = root.display().to_string();

        // Guard root, traversal, and .git modifications.
        assert!(create_file(&root_str, "../escape.txt").is_err());
        assert!(create_file(&root_str, ".git/evil").is_err());
        assert!(create_directory(&root_str, ".git/hooks2").is_err());
        assert!(delete_path(&root_str, ".").is_err());
        assert!(delete_path(&root_str, ".git").is_err());

        let created_dir = create_directory(&root_str, "notes/sub").expect("create dir");
        assert!(created_dir.is_dir);
        assert_eq!(created_dir.rel_path, "notes/sub");

        let created_file = create_file(&root_str, "notes/sub/todo.md").expect("create file");
        assert!(!created_file.is_dir);
        assert!(Path::new(&created_file.abs_path).is_file());
        assert!(create_file(&root_str, "notes/sub/todo.md").is_err());

        let renamed =
            rename_path(&root_str, "notes/sub/todo.md", "notes/done.md").expect("rename file");
        assert_eq!(renamed.rel_path, "notes/done.md");
        assert!(!Path::new(&created_file.abs_path).exists());
        assert!(Path::new(&renamed.abs_path).is_file());

        delete_path(&root_str, "notes/done.md").expect("delete file");
        assert!(!Path::new(&renamed.abs_path).exists());

        delete_path(&root_str, "notes").expect("delete dir");
        assert!(!root.join("notes").exists());
    }

    #[test]
    fn resolves_existing_file_relative_and_absolute() {
        let dir = TempDir::new("resolve-file");
        let root = dir.path();
        fs::create_dir_all(root.join("src")).expect("create src");
        let file = root.join("src/lib.rs");
        fs::write(&file, "pub fn ok() {}\n").expect("write file");
        let root_str = root.display().to_string();

        let expected = fs::canonicalize(&file).expect("canonical").display().to_string();
        assert_eq!(
            resolve_existing_file("src/lib.rs", Some(&root_str)).as_deref(),
            Some(expected.as_str())
        );
        assert_eq!(
            resolve_existing_file(&file.display().to_string(), None).as_deref(),
            Some(expected.as_str())
        );
        assert!(resolve_existing_file("src/missing.rs", Some(&root_str)).is_none());
        assert!(resolve_existing_file("src", Some(&root_str)).is_none());
    }
}
