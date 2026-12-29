import { useCallback, useEffect, useRef, useState } from "react";

import { ProjectSidebar } from "./components/ProjectSidebar";
import { type ConnectionState, StatusBar } from "./components/StatusBar";
import { TerminalPanel } from "./components/TerminalPanel";
import {
  closeProject,
  createPreviewSnapshot,
  createTerminal,
  ensureServer,
  fetchServerStatus,
  inTauriRuntime,
  isMacPlatform,
  killTerminal,
  listenTerminalSnapshots,
  listProjects,
  listTerminals,
  openProject,
  pickProjectFolder,
  pingServer,
  PREVIEW_PROJECTS,
  PREVIEW_TERMINALS,
  type ProjectInfo,
  resizeTerminal,
  sendTerminalInput,
  type ServerStatus,
  setActiveTerminal,
  subscribeTerminal,
  type TerminalInfo,
  type TerminalSnapshot,
} from "./lib/bareApi";

export function App() {
  const isDesktop = inTauriRuntime();
  const [connection, setConnection] = useState<ConnectionState>(
    isDesktop ? "connecting" : "browser",
  );
  const [status, setStatus] = useState<ServerStatus | null>(null);
  const [lastPingMs, setLastPingMs] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [projects, setProjects] = useState<ProjectInfo[]>(
    isDesktop ? [] : PREVIEW_PROJECTS,
  );
  const [activeProjectId, setActiveProjectId] = useState<string | null>(
    isDesktop ? null : PREVIEW_PROJECTS[0].id,
  );
  const [terminals, setTerminals] = useState<TerminalInfo[]>(
    isDesktop ? [] : PREVIEW_TERMINALS,
  );
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(
    isDesktop ? null : PREVIEW_TERMINALS[0].id,
  );
  const [snapshot, setSnapshot] = useState<TerminalSnapshot | null>(
    isDesktop ? null : createPreviewSnapshot(),
  );
  const [scrollOffset, setScrollOffset] = useState(0);
  const [pathFormOpen, setPathFormOpen] = useState(false);

  const selectionVersionRef = useRef(0);
  const activeTerminalIdRef = useRef<string | null>(activeTerminalId);
  activeTerminalIdRef.current = activeTerminalId;
  const inputQueueRef = useRef<{
    inFlight: boolean;
    pending: Array<{ terminalId: string; data: string }>;
  }>({ inFlight: false, pending: [] });

  const refreshStatusAndProjects = useCallback(async () => {
    const [nextStatus, nextProjects] = await Promise.all([
      fetchServerStatus(),
      listProjects(),
    ]);
    setStatus(nextStatus);
    setProjects(nextProjects);
    setConnection("connected");
    return nextProjects;
  }, []);

  const activateTerminal = useCallback(
    async (projectId: string | null, terminalId: string | null, offset = 0) => {
      setActiveTerminalId(terminalId);
      setScrollOffset(offset);
      if (!terminalId) {
        setSnapshot(null);
      }
      if (!isDesktop) {
        return;
      }
      if (projectId && terminalId) {
        void setActiveTerminal(projectId, terminalId).catch(() => {});
      }
      await subscribeTerminal(terminalId, offset);
    },
    [isDesktop],
  );

  const loadProjectTerminals = useCallback(
    async (project: ProjectInfo | null) => {
      const version = ++selectionVersionRef.current;
      if (!project) {
        setActiveProjectId(null);
        setTerminals([]);
        await activateTerminal(null, null, 0);
        return;
      }

      setActiveProjectId(project.id);
      const list = await listTerminals(project.id);
      if (selectionVersionRef.current !== version) {
        return;
      }
      setTerminals(list);

      const preferred =
        (project.active_terminal_id &&
          list.find((t) => t.id === project.active_terminal_id)?.id) ??
        list[0]?.id ??
        null;
      await activateTerminal(project.id, preferred, 0);
    },
    [activateTerminal],
  );

  // Subscribe once to Tauri snapshot events and keep metadata aligned with the active terminal.
  useEffect(() => {
    if (!isDesktop) {
      return;
    }
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void listenTerminalSnapshots((next) => {
      if (disposed || next.terminal_id !== activeTerminalIdRef.current) {
        return;
      }
      setSnapshot(next);
      setTerminals((prev) =>
        prev.map((term) =>
          term.id === next.terminal_id
            ? {
                ...term,
                title: next.title,
                cwd: next.cwd,
                cols: next.cols,
                rows: next.rows,
                alive: next.alive,
                exit_code: next.exit_code,
              }
            : term,
        ),
      );
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });

    return () => {
      disposed = true;
      unlisten?.();
      void subscribeTerminal(null, 0).catch(() => {});
    };
  }, [isDesktop]);

  // Initial bootstrap: ensure daemon is running, then restore persisted projects and live shells.
  const bootstrap = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const nextStatus = await ensureServer();
      setStatus(nextStatus);
      setConnection("connected");

      const nextProjects = await listProjects();
      setProjects(nextProjects);
      const first = nextProjects[0] ?? null;
      await loadProjectTerminals(first);
    } catch (err) {
      setConnection("disconnected");
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [loadProjectTerminals]);

  useEffect(() => {
    if (!isDesktop) {
      return;
    }
    void bootstrap();
  }, [bootstrap, isDesktop]);

  const handleOpenPath = useCallback(
    async (rawPath: string) => {
      if (!isDesktop) {
        return;
      }
      setBusy(true);
      setError(null);
      try {
        const opened = await openProject(rawPath);
        let nextTerminals = await listTerminals(opened.id);
        let targetId =
          (opened.active_terminal_id &&
            nextTerminals.find((t) => t.id === opened.active_terminal_id)?.id) ??
          nextTerminals[0]?.id ??
          null;

        if (nextTerminals.length === 0) {
          const created = await createTerminal(opened.id, 80, 24);
          nextTerminals = [created];
          targetId = created.id;
        }

        await refreshStatusAndProjects();
        setActiveProjectId(opened.id);
        setTerminals(nextTerminals);
        await activateTerminal(opened.id, targetId, 0);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [activateTerminal, isDesktop, refreshStatusAndProjects],
  );

  const handleOpenPicker = useCallback(async () => {
    if (!isDesktop) {
      setPathFormOpen(true);
      return;
    }
    try {
      const selected = await pickProjectFolder();
      if (selected) {
        await handleOpenPath(selected);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [handleOpenPath, isDesktop]);

  const handleSelectProject = useCallback(
    async (projectId: string) => {
      const project = projects.find((item) => item.id === projectId);
      if (!project) {
        return;
      }
      setError(null);
      try {
        await loadProjectTerminals(project);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [loadProjectTerminals, projects],
  );

  const handleCloseProject = useCallback(
    async (projectId: string) => {
      if (!isDesktop) {
        return;
      }
      setBusy(true);
      setError(null);
      try {
        await closeProject(projectId, true);
        const nextProjects = await refreshStatusAndProjects();
        if (projectId === activeProjectId) {
          await loadProjectTerminals(nextProjects[0] ?? null);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [activeProjectId, isDesktop, loadProjectTerminals, refreshStatusAndProjects],
  );

  const handleCreateTerminal = useCallback(async () => {
    if (!isDesktop || !activeProjectId) {
      return;
    }
    setError(null);
    try {
      const created = await createTerminal(activeProjectId, 80, 24);
      setTerminals((prev) => [...prev, created]);
      await activateTerminal(activeProjectId, created.id, 0);
      await refreshStatusAndProjects();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [activeProjectId, activateTerminal, isDesktop, refreshStatusAndProjects]);

  const handleKillTerminal = useCallback(
    async (terminalId: string) => {
      if (!isDesktop || !activeProjectId) {
        return;
      }
      setError(null);
      try {
        await killTerminal(terminalId);
        const remaining = await listTerminals(activeProjectId);
        setTerminals(remaining);
        if (activeTerminalId === terminalId) {
          await activateTerminal(activeProjectId, remaining[0]?.id ?? null, 0);
        }
        await refreshStatusAndProjects();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [
      activeProjectId,
      activeTerminalId,
      activateTerminal,
      isDesktop,
      refreshStatusAndProjects,
    ],
  );

  const handleSelectTerminal = useCallback(
    (terminalId: string) => {
      if (!activeProjectId) {
        return;
      }
      void activateTerminal(activeProjectId, terminalId, 0).catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
      });
    },
    [activeProjectId, activateTerminal],
  );

  const handleTerminalInput = useCallback(
    (data: string) => {
      if (!isDesktop || !activeTerminalId || !data) {
        return;
      }
      const queue = inputQueueRef.current;
      const last = queue.pending[queue.pending.length - 1];
      if (last && last.terminalId === activeTerminalId) {
        last.data += data;
      } else {
        queue.pending.push({ terminalId: activeTerminalId, data });
      }
      if (queue.inFlight) {
        return;
      }

      const drain = async () => {
        queue.inFlight = true;
        try {
          while (queue.pending.length > 0) {
            const next = queue.pending.shift()!;
            await sendTerminalInput(next.terminalId, next.data);
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          queue.inFlight = false;
          if (queue.pending.length > 0) {
            void drain();
          }
        }
      };

      void drain();
    },
    [activeTerminalId, isDesktop],
  );

  const handleTerminalResize = useCallback(
    (cols: number, rows: number) => {
      if (!isDesktop || !activeTerminalId) {
        return;
      }
      void resizeTerminal(activeTerminalId, cols, rows).catch(() => {});
    },
    [activeTerminalId, isDesktop],
  );

  const handleScrollChange = useCallback(
    (offset: number) => {
      setScrollOffset(offset);
      if (!isDesktop || !activeTerminalId) {
        return;
      }
      void subscribeTerminal(activeTerminalId, offset).catch(() => {});
    },
    [activeTerminalId, isDesktop],
  );

  const handlePing = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await pingServer();
      setLastPingMs(result.latency_ms);
      await refreshStatusAndProjects();
    } catch (err) {
      setConnection("disconnected");
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [refreshStatusAndProjects]);

  const handleRefresh = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const nextProjects = await refreshStatusAndProjects();
      const target =
        nextProjects.find((p) => p.id === activeProjectId) ??
        nextProjects[0] ??
        null;
      if (target) {
        const list = await listTerminals(target.id);
        setActiveProjectId(target.id);
        setTerminals(list);
        const preferred =
          (activeTerminalId && list.find((t) => t.id === activeTerminalId)?.id) ??
          (target.active_terminal_id &&
            list.find((t) => t.id === target.active_terminal_id)?.id) ??
          list[0]?.id ??
          null;
        await activateTerminal(target.id, preferred, scrollOffset);
      } else {
        await loadProjectTerminals(null);
      }
    } catch (err) {
      setConnection("disconnected");
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [
    activeProjectId,
    activeTerminalId,
    activateTerminal,
    loadProjectTerminals,
    refreshStatusAndProjects,
    scrollOffset,
  ]);

  // Global shortcuts: Mod+1..9 switches projects, Mod+Shift+O opens a project folder.
  useEffect(() => {
    const isMac = isMacPlatform();
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = isMac ? event.metaKey : event.ctrlKey;
      if (!mod) {
        return;
      }
      if (event.shiftKey && event.key.toLowerCase() === "o") {
        event.preventDefault();
        void handleOpenPicker();
        return;
      }
      if (!event.shiftKey && !event.altKey && event.key >= "1" && event.key <= "9") {
        const index = Number(event.key) - 1;
        const target = projects[index];
        if (target) {
          event.preventDefault();
          void handleSelectProject(target.id);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleOpenPicker, handleSelectProject, projects]);

  const activeProject =
    projects.find((project) => project.id === activeProjectId) ?? null;

  return (
    <div className="app-shell">
      {!isDesktop ? (
        <div className="preview-banner" role="note">
          Opened outside Tauri — live <code>bare-server</code> IPC controls and
          persistent PTY terminals run in the desktop shell.
        </div>
      ) : null}

      <div className="workspace-grid">
        <ProjectSidebar
          projects={projects}
          activeProjectId={activeProjectId}
          pathFormOpen={pathFormOpen}
          isDesktop={isDesktop}
          busy={busy}
          onSelectProject={(id) => void handleSelectProject(id)}
          onOpenPicker={() => void handleOpenPicker()}
          onTogglePathForm={setPathFormOpen}
          onOpenPath={handleOpenPath}
          onCloseProject={(id) => void handleCloseProject(id)}
        />

        <div className="main-column">
          <main className="editor-pane" aria-label="Editor">
            <div className="pane-header">
              <span className="pane-title">
                {activeProject ? `Editor · ${activeProject.name}` : "Editor"}
              </span>
              <span className="pane-badge">Step 2</span>
            </div>
            <div className="editor-empty">
              <div className="editor-card">
                <h1 className="brand-mark">
                  {activeProject ? activeProject.name : "bare"}
                </h1>
                {activeProject ? (
                  <p className="editor-path">{activeProject.root_path}</p>
                ) : (
                  <p className="lead-copy">
                    Minimalist, macOS-first code editor with persistent daemon
                    terminals and declarative-only plugins.
                  </p>
                )}
                <ul className="milestone-list">
                  <li>Zero AI, zero telemetry, zero scripting plugin host</li>
                  <li>CodeMirror 6 editor with tabs and multi-cursor</li>
                  <li>
                    <code>Mod+P</code> quick open and <code>.gitignore</code>-aware
                    search
                  </li>
                  <li>External CLI format-on-save with LSP fallback</li>
                </ul>
              </div>
            </div>
          </main>

          <TerminalPanel
            projectName={activeProject?.name ?? null}
            terminals={terminals}
            activeTerminalId={activeTerminalId}
            snapshot={snapshot}
            scrollOffset={scrollOffset}
            isDesktop={isDesktop}
            onSelectTerminal={handleSelectTerminal}
            onCreateTerminal={() => void handleCreateTerminal()}
            onKillTerminal={(id) => void handleKillTerminal(id)}
            onInput={handleTerminalInput}
            onResize={handleTerminalResize}
            onScrollChange={handleScrollChange}
          />
        </div>
      </div>

      <StatusBar
        connection={connection}
        status={status}
        lastPingMs={lastPingMs}
        busy={busy}
        error={error}
        onPing={() => void handlePing()}
        onRefresh={() => void handleRefresh()}
      />
    </div>
  );
}
