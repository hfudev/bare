use serde::{Deserialize, Serialize};

/// Monotonic IPC protocol version exchanged in [`ServerStatus`] during client handshake.
pub const PROTOCOL_VERSION: u32 = 1;

/// Messages sent from clients (`bare` CLI or the desktop shell) to `bare-server`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Request {
    Ping,
    Status,
    Shutdown,
    ListProjects,
    OpenProject {
        root_path: String,
    },
    CloseProject {
        project_id: String,
        kill_terminals: bool,
    },
    CreateTerminal {
        project_id: String,
        cols: u16,
        rows: u16,
        #[serde(default)]
        cwd: Option<String>,
    },
    ListTerminals {
        project_id: String,
    },
    KillTerminal {
        terminal_id: String,
    },
    ClearTerminal {
        terminal_id: String,
    },
    SetActiveTerminal {
        project_id: String,
        terminal_id: String,
    },
    TerminalInput {
        terminal_id: String,
        data: String,
    },
    TerminalResize {
        terminal_id: String,
        cols: u16,
        rows: u16,
    },
    TerminalSnapshot {
        terminal_id: String,
        #[serde(default)]
        scroll_offset: usize,
        #[serde(default)]
        since_seq: Option<u64>,
    },
    /// Upgrades the socket connection into a snapshot stream until disconnect or terminal removal.
    SubscribeTerminal {
        terminal_id: String,
        #[serde(default)]
        scroll_offset: usize,
    },
    /// Routes a CLI open target (`bare .`, `bare file:line:col`) to a connected GUI window, or
    /// queues it until one attaches.
    HandoffOpen { target: OpenTarget },
    /// Upgrades the socket connection into a GUI handoff event stream.
    SubscribeGuiEvents,
}

/// Messages returned by `bare-server` in response to a [`Request`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    Pong,
    Status(ServerStatus),
    ShuttingDown,
    Projects { projects: Vec<ProjectInfo> },
    Project(ProjectInfo),
    Terminals { terminals: Vec<TerminalInfo> },
    Terminal(TerminalInfo),
    TerminalSnapshot(TerminalSnapshot),
    SnapshotUnchanged { terminal_id: String, seq: u64 },
    HandoffAccepted { gui_connected: bool },
    OpenTarget(OpenTarget),
    Ok,
    Error { message: String },
}

/// Target project directory and optional file location handed off from `bare` CLI to the GUI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenTarget {
    pub project_root: String,
    #[serde(default)]
    pub file_path: Option<String>,
    #[serde(default)]
    pub line: Option<usize>,
    #[serde(default)]
    pub col: Option<usize>,
}

/// Runtime metadata reported by `bare-server` for [`Request::Status`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerStatus {
    pub version: String,
    pub pid: u32,
    pub uptime_ms: u64,
    pub socket_path: String,
    pub project_count: usize,
    pub terminal_count: usize,
    #[serde(default)]
    pub protocol_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary_mtime_ms: Option<u64>,
}

/// Metadata for a project registered with `bare-server`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectInfo {
    pub id: String,
    pub name: String,
    pub root_path: String,
    pub active_terminal_id: Option<String>,
    pub terminal_count: usize,
}

/// Metadata for a persistent PTY session belonging to a project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalInfo {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub alive: bool,
    pub exit_code: Option<i32>,
}

/// Terminal foreground or background color encoded independently of any renderer palette.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TerminalColor {
    Default,
    Indexed { index: u8 },
    Rgb { r: u8, g: u8, b: u8 },
}

/// Run-length-encoded sequence of cells sharing identical visual attributes on one row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalSpan {
    pub start_col: u16,
    pub col_width: u16,
    pub text: String,
    pub fg: TerminalColor,
    pub bg: TerminalColor,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub inverse: bool,
}

/// One visible terminal row encoded as ordered, non-overlapping spans.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalLine {
    pub spans: Vec<TerminalSpan>,
    #[serde(default)]
    pub wrapped: bool,
}

/// Full visible screen state sent on polling or streaming terminal snapshot updates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalSnapshot {
    pub terminal_id: String,
    pub cols: u16,
    pub rows: u16,
    pub seq: u64,
    pub cursor_row: u16,
    pub cursor_col: u16,
    pub cursor_visible: bool,
    pub title: String,
    pub cwd: String,
    pub alive: bool,
    pub exit_code: Option<i32>,
    pub scrollback_len: usize,
    pub scroll_offset: usize,
    #[serde(default)]
    pub application_cursor: bool,
    #[serde(default)]
    pub bracketed_paste: bool,
    #[serde(default)]
    pub alternate_screen: bool,
    pub lines: Vec<TerminalLine>,
}
