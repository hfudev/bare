//! `.gitignore`-aware project file tree, quick open listing, text search, and file sync helpers.

use std::cmp::Ordering;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use ignore::WalkBuilder;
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
    pub mtime_ms: Option<u64>,
    pub content_hash: String,
    pub byte_len: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileMeta {
    pub mtime_ms: Option<u64>,
    pub content_hash: String,
    pub byte_len: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FileChangeStatus {
    Unchanged,
    Missing,
    Changed {
        content: String,
        mtime_ms: Option<u64>,
        content_hash: String,
        byte_len: u64,
    },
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

/// Lists direct children of `rel_path` inside `root_path`, honoring `.gitignore` rules.
pub fn list_directory(root_path: &str, rel_path: &str) -> Result<Vec<FileEntry>, String> {
    let (root, target) = resolve_contained_dir(root_path, rel_path)?;
    let mut entries = Vec::new();

    for result in new_walker(&target).max_depth(Some(1)).build() {
        let Ok(entry) = result else {
            continue;
        };
        if entry.depth() == 0 {
            continue;
        }
        let path = entry.path();
        let is_dir = entry
            .file_type()
            .map(|ft| ft.is_dir())
            .unwrap_or_else(|| path.is_dir());
        let name = entry.file_name().to_string_lossy().into_owned();
        entries.push(FileEntry {
            name,
            rel_path: to_rel_path(&root, path),
            abs_path: path.display().to_string(),
            is_dir,
        });
    }

    sort_dir_entries(&mut entries);
    Ok(entries)
}

/// Walks regular files under `root_path`, honoring `.gitignore` rules, capped at `limit`.
pub fn list_project_files(root_path: &str, limit: Option<usize>) -> Result<Vec<ProjectFile>, String> {
    let root = fs::canonicalize(root_path)
        .map_err(|err| format!("invalid project root {root_path}: {err}"))?;
    if !root.is_dir() {
        return Err(format!("project root is not a directory: {root_path}"));
    }

    let cap = limit.unwrap_or(DEFAULT_FILE_LIMIT).max(1);
    let mut files = Vec::new();

    for result in new_walker(&root).build() {
        let Ok(entry) = result else {
            continue;
        };
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let path = entry.path();
        files.push(ProjectFile {
            name: entry.file_name().to_string_lossy().into_owned(),
            rel_path: to_rel_path(&root, path),
            abs_path: path.display().to_string(),
        });
        if files.len() >= cap {
            break;
        }
    }

    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(files)
}

/// Searches non-binary text files under `root_path` honoring `.gitignore` rules.
pub fn search_project_text(
    root_path: &str,
    query: &str,
    case_sensitive: bool,
    max_results: Option<usize>,
) -> Result<SearchResponse, String> {
    if query.is_empty() {
        return Ok(SearchResponse {
            matches: Vec::new(),
            truncated: false,
            files_searched: 0,
        });
    }

    let root = fs::canonicalize(root_path)
        .map_err(|err| format!("invalid project root {root_path}: {err}"))?;
    if !root.is_dir() {
        return Err(format!("project root is not a directory: {root_path}"));
    }

    let cap = max_results.unwrap_or(DEFAULT_SEARCH_LIMIT).max(1);
    let needle_lower = (!case_sensitive).then(|| query.to_lowercase());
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
        let rel_path = to_rel_path(&root, path);
        let abs_path = path.display().to_string();

        for (idx, line) in text.lines().enumerate() {
            let found = if let Some(ref lower_query) = needle_lower {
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

fn metadata_mtime_ms(meta: &fs::Metadata) -> Option<u64> {
    let modified = meta.modified().ok()?;
    let duration = modified.duration_since(UNIX_EPOCH).ok()?;
    u64::try_from(duration.as_millis()).ok()
}

/// Computes a fast deterministic 64-bit FNV-1a + length content fingerprint.
pub fn compute_content_hash(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}:{:x}", bytes.len())
}

fn read_text_bytes(path: &Path) -> Result<(Vec<u8>, Option<u64>), String> {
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
    Ok((bytes, metadata_mtime_ms(&meta)))
}

/// Reads a UTF-8 text file along with its modification timestamp and content fingerprint.
pub fn read_file_text(path: &str) -> Result<FileReadResult, String> {
    let file_path = Path::new(path);
    let (bytes, mtime_ms) = read_text_bytes(file_path)?;
    let byte_len = bytes.len() as u64;
    let content_hash = compute_content_hash(&bytes);
    let content = String::from_utf8(bytes)
        .map_err(|err| format!("file is not valid UTF-8 ({path}): {err}"))?;

    Ok(FileReadResult {
        path: file_path.display().to_string(),
        content,
        mtime_ms,
        content_hash,
        byte_len,
    })
}

/// Writes UTF-8 text to disk and returns the updated file metadata.
pub fn write_file_text(path: &str, content: &str) -> Result<FileMeta, String> {
    let file_path = Path::new(path);
    let bytes = content.as_bytes();
    fs::write(file_path, bytes).map_err(|err| format!("failed to write {path}: {err}"))?;
    let mtime_ms = fs::metadata(file_path).ok().and_then(|meta| metadata_mtime_ms(&meta));
    Ok(FileMeta {
        mtime_ms,
        content_hash: compute_content_hash(bytes),
        byte_len: bytes.len() as u64,
    })
}

/// Checks whether a file changed on disk compared to the editor's last known mtime and hash.
pub fn stat_file_change(
    path: &str,
    known_mtime_ms: Option<u64>,
    known_hash: Option<&str>,
) -> Result<FileChangeStatus, String> {
    let file_path = Path::new(path);
    let meta = match fs::metadata(file_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(FileChangeStatus::Missing);
        }
        Err(err) => return Err(format!("failed to stat {path}: {err}")),
    };

    let current_mtime = metadata_mtime_ms(&meta);
    if known_mtime_ms.is_some() && current_mtime == known_mtime_ms {
        return Ok(FileChangeStatus::Unchanged);
    }

    let (bytes, mtime_ms) = read_text_bytes(file_path)?;
    let byte_len = bytes.len() as u64;
    let content_hash = compute_content_hash(&bytes);
    if known_hash == Some(content_hash.as_str()) {
        return Ok(FileChangeStatus::Unchanged);
    }

    let content = String::from_utf8(bytes)
        .map_err(|err| format!("file is not valid UTF-8 ({path}): {err}"))?;
    Ok(FileChangeStatus::Changed {
        content,
        mtime_ms,
        content_hash,
        byte_len,
    })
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
        fs::write(root.join(".gitignore"), "ignored.log\nbuild/\n").expect("write .gitignore");
        fs::write(root.join("ignored.log"), "needle ignored\n").expect("write ignored.log");
        fs::create_dir_all(root.join("build")).expect("create build dir");
        fs::write(root.join("build/out.txt"), "needle build\n").expect("write build/out.txt");
        fs::create_dir_all(root.join("src")).expect("create src dir");
        fs::write(root.join("src/main.rs"), "fn main() { // Needle here\n}\n")
            .expect("write src/main.rs");

        let root_str = root.display().to_string();

        let top = list_directory(&root_str, "").expect("list root dir");
        let top_names: Vec<&str> = top.iter().map(|entry| entry.name.as_str()).collect();
        assert!(top_names.contains(&"src"));
        assert!(top_names.contains(&".gitignore"));
        assert!(!top_names.contains(&".git"));
        assert!(!top_names.contains(&"build"));
        assert!(!top_names.contains(&"ignored.log"));

        let files = list_project_files(&root_str, None).expect("list files");
        let rels: Vec<&str> = files.iter().map(|file| file.rel_path.as_str()).collect();
        assert!(rels.contains(&"src/main.rs"));
        assert!(!rels.iter().any(|p| p.starts_with(".git/")));
        assert!(!rels.contains(&"ignored.log"));
        assert!(!rels.contains(&"build/out.txt"));

        let search =
            search_project_text(&root_str, "needle", false, None).expect("case-insensitive search");
        assert_eq!(search.matches.len(), 1);
        assert_eq!(search.matches[0].rel_path, "src/main.rs");
        assert_eq!(search.matches[0].line, 1);

        let exact =
            search_project_text(&root_str, "needle", true, None).expect("case-sensitive search");
        assert!(exact.matches.is_empty());

        // Guard against directory traversal.
        assert!(list_directory(&root_str, "../").is_err());
    }

    #[test]
    fn reads_writes_and_detects_external_changes_and_deletion() {
        let dir = TempDir::new("sync");
        let file = dir.path().join("note.txt");
        let file_str = file.display().to_string();

        let meta = write_file_text(&file_str, "hello\n").expect("write initial");
        let read = read_file_text(&file_str).expect("read initial");
        assert_eq!(read.content, "hello\n");
        assert_eq!(read.content_hash, meta.content_hash);

        let unchanged = stat_file_change(&file_str, read.mtime_ms, Some(&read.content_hash))
            .expect("stat unchanged");
        assert!(matches!(unchanged, FileChangeStatus::Unchanged));

        // Force hash comparison by passing no known mtime and verify identical bytes stay unchanged.
        let same_hash =
            stat_file_change(&file_str, None, Some(&read.content_hash)).expect("stat same hash");
        assert!(matches!(same_hash, FileChangeStatus::Unchanged));

        // Mutate externally and verify `Changed` reports the new text.
        fs::write(&file, "externally updated\n").expect("external write");
        let changed = stat_file_change(&file_str, None, Some(&read.content_hash))
            .expect("stat changed");
        match changed {
            FileChangeStatus::Changed { content, .. } => {
                assert_eq!(content, "externally updated\n");
            }
            other => panic!("expected Changed, got {other:?}"),
        }

        fs::remove_file(&file).expect("remove file");
        let missing = stat_file_change(&file_str, None, Some(&read.content_hash))
            .expect("stat missing");
        assert!(matches!(missing, FileChangeStatus::Missing));
    }
}
