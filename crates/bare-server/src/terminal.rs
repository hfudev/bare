//! Persistent PTY session backed by `portable-pty` and a `vt100` screen buffer.

use std::env;
use std::io::{self, Read, Write};
use std::num::NonZeroU16;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;

use bare_protocol::{TerminalInfo, TerminalSnapshot};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use thiserror::Error;
use tokio::sync::watch;
use vt100::Parser;

use crate::vt::{TerminalCallbacks, encode_screen_lines};

/// Scrollback history retained per terminal session in `bare-server`.
pub const SCROLLBACK_LINES: usize = 2000;

#[derive(Debug, Error)]
pub enum TerminalError {
    #[error("failed to create PTY: {0}")]
    Spawn(String),
    #[error("terminal {0} is no longer writable")]
    Closed(String),
    #[error("failed to resize terminal: {0}")]
    Resize(String),
    #[error("terminal I/O error: {0}")]
    Io(#[from] io::Error),
}

struct ExitState {
    alive: bool,
    exit_code: Option<i32>,
}

/// Owns one live shell PTY, its VT state machine, and change notifications for subscribers.
pub struct TerminalSession {
    id: String,
    project_id: String,
    parser: Arc<Mutex<Parser<TerminalCallbacks>>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    exit_state: Arc<Mutex<ExitState>>,
    removed: AtomicBool,
    seq_tx: watch::Sender<u64>,
}

impl TerminalSession {
    /// Spawns the user's shell inside a new PTY rooted at `cwd`.
    pub fn spawn(
        id: String,
        project_id: String,
        cols: u16,
        rows: u16,
        cwd: &Path,
    ) -> Result<Arc<Self>, TerminalError> {
        let (cols_nz, rows_nz) = clamp_size(cols, rows);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: rows_nz.get(),
                cols: cols_nz.get(),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|err| TerminalError::Spawn(err.to_string()))?;

        let mut cmd = shell_command();
        cmd.cwd(cwd);
        configure_shell_env(&mut cmd);

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|err| TerminalError::Spawn(err.to_string()))?;
        // Dropping the slave handle immediately is required on Unix so reading the master sees EOF
        // once the child shell exits.
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|err| TerminalError::Spawn(err.to_string()))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|err| TerminalError::Spawn(err.to_string()))?;
        let killer = child.clone_killer();

        let initial_cwd = cwd.display().to_string();
        let parser = Arc::new(Mutex::new(Parser::new_with_callbacks(
            rows_nz,
            cols_nz,
            SCROLLBACK_LINES,
            TerminalCallbacks::new(initial_cwd),
        )));
        let exit_state = Arc::new(Mutex::new(ExitState {
            alive: true,
            exit_code: None,
        }));
        let (seq_tx, _seq_rx) = watch::channel(1u64);

        let writer = Arc::new(Mutex::new(Some(writer)));
        let writer_for_reader = Arc::clone(&writer);

        let session = Arc::new(Self {
            id: id.clone(),
            project_id,
            parser: Arc::clone(&parser),
            master: Mutex::new(pair.master),
            writer,
            killer: Mutex::new(killer),
            exit_state: Arc::clone(&exit_state),
            removed: AtomicBool::new(false),
            seq_tx: seq_tx.clone(),
        });

        thread::Builder::new()
            .name(format!("bare-pty-{id}"))
            .spawn(move || {
                let mut buf = [0u8; 4096];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let replies = {
                                let mut guard = lock_unpoisoned(&parser);
                                guard.process(&buf[..n]);
                                guard.callbacks_mut().take_responses()
                            };
                            if !replies.is_empty()
                                && let Some(writer) = lock_unpoisoned(&writer_for_reader).as_mut()
                            {
                                let _ = writer.write_all(&replies);
                                let _ = writer.flush();
                            }
                            seq_tx.send_modify(|seq| *seq += 1);
                        }
                        Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                        // Unix returns EIO when the slave side closes; treat it as normal EOF.
                        Err(_) => break,
                    }
                }

                let code = child
                    .wait()
                    .ok()
                    .and_then(|status| i32::try_from(status.exit_code()).ok());
                {
                    let mut exit = lock_unpoisoned(&exit_state);
                    exit.alive = false;
                    if code.is_some() {
                        exit.exit_code = code;
                    }
                }
                seq_tx.send_modify(|seq| *seq += 1);
            })
            .map_err(|err| TerminalError::Spawn(err.to_string()))?;

        Ok(session)
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn project_id(&self) -> &str {
        &self.project_id
    }

    pub fn seq(&self) -> u64 {
        *self.seq_tx.borrow()
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.seq_tx.subscribe()
    }

    pub fn is_removed(&self) -> bool {
        self.removed.load(Ordering::Acquire)
    }

    /// Writes keystrokes or pasted UTF-8 text into the PTY input stream.
    pub fn write_input(&self, data: &str) -> Result<(), TerminalError> {
        let mut guard = lock_unpoisoned(&self.writer);
        let Some(writer) = guard.as_mut() else {
            return Err(TerminalError::Closed(self.id.clone()));
        };
        writer.write_all(data.as_bytes())?;
        writer.flush()?;
        Ok(())
    }

    /// Resizes both the kernel PTY and the in-memory `vt100` grid.
    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), TerminalError> {
        let (cols_nz, rows_nz) = clamp_size(cols, rows);
        lock_unpoisoned(&self.master)
            .resize(PtySize {
                rows: rows_nz.get(),
                cols: cols_nz.get(),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|err| TerminalError::Resize(err.to_string()))?;
        lock_unpoisoned(&self.parser).set_size(rows_nz, cols_nz);
        self.seq_tx.send_modify(|seq| *seq += 1);
        Ok(())
    }

    /// Captures the visible screen grid at `scroll_offset` lines above the live bottom.
    pub fn snapshot(&self, scroll_offset: usize) -> TerminalSnapshot {
        let (alive, exit_code) = {
            let exit = lock_unpoisoned(&self.exit_state);
            (exit.alive, exit.exit_code)
        };
        let seq = self.seq();

        let mut parser = lock_unpoisoned(&self.parser);
        parser.screen_mut().set_scrollback(scroll_offset);
        let screen = parser.screen();
        let actual_offset = screen.scrollback();
        let scrollback_len = screen.scrollback_len();
        let (rows, cols) = screen.size();
        let (cursor_row, cursor_col) = screen.cursor_position();
        let cursor_visible = !screen.hide_cursor() && actual_offset == 0;
        let application_cursor = screen.application_cursor();
        let bracketed_paste = screen.bracketed_paste();
        let alternate_screen = screen.alternate_screen();
        let lines = encode_screen_lines(screen);
        // Always restore the live viewport so other readers and future resizes stay anchored.
        parser.screen_mut().set_scrollback(0);
        let title = parser.callbacks().title.clone();
        let cwd = parser.callbacks().cwd.clone();

        TerminalSnapshot {
            terminal_id: self.id.clone(),
            cols: cols.get(),
            rows: rows.get(),
            seq,
            cursor_row,
            cursor_col,
            cursor_visible,
            title,
            cwd,
            alive,
            exit_code,
            scrollback_len,
            scroll_offset: actual_offset,
            application_cursor,
            bracketed_paste,
            alternate_screen,
            lines,
        }
    }

    /// Returns lightweight metadata for tab bars and `ListTerminals`.
    pub fn info(&self) -> TerminalInfo {
        let (alive, exit_code) = {
            let exit = lock_unpoisoned(&self.exit_state);
            (exit.alive, exit.exit_code)
        };
        let parser = lock_unpoisoned(&self.parser);
        let (rows, cols) = parser.screen().size();
        let title = parser.callbacks().title.clone();
        let cwd = parser.callbacks().cwd.clone();

        TerminalInfo {
            id: self.id.clone(),
            project_id: self.project_id.clone(),
            title,
            cwd,
            cols: cols.get(),
            rows: rows.get(),
            alive,
            exit_code,
        }
    }

    /// Atomically clears scrollback history and redraws/clears the visible screen.
    pub fn clear(&self) {
        let alive = lock_unpoisoned(&self.exit_state).alive;
        let alt = {
            let mut parser = lock_unpoisoned(&self.parser);
            let alt = parser.screen().alternate_screen();
            parser.screen_mut().clear_scrollback();
            if !alive && !alt {
                parser.process(b"\x1b[H\x1b[2J\x1b[3J");
            }
            alt
        };
        self.seq_tx.send_modify(|seq| *seq += 1);
        if alive && !alt {
            let _ = self.write_input("\x0c");
        }
    }

    /// Closes the PTY writer, terminates the child shell, and wakes active subscribers.
    pub fn kill(&self) {
        self.removed.store(true, Ordering::Release);
        *lock_unpoisoned(&self.writer) = None;
        let _ = lock_unpoisoned(&self.killer).kill();
        {
            let mut exit = lock_unpoisoned(&self.exit_state);
            exit.alive = false;
        }
        self.seq_tx.send_modify(|seq| *seq += 1);
    }
}

fn clamp_size(cols: u16, rows: u16) -> (NonZeroU16, NonZeroU16) {
    let cols = if cols == 0 { 80 } else { cols.clamp(1, 500) };
    let rows = if rows == 0 { 24 } else { rows.clamp(1, 200) };
    (
        NonZeroU16::new(cols).expect("clamped cols is non-zero"),
        NonZeroU16::new(rows).expect("clamped rows is non-zero"),
    )
}

fn configure_shell_env(cmd: &mut CommandBuilder) {
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "bare");
    cmd.env_remove("TERM_PROGRAM_VERSION");

    if env::var_os("LANG").is_none_or(|val| val.is_empty()) {
        cmd.env("LANG", "en_US.UTF-8");
    }
    if env::var_os("LC_CTYPE").is_some_and(|val| val == "UTF-8") {
        cmd.env_remove("LC_CTYPE");
    }
}

fn shell_command() -> CommandBuilder {
    #[cfg(unix)]
    {
        if let Some(shell) = env::var_os("SHELL")
            && !shell.is_empty()
        {
            return CommandBuilder::new(shell);
        }
        if Path::new("/bin/zsh").exists() {
            CommandBuilder::new("/bin/zsh")
        } else {
            CommandBuilder::new("/bin/sh")
        }
    }
    #[cfg(windows)]
    {
        let shell = env::var_os("COMSPEC").filter(|s| !s.is_empty());
        match shell {
            Some(shell) => CommandBuilder::new(shell),
            None => CommandBuilder::new("cmd.exe"),
        }
    }
}

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poison| poison.into_inner())
}
