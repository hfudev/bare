import { useCallback, useEffect, useRef, useState } from "react";

import type { JumpTarget } from "./components/CodeMirrorEditor";
import { EditorPanel, type EditorTab } from "./components/EditorPanel";
import {
  ProjectSidebar,
  type SidebarMode,
} from "./components/ProjectSidebar";
import { QuickOpenDialog } from "./components/QuickOpenDialog";
import { type ConnectionState, StatusBar } from "./components/StatusBar";
import { TerminalPanel } from "./components/TerminalPanel";
import {
  basename,
  closeProject,
  createPreviewSnapshot,
  createTerminal,
  ensureServer,
  ensureSettingsFile,
  fetchServerStatus,
  formatDocument,
  getEditorSettings,
  inTauriRuntime,
  isMacPlatform,
  killTerminal,
  listenLspDiagnostics,
  listenMenuActions,
  listenOpenTargets,
  listenTerminalSnapshots,
  listPlugins,
  listProjects,
  listTerminals,
  lspDidChange,
  lspDidClose,
  lspDidOpen,
  lspDidSave,
  type LspDiagnostic,
  type LspLocation,
  openProject,
  pickProjectFolder,
  pingServer,
  type PluginRegistrySnapshot,
  PREVIEW_DOC,
  PREVIEW_PROJECTS,
  type ProjectInfo,
  readFileText,
  reloadPlugins,
  resizeTerminal,
  sendTerminalInput,
  type ServerStatus,
  setActiveTerminal,
  setEditorTheme,
  statFileChange,
  subscribeTerminal,
  type TerminalInfo,
  type TerminalSnapshot,
  writeFileText,
} from "./lib/bareApi";
import { findMatchingGrammar } from "./lib/grammars";
import { detectLanguageId } from "./lib/languages";
import { applyThemePlugin } from "./lib/themes";

interface ProjectEditorState {
  tabs: EditorTab[];
  activePath: string | null;
}

const EMPTY_EDITOR_STATE: ProjectEditorState = {
  tabs: [],
  activePath: null,
};

function relativePathFrom(root: string | null, absPath: string): string {
  if (!root) {
    return absPath;
  }
  const normalizedRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedAbs = absPath.replace(/\\/g, "/");
  if (normalizedAbs.startsWith(`${normalizedRoot}/`)) {
    return normalizedAbs.slice(normalizedRoot.length + 1);
  }
  return absPath;
}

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
    isDesktop ? [] : [],
  );
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<TerminalSnapshot | null>(
    isDesktop ? null : createPreviewSnapshot(),
  );
  const [scrollOffset, setScrollOffset] = useState(0);
  const [pathFormOpen, setPathFormOpen] = useState(false);

  const [sidebarMode, setSidebarMode] = useState<SidebarMode>("files");
  const [searchFocusSeq, setSearchFocusSeq] = useState(0);
  const [quickOpenOpen, setQuickOpenOpen] = useState(false);
  const [editorByProject, setEditorByProject] = useState<
    Record<string, ProjectEditorState>
  >({});
  const [jumpTarget, setJumpTarget] = useState<JumpTarget | null>(null);
  const [editorNotice, setEditorNotice] = useState<string | null>(null);
  const [plugins, setPlugins] = useState<PluginRegistrySnapshot>({
    themes: [],
    lsp_plugins: [],
    formatter_plugins: [],
    grammars: [],
    warnings: [],
  });
  const [selectedThemeId, setSelectedThemeId] = useState<string | null>(null);
  const [diagnosticsByPath, setDiagnosticsByPath] = useState<
    Record<string, LspDiagnostic[]>
  >({});
  const [editorFocusTrigger, setEditorFocusTrigger] = useState(0);
  const [terminalFocusTrigger, setTerminalFocusTrigger] = useState(0);

  const selectionVersionRef = useRef(0);
  const activeTerminalIdRef = useRef<string | null>(activeTerminalId);
  activeTerminalIdRef.current = activeTerminalId;
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const editorByProjectRef = useRef(editorByProject);
  editorByProjectRef.current = editorByProject;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const savingPathsRef = useRef<Set<string>>(new Set());
  const lspChangeTimersRef = useRef<Map<string, number>>(new Map());
  const noticeTimerRef = useRef<number | null>(null);
  const jumpNonceRef = useRef(0);
  const inputQueueRef = useRef<{
    inFlight: boolean;
    pending: Array<{ terminalId: string; data: string }>;
  }>({ inFlight: false, pending: [] });

  const showNotice = useCallback((message: string) => {
    setEditorNotice(message);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setEditorNotice(null);
      noticeTimerRef.current = null;
    }, 4000);
  }, []);

  useEffect(() => {
    const timers = lspChangeTimersRef.current;
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
      for (const id of timers.values()) {
        window.clearTimeout(id);
      }
      timers.clear();
    };
  }, []);

  const updateProjectEditor = useCallback(
    (
      projectId: string,
      updater: (prev: ProjectEditorState) => ProjectEditorState,
    ) => {
      setEditorByProject((prev) => {
        const current = prev[projectId] ?? EMPTY_EDITOR_STATE;
        const next = updater(current);
        return { ...prev, [projectId]: next };
      });
    },
    [],
  );

  const updateTab = useCallback(
    (
      projectId: string,
      path: string,
      updater: (tab: EditorTab) => EditorTab,
    ) => {
      updateProjectEditor(projectId, (state) => ({
        ...state,
        tabs: state.tabs.map((tab) => (tab.path === path ? updater(tab) : tab)),
      }));
    },
    [updateProjectEditor],
  );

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

  // Subscribe once to LSP diagnostics emitted by `bare-desktop`.
  useEffect(() => {
    if (!isDesktop) {
      return;
    }
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void listenLspDiagnostics((event) => {
      if (disposed) {
        return;
      }
      setDiagnosticsByPath((prev) => ({
        ...prev,
        [event.path]: event.diagnostics,
      }));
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
    };
  }, [isDesktop]);

  // Initial bootstrap: ensure daemon is running, load declarative plugins/theme, restore shells.
  const bootstrap = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const [nextStatus, loadedPlugins, settings] = await Promise.all([
        ensureServer(),
        listPlugins(),
        getEditorSettings(),
      ]);
      setStatus(nextStatus);
      setConnection("connected");
      setPlugins(loadedPlugins);

      const themeId = settings.theme ?? null;
      setSelectedThemeId(themeId);
      const matchedTheme =
        (themeId && loadedPlugins.themes.find((t) => t.id === themeId)) || null;
      applyThemePlugin(matchedTheme);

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

  const handleOpenFile = useCallback(
    async (
      absPath: string,
      relPath?: string,
      jump?: { line: number; col: number },
    ) => {
      const projectId = activeProjectIdRef.current;
      if (!projectId) {
        return;
      }
      const project =
        projectsRef.current.find((item) => item.id === projectId) ?? null;
      const existing = (editorByProjectRef.current[projectId] ?? EMPTY_EDITOR_STATE)
        .tabs
        .find((tab) => tab.path === absPath);

      if (existing) {
        updateProjectEditor(projectId, (state) => ({
          ...state,
          activePath: absPath,
        }));
        if (jump) {
          jumpNonceRef.current += 1;
          setJumpTarget({ ...jump, nonce: jumpNonceRef.current });
        }
        return;
      }

      setError(null);
      try {
        const read = isDesktop
          ? await readFileText(absPath)
          : {
              path: absPath,
              content: PREVIEW_DOC,
              mtime_ms: null,
              content_hash: "preview",
              byte_len: PREVIEW_DOC.length,
            };

        const tab: EditorTab = {
          path: read.path,
          name: basename(read.path),
          relPath: relPath ?? relativePathFrom(project?.root_path ?? null, read.path),
          language: detectLanguageId(read.path),
          content: read.content,
          savedContent: read.content,
          version: 1,
          diskMtimeMs: read.mtime_ms,
          diskHash: read.content_hash,
          externalConflict: false,
          missingOnDisk: false,
          dirty: false,
          saving: false,
        };

        updateProjectEditor(projectId, (state) => {
          if (state.tabs.some((item) => item.path === tab.path)) {
            return { ...state, activePath: tab.path };
          }
          return {
            tabs: [...state.tabs, tab],
            activePath: tab.path,
          };
        });

        if (jump) {
          jumpNonceRef.current += 1;
          setJumpTarget({ ...jump, nonce: jumpNonceRef.current });
        }
        if (isDesktop) {
          void lspDidOpen(
            tab.path,
            tab.language,
            tab.content,
            project?.root_path ?? null,
          ).catch(() => {});
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [isDesktop, updateProjectEditor],
  );

  const handleSelectTab = useCallback(
    (path: string) => {
      const projectId = activeProjectIdRef.current;
      if (!projectId) {
        return;
      }
      updateProjectEditor(projectId, (state) => ({
        ...state,
        activePath: path,
      }));
    },
    [updateProjectEditor],
  );

  const handleCloseTab = useCallback(
    (path: string) => {
      const projectId = activeProjectIdRef.current;
      if (!projectId) {
        return;
      }
      const pendingTimer = lspChangeTimersRef.current.get(path);
      if (pendingTimer !== undefined) {
        window.clearTimeout(pendingTimer);
        lspChangeTimersRef.current.delete(path);
      }
      if (isDesktop) {
        void lspDidClose(path).catch(() => {});
      }
      updateProjectEditor(projectId, (state) => {
        const idx = state.tabs.findIndex((tab) => tab.path === path);
        if (idx < 0) {
          return state;
        }
        const remaining = state.tabs.filter((tab) => tab.path !== path);
        let nextActive = state.activePath;
        if (state.activePath === path) {
          nextActive = remaining[idx]?.path ?? remaining[idx - 1]?.path ?? null;
        }
        return { tabs: remaining, activePath: nextActive };
      });
    },
    [isDesktop, updateProjectEditor],
  );

  const handleChangeTabContent = useCallback(
    (path: string, nextContent: string) => {
      const projectId = activeProjectIdRef.current;
      if (!projectId) {
        return;
      }
      const tab = (
        editorByProjectRef.current[projectId] ?? EMPTY_EDITOR_STATE
      ).tabs.find((item) => item.path === path);
      updateTab(projectId, path, (item) => ({
        ...item,
        content: nextContent,
        version: item.version + 1,
        dirty: nextContent !== item.savedContent,
      }));
      if (isDesktop && tab) {
        const prev = lspChangeTimersRef.current.get(path);
        if (prev !== undefined) {
          window.clearTimeout(prev);
        }
        const project =
          projectsRef.current.find((item) => item.id === projectId) ?? null;
        const timer = window.setTimeout(() => {
          lspChangeTimersRef.current.delete(path);
          void lspDidChange(
            path,
            tab.language,
            nextContent,
            project?.root_path ?? null,
          ).catch(() => {});
        }, 180);
        lspChangeTimersRef.current.set(path, timer);
      }
    },
    [isDesktop, updateTab],
  );

  const handleSaveTab = useCallback(
    async (path: string) => {
      const projectId = activeProjectIdRef.current;
      if (!isDesktop || !projectId) {
        return;
      }
      const initial = (editorByProjectRef.current[projectId] ?? EMPTY_EDITOR_STATE)
        .tabs
        .find((tab) => tab.path === path);
      if (!initial || initial.saving) {
        return;
      }

      const project =
        projectsRef.current.find((item) => item.id === projectId) ?? null;
      const startVersion = initial.version;
      const startContent = initial.content;

      savingPathsRef.current.add(path);
      updateTab(projectId, path, (tab) => ({ ...tab, saving: true }));

      try {
        const formatted = await formatDocument(
          path,
          initial.language,
          startContent,
          project?.root_path ?? null,
          startVersion,
        );

        const afterFormat = (
          editorByProjectRef.current[projectId] ?? EMPTY_EDITOR_STATE
        ).tabs.find((tab) => tab.path === path);
        if (!afterFormat) {
          return;
        }

        let textToWrite: string;
        if (afterFormat.version === formatted.version) {
          textToWrite = formatted.content;
          if (formatted.warning) {
            showNotice(formatted.warning);
          } else if (formatted.formatter_used && formatted.changed) {
            showNotice(`Formatted with ${formatted.formatter_used}`);
          } else if (formatted.formatter_used) {
            showNotice(`Saved (${formatted.formatter_used})`);
          } else if (formatted.changed) {
            showNotice("Formatted whitespace");
          } else {
            showNotice("Saved");
          }
        } else {
          // Document changed while the external formatter ran: never overwrite newer edits.
          textToWrite = afterFormat.content;
          showNotice("Format skipped (edited while formatting)");
        }

        const meta = await writeFileText(path, textToWrite);
        void lspDidSave(path, textToWrite).catch(() => {});

        updateTab(projectId, path, (tab) => {
          const applyFormatted =
            afterFormat.version === formatted.version &&
            tab.version === afterFormat.version;
          const nextContent = applyFormatted ? textToWrite : tab.content;
          return {
            ...tab,
            content: nextContent,
            savedContent: textToWrite,
            dirty: nextContent !== textToWrite,
            diskMtimeMs: meta.mtime_ms,
            diskHash: meta.content_hash,
            externalConflict: false,
            missingOnDisk: false,
            saving: false,
          };
        });
      } catch (err) {
        updateTab(projectId, path, (tab) => ({ ...tab, saving: false }));
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        savingPathsRef.current.delete(path);
      }
    },
    [isDesktop, showNotice, updateTab],
  );

  const handleReloadTab = useCallback(
    async (path: string) => {
      const projectId = activeProjectIdRef.current;
      if (!isDesktop || !projectId) {
        return;
      }
      try {
        const read = await readFileText(path);
        updateTab(projectId, path, (tab) => ({
          ...tab,
          content: read.content,
          savedContent: read.content,
          version: tab.version + 1,
          diskMtimeMs: read.mtime_ms,
          diskHash: read.content_hash,
          externalConflict: false,
          missingOnDisk: false,
          dirty: false,
        }));
        showNotice("Reloaded from disk");
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [isDesktop, showNotice, updateTab],
  );

  const handleKeepMine = useCallback(
    (path: string) => {
      const projectId = activeProjectIdRef.current;
      if (!projectId) {
        return;
      }
      updateTab(projectId, path, (tab) => ({
        ...tab,
        externalConflict: false,
        missingOnDisk: false,
      }));
    },
    [updateTab],
  );

  const handleOpenSettings = useCallback(async () => {
    if (!isDesktop) {
      return;
    }
    try {
      const settingsPath = await ensureSettingsFile();
      await handleOpenFile(settingsPath, "settings.json");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [handleOpenFile, isDesktop]);

  const handleSelectTheme = useCallback(
    async (themeId: string | null) => {
      setSelectedThemeId(themeId);
      const matched =
        (themeId && plugins.themes.find((t) => t.id === themeId)) || null;
      applyThemePlugin(matched);
      if (isDesktop) {
        try {
          await setEditorTheme(themeId);
          showNotice(matched ? `Theme: ${matched.name}` : "Theme: System");
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    },
    [isDesktop, plugins.themes, showNotice],
  );

  const handleReloadPlugins = useCallback(async () => {
    if (!isDesktop) {
      return;
    }
    try {
      const reloaded = await reloadPlugins();
      setPlugins(reloaded);
      const matched =
        (selectedThemeId &&
          reloaded.themes.find((t) => t.id === selectedThemeId)) ||
        null;
      applyThemePlugin(matched);
      if (reloaded.warnings.length > 0) {
        showNotice(`Plugins reloaded (${reloaded.warnings.length} warning(s))`);
      } else {
        showNotice(
          `Plugins: ${reloaded.themes.length}T · ${reloaded.lsp_plugins.length}L · ${reloaded.formatter_plugins.length}F`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [isDesktop, selectedThemeId, showNotice]);

  const handleGotoLocation = useCallback(
    (location: LspLocation) => {
      void handleOpenFile(location.path, undefined, {
        line: location.line,
        col: location.col,
      });
    },
    [handleOpenFile],
  );

  // Poll open tabs in the active project and on window focus to sync external disk edits.
  useEffect(() => {
    if (!isDesktop || !activeProjectId) {
      return;
    }

    let stopped = false;
    const checkDiskChanges = async () => {
      const projectId = activeProjectIdRef.current;
      if (!projectId || stopped) {
        return;
      }
      const tabs = (editorByProjectRef.current[projectId] ?? EMPTY_EDITOR_STATE)
        .tabs;
      for (const tab of tabs) {
        if (stopped || savingPathsRef.current.has(tab.path) || tab.saving) {
          continue;
        }
        if (tab.externalConflict && tab.dirty) {
          continue;
        }
        try {
          const result = await statFileChange(
            tab.path,
            tab.diskMtimeMs,
            tab.diskHash,
          );
          if (stopped || savingPathsRef.current.has(tab.path)) {
            continue;
          }
          const latest = (
            editorByProjectRef.current[projectId] ?? EMPTY_EDITOR_STATE
          ).tabs.find((item) => item.path === tab.path);
          if (!latest || latest.saving) {
            continue;
          }
          if (result.kind === "changed") {
            if (!latest.dirty) {
              updateTab(projectId, tab.path, (item) => ({
                ...item,
                content: result.content,
                savedContent: result.content,
                version: item.version + 1,
                diskMtimeMs: result.mtime_ms,
                diskHash: result.content_hash,
                externalConflict: false,
                missingOnDisk: false,
                dirty: false,
              }));
              showNotice(`Reloaded ${latest.name} from disk`);
            } else {
              updateTab(projectId, tab.path, (item) => ({
                ...item,
                externalConflict: true,
                missingOnDisk: false,
              }));
            }
          } else if (result.kind === "missing") {
            updateTab(projectId, tab.path, (item) => ({
              ...item,
              externalConflict: true,
              missingOnDisk: true,
            }));
          }
        } catch {
          // Ignore transient stat failures during background polling.
        }
      }
    };

    const onFocus = () => {
      void checkDiskChanges();
    };
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => {
      void checkDiskChanges();
    }, 1500);

    return () => {
      stopped = true;
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [activeProjectId, isDesktop, showNotice, updateTab]);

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
        activeProjectIdRef.current = opened.id;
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
        if (isDesktop) {
          const closingTabs =
            editorByProjectRef.current[projectId]?.tabs ?? [];
          for (const tab of closingTabs) {
            void lspDidClose(tab.path).catch(() => {});
          }
        }
        setEditorByProject((prev) => {
          const next = { ...prev };
          delete next[projectId];
          return next;
        });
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

  const activeProject =
    projects.find((project) => project.id === activeProjectId) ?? null;
  const activeEditorState = activeProjectId
    ? (editorByProject[activeProjectId] ?? EMPTY_EDITOR_STATE)
    : EMPTY_EDITOR_STATE;
  const activeTab =
    activeEditorState.tabs.find(
      (tab) => tab.path === activeEditorState.activePath,
    ) ?? null;
  const activeTheme =
    (selectedThemeId &&
      plugins.themes.find((t) => t.id === selectedThemeId)) ||
    null;
  const activeGrammar = activeTab
    ? findMatchingGrammar(plugins.grammars, activeTab.language, activeTab.path)
    : null;
  const activeDiagnostics = activeTab
    ? (diagnosticsByPath[activeTab.path] ?? [])
    : [];

  // Listen for single-instance CLI handoffs (`bare .`, `bare file:line:col`) via `bare-server`.
  useEffect(() => {
    if (!isDesktop) {
      return;
    }
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void listenOpenTargets((target) => {
      if (disposed) {
        return;
      }
      void (async () => {
        await handleOpenPath(target.project_root);
        if (target.file_path) {
          const jump = target.line
            ? { line: target.line, col: target.col ?? 1 }
            : undefined;
          await handleOpenFile(target.file_path, undefined, jump);
        }
      })();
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
    };
  }, [handleOpenFile, handleOpenPath, isDesktop]);

  // Listen for native macOS menu bar commands.
  useEffect(() => {
    if (!isDesktop) {
      return;
    }
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void listenMenuActions((action) => {
      if (disposed) {
        return;
      }
      switch (action) {
        case "settings":
          void handleOpenSettings();
          break;
        case "open-folder":
          void handleOpenPicker();
          break;
        case "quick-open":
          if (activeProjectIdRef.current) {
            setQuickOpenOpen(true);
          }
          break;
        case "save": {
          const pid = activeProjectIdRef.current;
          const active = pid
            ? (editorByProjectRef.current[pid]?.activePath ?? null)
            : null;
          if (active) {
            void handleSaveTab(active);
          }
          break;
        }
        case "close-tab": {
          const pid = activeProjectIdRef.current;
          const active = pid
            ? (editorByProjectRef.current[pid]?.activePath ?? null)
            : null;
          if (active) {
            handleCloseTab(active);
          }
          break;
        }
        case "search-project":
          setSidebarMode("search");
          setSearchFocusSeq((seq) => seq + 1);
          break;
        case "new-terminal":
          void handleCreateTerminal();
          break;
        case "focus-terminal":
          setTerminalFocusTrigger((seq) => seq + 1);
          break;
        case "focus-editor":
          setEditorFocusTrigger((seq) => seq + 1);
          break;
      }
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
    };
  }, [
    handleCloseTab,
    handleCreateTerminal,
    handleOpenPicker,
    handleOpenSettings,
    handleSaveTab,
    isDesktop,
  ]);

  // Global cross-platform `Mod` shortcuts (skip when a native menu accelerator already handled it).
  useEffect(() => {
    const isMac = isMacPlatform();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) {
        return;
      }
      const mod = isMac ? event.metaKey : event.ctrlKey;
      if (!mod) {
        return;
      }
      const key = event.key.toLowerCase();

      if (key === "," && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        void handleOpenSettings();
        return;
      }
      if (event.key === "`" && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        setTerminalFocusTrigger((seq) => seq + 1);
        return;
      }
      if (key === "e" && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        setEditorFocusTrigger((seq) => seq + 1);
        return;
      }
      if (key === "t" && event.shiftKey && !event.altKey) {
        event.preventDefault();
        void handleCreateTerminal();
        return;
      }
      if (
        event.shiftKey &&
        !event.altKey &&
        (event.key === "[" || event.key === "{" || event.key === "]" || event.key === "}")
      ) {
        const pid = activeProjectIdRef.current;
        const state = pid ? editorByProjectRef.current[pid] : null;
        if (state && state.tabs.length > 1 && state.activePath) {
          event.preventDefault();
          const idx = state.tabs.findIndex((t) => t.path === state.activePath);
          const dir = event.key === "[" || event.key === "{" ? -1 : 1;
          const next =
            state.tabs[(idx + dir + state.tabs.length) % state.tabs.length];
          handleSelectTab(next.path);
        }
        return;
      }
      if (key === "p" && !event.shiftKey && !event.altKey) {
        if (activeProjectIdRef.current) {
          event.preventDefault();
          setQuickOpenOpen(true);
        }
        return;
      }
      if (key === "f" && event.shiftKey && !event.altKey) {
        event.preventDefault();
        setSidebarMode("search");
        setSearchFocusSeq((seq) => seq + 1);
        return;
      }
      if (key === "s" && !event.shiftKey && !event.altKey) {
        const projectId = activeProjectIdRef.current;
        const activePath = projectId
          ? (editorByProjectRef.current[projectId]?.activePath ?? null)
          : null;
        if (activePath) {
          event.preventDefault();
          void handleSaveTab(activePath);
        }
        return;
      }
      if (key === "w" && !event.shiftKey && !event.altKey) {
        const projectId = activeProjectIdRef.current;
        const activePath = projectId
          ? (editorByProjectRef.current[projectId]?.activePath ?? null)
          : null;
        if (activePath) {
          event.preventDefault();
          handleCloseTab(activePath);
        }
        return;
      }
      if (event.shiftKey && key === "o") {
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
  }, [
    handleCloseTab,
    handleCreateTerminal,
    handleOpenPicker,
    handleOpenSettings,
    handleSaveTab,
    handleSelectProject,
    handleSelectTab,
    projects,
  ]);

  return (
    <div className="app-shell">
      {!isDesktop ? (
        <div className="preview-banner" role="note">
          Opened outside Tauri — live <code>bare-server</code> IPC controls,
          filesystem I/O, and persistent PTY terminals run in the desktop shell.
        </div>
      ) : null}

      <div className="workspace-grid">
        <ProjectSidebar
          projects={projects}
          activeProjectId={activeProjectId}
          activeProjectRoot={activeProject?.root_path ?? null}
          activeFilePath={activeEditorState.activePath}
          sidebarMode={sidebarMode}
          searchFocusSeq={searchFocusSeq}
          pathFormOpen={pathFormOpen}
          isDesktop={isDesktop}
          busy={busy}
          onSelectProject={(id) => void handleSelectProject(id)}
          onOpenPicker={() => void handleOpenPicker()}
          onTogglePathForm={setPathFormOpen}
          onOpenPath={handleOpenPath}
          onCloseProject={(id) => void handleCloseProject(id)}
          onSidebarModeChange={(mode) => {
            setSidebarMode(mode);
            if (mode === "search") {
              setSearchFocusSeq((seq) => seq + 1);
            }
          }}
          onOpenFile={(absPath, relPath) => void handleOpenFile(absPath, relPath)}
          onOpenMatch={(absPath, relPath, line, col) =>
            void handleOpenFile(absPath, relPath, { line, col })
          }
        />

        <div className="main-column">
          <EditorPanel
            projectName={activeProject?.name ?? null}
            projectRoot={activeProject?.root_path ?? null}
            tabs={activeEditorState.tabs}
            activePath={activeEditorState.activePath}
            themes={plugins.themes}
            selectedThemeId={selectedThemeId}
            activeTheme={activeTheme}
            grammarPlugin={activeGrammar}
            diagnostics={activeDiagnostics}
            focusTrigger={editorFocusTrigger}
            jumpTarget={jumpTarget}
            notice={editorNotice}
            isDesktop={isDesktop}
            onSelectTab={handleSelectTab}
            onCloseTab={handleCloseTab}
            onChangeContent={handleChangeTabContent}
            onSaveTab={(path) => void handleSaveTab(path)}
            onReloadTab={(path) => void handleReloadTab(path)}
            onKeepMine={handleKeepMine}
            onOpenQuickOpen={() => setQuickOpenOpen(true)}
            onOpenSettings={() => void handleOpenSettings()}
            onSelectTheme={(id) => void handleSelectTheme(id)}
            onReloadPlugins={() => void handleReloadPlugins()}
            onGotoLocation={handleGotoLocation}
          />

          <TerminalPanel
            projectName={activeProject?.name ?? null}
            terminals={terminals}
            activeTerminalId={activeTerminalId}
            snapshot={snapshot}
            scrollOffset={scrollOffset}
            focusTrigger={terminalFocusTrigger}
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
        pluginCounts={{
          themes: plugins.themes.length,
          lsps: plugins.lsp_plugins.length,
          formatters: plugins.formatter_plugins.length,
        }}
        lastPingMs={lastPingMs}
        busy={busy}
        error={error}
        onPing={() => void handlePing()}
        onRefresh={() => void handleRefresh()}
      />

      <QuickOpenDialog
        open={quickOpenOpen}
        projectRoot={activeProject?.root_path ?? null}
        isDesktop={isDesktop}
        onClose={() => setQuickOpenOpen(false)}
        onSelectFile={(absPath, relPath) => void handleOpenFile(absPath, relPath)}
      />
    </div>
  );
}
