//! Non-blocking Git worktree discovery using `git -C <path> worktree list --porcelain`.

use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::Serialize;
use tokio::process::Command;

const GIT_WORKTREE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GitWorktree {
    pub path: String,
    pub name: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub is_main: bool,
    pub is_bare: bool,
    pub is_detached: bool,
    pub is_prunable: bool,
    pub exists: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GitWorktreeInfo {
    pub repo_root: String,
    pub repo_name: String,
    pub worktrees: Vec<GitWorktree>,
}

fn trim_trailing_separators(path: &str) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        if path.starts_with('/') {
            "/".into()
        } else {
            path.to_string()
        }
    } else {
        trimmed.to_string()
    }
}

fn path_basename(path: &str) -> String {
    let trimmed = trim_trailing_separators(path);
    Path::new(&trimmed)
        .file_name()
        .map(|part| part.to_string_lossy().into_owned())
        .filter(|part| !part.is_empty())
        .unwrap_or(trimmed)
}

fn short_head(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().all(|b| b == b'0') {
        return None;
    }
    Some(trimmed.chars().take(7).collect())
}

#[derive(Default)]
struct RawWorktreeBlock {
    path: Option<String>,
    branch: Option<String>,
    head: Option<String>,
    is_bare: bool,
    is_detached: bool,
    is_prunable: bool,
}

impl RawWorktreeBlock {
    fn into_worktree(self, is_main: bool) -> Option<GitWorktree> {
        let raw_path = self.path?;
        let path = trim_trailing_separators(&raw_path);
        if path.is_empty() {
            return None;
        }
        let name = path_basename(&path);
        Some(GitWorktree {
            path,
            name,
            branch: self.branch,
            head: self.head,
            is_main,
            is_bare: self.is_bare,
            is_detached: self.is_detached,
            is_prunable: self.is_prunable,
            exists: true,
        })
    }
}

/// Parses `git worktree list --porcelain` output into structured worktree entries.
pub fn parse_worktree_porcelain(stdout: &str) -> Vec<GitWorktree> {
    let mut entries = Vec::new();
    let mut current = RawWorktreeBlock::default();

    let flush = |block: &mut RawWorktreeBlock, out: &mut Vec<GitWorktree>| {
        let finished = std::mem::take(block);
        let is_main = out.is_empty();
        if let Some(entry) = finished.into_worktree(is_main) {
            out.push(entry);
        }
    };

    for raw_line in stdout.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.trim().is_empty() {
            flush(&mut current, &mut entries);
            continue;
        }
        if let Some(rest) = line.strip_prefix("worktree ") {
            if !rest.is_empty() {
                current.path = Some(rest.to_string());
            }
        } else if let Some(rest) = line.strip_prefix("HEAD ") {
            current.head = short_head(rest);
        } else if let Some(rest) = line.strip_prefix("branch ") {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                let branch = trimmed
                    .strip_prefix("refs/heads/")
                    .unwrap_or(trimmed)
                    .to_string();
                current.branch = Some(branch);
            }
        } else if line == "bare" {
            current.is_bare = true;
        } else if line == "detached" {
            current.is_detached = true;
        } else if line == "prunable" || line.starts_with("prunable ") {
            current.is_prunable = true;
        }
    }
    flush(&mut current, &mut entries);

    entries
}

fn finalize_worktree_info(parsed: Vec<GitWorktree>) -> Option<GitWorktreeInfo> {
    if parsed.is_empty() {
        return None;
    }

    let mut seen = HashSet::new();
    let mut worktrees = Vec::with_capacity(parsed.len());
    for mut entry in parsed {
        match fs::canonicalize(&entry.path) {
            Ok(canon) if canon.is_dir() => {
                entry.path = trim_trailing_separators(&canon.display().to_string());
                entry.exists = true;
            }
            _ => {
                entry.path = trim_trailing_separators(&entry.path);
                entry.exists = false;
            }
        }
        if !seen.insert(entry.path.clone()) {
            continue;
        }
        entry.name = path_basename(&entry.path);
        worktrees.push(entry);
    }

    let first = worktrees.first()?;
    let repo_root = first.path.clone();
    let base_name = path_basename(&repo_root);
    let repo_name = if first.is_bare {
        base_name
            .strip_suffix(".git")
            .filter(|stripped| !stripped.is_empty())
            .unwrap_or(&base_name)
            .to_string()
    } else {
        base_name
    };

    Some(GitWorktreeInfo {
        repo_root,
        repo_name,
        worktrees,
    })
}

async fn discover_git_worktrees_with_git_bin(
    project_root: String,
    git_bin: PathBuf,
    path_env: OsString,
) -> Option<GitWorktreeInfo> {
    let canonical_root = tokio::task::spawn_blocking(move || {
        let canon = fs::canonicalize(&project_root).ok()?;
        canon.is_dir().then(|| canon.display().to_string())
    })
    .await
    .ok()??;

    let mut cmd = Command::new(&git_bin);
    cmd.args(["-C", &canonical_root, "worktree", "list", "--porcelain"])
        .env("PATH", path_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let output = tokio::time::timeout(GIT_WORKTREE_TIMEOUT, cmd.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }

    let stdout = String::from_utf8(output.stdout).ok()?;
    let parsed = parse_worktree_porcelain(&stdout);
    tokio::task::spawn_blocking(move || finalize_worktree_info(parsed))
        .await
        .ok()?
}

/// Discovers Git worktrees for `project_root` with an augmented `PATH` for GUI launches.
///
/// Silently returns `None` for non-git directories, missing `git`, timeouts, or unreadable paths.
pub async fn discover_git_worktrees(project_root: String) -> Option<GitWorktreeInfo> {
    let (git_bin, path_env) = tokio::task::spawn_blocking(|| {
        let git_bin = bare_protocol::plugins::resolve_command("git")
            .unwrap_or_else(|| PathBuf::from("git"));
        let mut prefix_dirs = Vec::new();
        if let Some(parent) = git_bin.parent()
            && !parent.as_os_str().is_empty()
        {
            prefix_dirs.push(parent.to_path_buf());
        }
        let path_env = bare_protocol::plugins::augmented_path(&prefix_dirs);
        (git_bin, path_env)
    })
    .await
    .ok()?;

    discover_git_worktrees_with_git_bin(project_root, git_bin, path_env).await
}

#[cfg(test)]
mod tests {
    use std::process::Command as StdCommand;
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static NEXT_GIT_TEST_DIR: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let id = NEXT_GIT_TEST_DIR.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "bare-git-{label}-{}-{id}",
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

    fn run_git(dir: &Path, args: &[&str]) -> String {
        let output = StdCommand::new("git")
            .args([
                "-c",
                "user.name=BareTest",
                "-c",
                "user.email=test@bare.local",
                "-c",
                "commit.gpgsign=false",
                "-c",
                "init.defaultBranch=main",
            ])
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .expect("spawn git");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn init_committed_repo(dir: &Path) {
        fs::create_dir_all(dir).expect("create repo dir");
        run_git(dir, &["init"]);
        fs::write(dir.join("README.md"), "hello\n").expect("write readme");
        run_git(dir, &["add", "README.md"]);
        run_git(dir, &["commit", "-m", "initial commit"]);
    }

    #[test]
    fn parses_porcelain_main_linked_detached_bare_prunable_and_spaces() {
        assert!(parse_worktree_porcelain("").is_empty());
        assert!(parse_worktree_porcelain("\n\r\n   \n").is_empty());

        let sample = concat!(
            "worktree /repos/my repo\r\n",
            "HEAD 0123456789abcdef0123456789abcdef01234567\r\n",
            "branch refs/heads/feat/nested-branch\r\n",
            "\r\n",
            "worktree /repos/detached wt\n",
            "HEAD abcdef0123456789abcdef0123456789abcdef01\n",
            "detached\n",
            "locked reason text\n",
            "\n",
            "worktree /repos/unborn\n",
            "HEAD 0000000000000000000000000000000000000000\n",
            "branch refs/heads/main\n",
            "\n",
            "worktree /repos/bare.git\n",
            "bare\n",
            "\n",
            "worktree /repos/gone\n",
            "HEAD 1111111222222233333333444444445555555566\n",
            "branch refs/heads/old\n",
            "prunable gitdir file points to non-existent location\n",
            "\n",
            "HEAD 9999999999999999999999999999999999999999\n",
            "branch refs/heads/ignored-no-worktree-line"
        );

        let parsed = parse_worktree_porcelain(sample);
        assert_eq!(parsed.len(), 5);

        assert_eq!(parsed[0].path, "/repos/my repo");
        assert_eq!(parsed[0].name, "my repo");
        assert_eq!(parsed[0].branch.as_deref(), Some("feat/nested-branch"));
        assert_eq!(parsed[0].head.as_deref(), Some("0123456"));
        assert!(parsed[0].is_main);
        assert!(!parsed[0].is_bare);
        assert!(!parsed[0].is_detached);
        assert!(!parsed[0].is_prunable);

        assert_eq!(parsed[1].path, "/repos/detached wt");
        assert_eq!(parsed[1].branch, None);
        assert_eq!(parsed[1].head.as_deref(), Some("abcdef0"));
        assert!(!parsed[1].is_main);
        assert!(parsed[1].is_detached);

        assert_eq!(parsed[2].head, None);
        assert_eq!(parsed[2].branch.as_deref(), Some("main"));

        assert!(parsed[3].is_bare);
        assert_eq!(parsed[3].name, "bare.git");

        assert!(parsed[4].is_prunable);
        assert_eq!(parsed[4].branch.as_deref(), Some("old"));
    }

    #[tokio::test]
    async fn discovers_real_git_repo_and_linked_worktrees_across_symlinks() {
        let tmp = TempDir::new("real");
        let main_dir = tmp.path().join("alpha");
        let linked_dir = tmp.path().join("wt-feature");
        let detached_dir = tmp.path().join("wt-detached");
        let symlink_dir = tmp.path().join("alpha-link");
        init_committed_repo(&main_dir);
        run_git(
            &main_dir,
            &["worktree", "add", "-b", "feat/menu", linked_dir.to_str().unwrap()],
        );
        run_git(
            &main_dir,
            &["worktree", "add", "--detach", detached_dir.to_str().unwrap()],
        );
        #[cfg(unix)]
        std::os::unix::fs::symlink(&main_dir, &symlink_dir).expect("create symlink");

        let from_main = discover_git_worktrees(main_dir.display().to_string())
            .await
            .expect("main discovery");
        let from_linked = discover_git_worktrees(linked_dir.display().to_string())
            .await
            .expect("linked discovery");
        assert_eq!(from_main, from_linked);

        #[cfg(unix)]
        {
            let from_symlink = discover_git_worktrees(symlink_dir.display().to_string())
                .await
                .expect("symlink discovery");
            assert_eq!(from_main, from_symlink);
        }

        let canon_main = fs::canonicalize(&main_dir).unwrap().display().to_string();
        assert_eq!(from_main.repo_root, canon_main);
        assert_eq!(from_main.repo_name, "alpha");
        assert_eq!(from_main.worktrees.len(), 3);
        assert!(from_main.worktrees[0].is_main);
        assert_eq!(from_main.worktrees[0].branch.as_deref(), Some("main"));
        assert!(
            from_main
                .worktrees
                .iter()
                .any(|wt| !wt.is_main && wt.branch.as_deref() == Some("feat/menu") && wt.exists)
        );
        assert!(
            from_main
                .worktrees
                .iter()
                .any(|wt| !wt.is_main && wt.is_detached && wt.head.is_some() && wt.exists)
        );
    }

    #[tokio::test]
    async fn handles_missing_prunable_worktree_non_git_dir_and_missing_git() {
        let tmp = TempDir::new("edge");
        let repo_dir = tmp.path().join("repo");
        let gone_dir = tmp.path().join("wt-gone");
        let non_git_dir = tmp.path().join("plain");
        fs::create_dir_all(&non_git_dir).expect("create plain dir");
        init_committed_repo(&repo_dir);
        run_git(
            &repo_dir,
            &["worktree", "add", "-b", "old-branch", gone_dir.to_str().unwrap()],
        );
        fs::remove_dir_all(&gone_dir).expect("remove linked worktree");

        let info = discover_git_worktrees(repo_dir.display().to_string())
            .await
            .expect("discovery with missing wt");
        let gone = info
            .worktrees
            .iter()
            .find(|wt| wt.branch.as_deref() == Some("old-branch"))
            .expect("missing worktree entry");
        assert!(!gone.exists);

        assert!(discover_git_worktrees(non_git_dir.display().to_string()).await.is_none());
        assert!(
            discover_git_worktrees(tmp.path().join("does-not-exist").display().to_string())
                .await
                .is_none()
        );
        assert!(
            discover_git_worktrees_with_git_bin(
                repo_dir.display().to_string(),
                PathBuf::from("/nonexistent/bare-missing-git"),
                OsString::new(),
            )
            .await
            .is_none()
        );
    }

    #[tokio::test]
    async fn handles_bare_repo_with_linked_worktrees() {
        let tmp = TempDir::new("bare");
        let seed_dir = tmp.path().join("seed");
        let bare_dir = tmp.path().join("demo.git");
        let wt1_dir = tmp.path().join("demo-main");
        let wt2_dir = tmp.path().join("demo-feat");
        init_committed_repo(&seed_dir);

        let clone = StdCommand::new("git")
            .args([
                "clone",
                "--bare",
                seed_dir.to_str().unwrap(),
                bare_dir.to_str().unwrap(),
            ])
            .output()
            .expect("clone bare");
        assert!(clone.status.success());

        run_git(&bare_dir, &["worktree", "add", wt1_dir.to_str().unwrap(), "main"]);
        run_git(
            &bare_dir,
            &["worktree", "add", "-b", "feat/x", wt2_dir.to_str().unwrap()],
        );

        let from_wt1 = discover_git_worktrees(wt1_dir.display().to_string())
            .await
            .expect("bare wt1");
        let from_wt2 = discover_git_worktrees(wt2_dir.display().to_string())
            .await
            .expect("bare wt2");
        assert_eq!(from_wt1, from_wt2);

        let canon_bare = fs::canonicalize(&bare_dir).unwrap().display().to_string();
        assert_eq!(from_wt1.repo_root, canon_bare);
        assert_eq!(from_wt1.repo_name, "demo");
        assert!(from_wt1.worktrees[0].is_bare);
        assert_eq!(from_wt1.worktrees.len(), 3);
    }
}
