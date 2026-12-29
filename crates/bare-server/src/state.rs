//! In-memory registry of open projects and persistent terminals, with disk-backed project metadata.

use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use bare_protocol::{Endpoint, OpenTarget, ProjectInfo, SOCKET_ENV_VAR, TerminalInfo};
use directories::ProjectDirs;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::broadcast;

use crate::terminal::{TerminalError, TerminalSession};

const MAX_PENDING_HANDOFFS: usize = 8;

#[derive(Debug, Error)]
pub enum StateError {
    #[error("project path is not an existing directory: {0}")]
    InvalidProjectPath(String),
    #[error("unknown project: {0}")]
    ProjectNotFound(String),
    #[error("unknown terminal: {0}")]
    TerminalNotFound(String),
    #[error("terminal {terminal_id} does not belong to project {project_id}")]
    TerminalWrongProject {
        project_id: String,
        terminal_id: String,
    },
    #[error("invalid working directory: {0}")]
    InvalidCwd(String),
    #[error(transparent)]
    Terminal(#[from] TerminalError),
    #[error("state I/O error: {0}")]
    Io(#[from] io::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedProject {
    id: String,
    name: String,
    root_path: String,
}

#[derive(Debug, Clone)]
struct ProjectRecord {
    id: String,
    name: String,
    root_path: String,
    active_terminal_id: Option<String>,
}

struct Inner {
    projects: Vec<ProjectRecord>,
    terminals: Vec<Arc<TerminalSession>>,
    next_project_id: u64,
    next_terminal_id: u64,
}

/// Thread-safe daemon state shared across async IPC client tasks.
///
/// Lock holds stay brief and synchronous — callers never hold this mutex across `.await` or
/// while killing child PTY processes.
pub struct ServerState {
    inner: Mutex<Inner>,
    store_path: PathBuf,
    handoff_tx: broadcast::Sender<OpenTarget>,
    gui_subscribers: AtomicUsize,
    pending_handoffs: Mutex<Vec<OpenTarget>>,
}

/// Decrements the live GUI subscriber counter when a `SubscribeGuiEvents` stream closes.
pub struct GuiSubscriberGuard<'a> {
    counter: &'a AtomicUsize,
}

impl Drop for GuiSubscriberGuard<'_> {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::AcqRel);
    }
}

impl ServerState {
    /// Initializes daemon state and restores previously open projects whose paths still exist.
    pub fn load(endpoint: &Endpoint) -> Self {
        let store_path = resolve_store_path(endpoint);
        let (projects, next_project_id) = load_persisted_projects(&store_path);
        let (handoff_tx, _handoff_rx) = broadcast::channel(32);

        Self {
            inner: Mutex::new(Inner {
                projects,
                terminals: Vec::new(),
                next_project_id,
                next_terminal_id: 1,
            }),
            store_path,
            handoff_tx,
            gui_subscribers: AtomicUsize::new(0),
            pending_handoffs: Mutex::new(Vec::new()),
        }
    }

    /// Delivers a CLI open target to live GUI subscribers, or queues it until one attaches.
    pub fn handoff_open(&self, target: OpenTarget) -> bool {
        if self.gui_subscribers.load(Ordering::Acquire) > 0
            && self.handoff_tx.send(target.clone()).is_ok()
        {
            return true;
        }
        let mut pending = lock_unpoisoned(&self.pending_handoffs);
        if pending.len() >= MAX_PENDING_HANDOFFS {
            let overflow = pending.len() + 1 - MAX_PENDING_HANDOFFS;
            pending.drain(0..overflow);
        }
        pending.push(target);
        false
    }

    /// Registers a GUI handoff stream and drains any queued targets atomically.
    pub fn attach_gui_subscriber(
        &self,
    ) -> (
        GuiSubscriberGuard<'_>,
        Vec<OpenTarget>,
        broadcast::Receiver<OpenTarget>,
    ) {
        let rx = self.handoff_tx.subscribe();
        self.gui_subscribers.fetch_add(1, Ordering::AcqRel);
        let pending = std::mem::take(&mut *lock_unpoisoned(&self.pending_handoffs));
        (
            GuiSubscriberGuard {
                counter: &self.gui_subscribers,
            },
            pending,
            rx,
        )
    }

    pub fn counts(&self) -> (usize, usize) {
        let inner = lock_unpoisoned(&self.inner);
        (inner.projects.len(), inner.terminals.len())
    }

    pub fn list_projects(&self) -> Vec<ProjectInfo> {
        let inner = lock_unpoisoned(&self.inner);
        inner
            .projects
            .iter()
            .map(|project| project_info(&inner, project))
            .collect()
    }

    /// Registers a project by canonical directory path (idempotent if already open).
    pub fn open_project(&self, raw_path: &str) -> Result<ProjectInfo, StateError> {
        let expanded = bare_protocol::expand_tilde(raw_path.trim());
        let canonical = fs::canonicalize(&expanded)
            .map_err(|_| StateError::InvalidProjectPath(raw_path.into()))?;
        if !canonical.is_dir() {
            return Err(StateError::InvalidProjectPath(raw_path.into()));
        }
        let root_path = canonical.display().to_string();

        let (info, to_persist) = {
            let mut inner = lock_unpoisoned(&self.inner);
            if let Some(existing) = inner.projects.iter().find(|p| p.root_path == root_path) {
                return Ok(project_info(&inner, existing));
            }

            let id = format!("p{}", inner.next_project_id);
            inner.next_project_id += 1;
            let name = canonical
                .file_name()
                .map(|part| part.to_string_lossy().into_owned())
                .filter(|part| !part.is_empty())
                .unwrap_or_else(|| root_path.clone());

            let record = ProjectRecord {
                id,
                name,
                root_path,
                active_terminal_id: None,
            };
            let info = project_info(&inner, &record);
            inner.projects.push(record);
            (info, snapshot_persisted(&inner))
        };

        let _ = persist_projects(&self.store_path, &to_persist);
        Ok(info)
    }

    /// Removes a project from the registry and optionally kills all of its terminals.
    pub fn close_project(&self, project_id: &str, kill_terminals: bool) -> Result<(), StateError> {
        let (removed_terminals, to_persist) = {
            let mut inner = lock_unpoisoned(&self.inner);
            let Some(pos) = inner.projects.iter().position(|p| p.id == project_id) else {
                return Err(StateError::ProjectNotFound(project_id.into()));
            };
            inner.projects.remove(pos);

            let mut removed = Vec::new();
            if kill_terminals {
                let mut i = 0;
                while i < inner.terminals.len() {
                    if inner.terminals[i].project_id() == project_id {
                        removed.push(inner.terminals.remove(i));
                    } else {
                        i += 1;
                    }
                }
            }
            (removed, snapshot_persisted(&inner))
        };

        let _ = persist_projects(&self.store_path, &to_persist);
        for session in removed_terminals {
            session.kill();
        }
        Ok(())
    }

    /// Spawns a persistent terminal inside `project_id` and marks it active.
    pub fn create_terminal(
        &self,
        project_id: &str,
        cols: u16,
        rows: u16,
        cwd: Option<&str>,
    ) -> Result<TerminalInfo, StateError> {
        let (terminal_id, resolved_cwd) = {
            let mut inner = lock_unpoisoned(&self.inner);
            let Some(project) = inner.projects.iter().find(|p| p.id == project_id) else {
                return Err(StateError::ProjectNotFound(project_id.into()));
            };

            let target = match cwd {
                Some(raw) if !raw.trim().is_empty() => bare_protocol::expand_tilde(raw.trim()),
                _ => PathBuf::from(&project.root_path),
            };
            if !target.is_dir() {
                return Err(StateError::InvalidCwd(target.display().to_string()));
            }

            let id = format!("t{}", inner.next_terminal_id);
            inner.next_terminal_id += 1;
            (id, target)
        };

        let session =
            TerminalSession::spawn(terminal_id.clone(), project_id.into(), cols, rows, &resolved_cwd)?;
        let info = session.info();

        let mut inner = lock_unpoisoned(&self.inner);
        let Some(project) = inner.projects.iter_mut().find(|p| p.id == project_id) else {
            // The project was closed while spawning the PTY; clean up instead of leaking it.
            drop(inner);
            session.kill();
            return Err(StateError::ProjectNotFound(project_id.into()));
        };
        project.active_terminal_id = Some(terminal_id);
        inner.terminals.push(session);
        Ok(info)
    }

    pub fn list_terminals(&self, project_id: &str) -> Result<Vec<TerminalInfo>, StateError> {
        let inner = lock_unpoisoned(&self.inner);
        if !inner.projects.iter().any(|p| p.id == project_id) {
            return Err(StateError::ProjectNotFound(project_id.into()));
        }
        Ok(inner
            .terminals
            .iter()
            .filter(|term| term.project_id() == project_id)
            .map(|term| term.info())
            .collect())
    }

    /// Removes and terminates a terminal, updating its project's active tab if needed.
    pub fn kill_terminal(&self, terminal_id: &str) -> Result<(), StateError> {
        let removed = {
            let mut inner = lock_unpoisoned(&self.inner);
            let Some(pos) = inner.terminals.iter().position(|t| t.id() == terminal_id) else {
                return Err(StateError::TerminalNotFound(terminal_id.into()));
            };
            let session = inner.terminals.remove(pos);
            let project_id = session.project_id().to_string();

            let next_active = inner
                .terminals
                .iter()
                .find(|t| t.project_id() == project_id)
                .map(|t| t.id().to_string());
            if let Some(project) = inner.projects.iter_mut().find(|p| p.id == project_id)
                && project.active_terminal_id.as_deref() == Some(terminal_id)
            {
                project.active_terminal_id = next_active;
            }
            session
        };

        removed.kill();
        Ok(())
    }

    pub fn set_active_terminal(
        &self,
        project_id: &str,
        terminal_id: &str,
    ) -> Result<(), StateError> {
        let mut inner = lock_unpoisoned(&self.inner);
        let Some(term) = inner.terminals.iter().find(|t| t.id() == terminal_id) else {
            return Err(StateError::TerminalNotFound(terminal_id.into()));
        };
        if term.project_id() != project_id {
            return Err(StateError::TerminalWrongProject {
                project_id: project_id.into(),
                terminal_id: terminal_id.into(),
            });
        }
        let Some(project) = inner.projects.iter_mut().find(|p| p.id == project_id) else {
            return Err(StateError::ProjectNotFound(project_id.into()));
        };
        project.active_terminal_id = Some(terminal_id.into());
        Ok(())
    }

    pub fn get_terminal(&self, terminal_id: &str) -> Result<Arc<TerminalSession>, StateError> {
        let inner = lock_unpoisoned(&self.inner);
        inner
            .terminals
            .iter()
            .find(|t| t.id() == terminal_id)
            .cloned()
            .ok_or_else(|| StateError::TerminalNotFound(terminal_id.into()))
    }

    /// Terminates every active terminal session during daemon shutdown.
    pub fn kill_all_terminals(&self) {
        let all = {
            let mut inner = lock_unpoisoned(&self.inner);
            std::mem::take(&mut inner.terminals)
        };
        for session in all {
            session.kill();
        }
    }
}

fn project_info(inner: &Inner, project: &ProjectRecord) -> ProjectInfo {
    let terminal_count = inner
        .terminals
        .iter()
        .filter(|term| term.project_id() == project.id)
        .count();
    ProjectInfo {
        id: project.id.clone(),
        name: project.name.clone(),
        root_path: project.root_path.clone(),
        active_terminal_id: project.active_terminal_id.clone(),
        terminal_count,
    }
}

fn snapshot_persisted(inner: &Inner) -> Vec<PersistedProject> {
    inner
        .projects
        .iter()
        .map(|project| PersistedProject {
            id: project.id.clone(),
            name: project.name.clone(),
            root_path: project.root_path.clone(),
        })
        .collect()
}

fn resolve_store_path(endpoint: &Endpoint) -> PathBuf {
    if let Some(dir) = env::var_os("BARE_DATA_DIR")
        && !dir.is_empty()
    {
        return PathBuf::from(dir).join("projects.json");
    }

    // Isolated `BARE_SOCKET` daemons (tests, smoke checks) keep a sidecar file so they never
    // pollute the user's real project registry while still supporting restart recovery tests.
    if let Some(raw) = env::var_os(SOCKET_ENV_VAR)
        && !raw.is_empty()
        && let Some(socket_path) = endpoint.filesystem_path()
    {
        return PathBuf::from(format!("{}.projects.json", socket_path.display()));
    }

    if let Some(dirs) = ProjectDirs::from("dev", "bare", "bare") {
        return dirs.data_local_dir().join("projects.json");
    }

    env::temp_dir().join("bare-projects.json")
}

fn load_persisted_projects(path: &Path) -> (Vec<ProjectRecord>, u64) {
    let Ok(bytes) = fs::read(path) else {
        return (Vec::new(), 1);
    };
    let Ok(saved) = serde_json::from_slice::<Vec<PersistedProject>>(&bytes) else {
        return (Vec::new(), 1);
    };

    let mut max_id = 0u64;
    let mut projects = Vec::new();
    for entry in saved {
        if let Some(num) = entry
            .id
            .strip_prefix('p')
            .and_then(|suffix| suffix.parse::<u64>().ok())
        {
            max_id = max_id.max(num);
        }
        if Path::new(&entry.root_path).is_dir() {
            projects.push(ProjectRecord {
                id: entry.id,
                name: entry.name,
                root_path: entry.root_path,
                active_terminal_id: None,
            });
        }
    }

    (projects, max_id + 1)
}

fn persist_projects(path: &Path, projects: &[PersistedProject]) -> io::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }

    let payload = serde_json::to_vec_pretty(projects)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    let tmp_path = path.with_file_name(format!(
        "{}.tmp.{}",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("projects.json"),
        std::process::id()
    ));
    fs::write(&tmp_path, payload)?;
    fs::rename(&tmp_path, path)?;
    Ok(())
}

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poison| poison.into_inner())
}
