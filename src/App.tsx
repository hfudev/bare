import { useCallback, useEffect, useRef, useState } from "react";

import type { JumpTarget } from "./components/CodeMirrorEditor";
import { EditorPanel, type EditorTab } from "./components/EditorPanel";
import {
  ProjectSidebar,
  type SidebarMode,
} from "./components/ProjectSidebar";
import { PluginsDialog } from "./components/PluginsDialog";
import { QuickOpenDialog } from "./components/QuickOpenDialog";
import { TerminalPanel } from "./components/TerminalPanel";
import {
  basename,
  clearTerminal,
  closeProject,
  createTerminal,
  ensureServer,
  ensureSettingsFile,
  errorMessage,
  formatDocument,
  getEditorSettings,
  isMacPlatform,
  killTerminal,
  listenMenuActions,
  listenOpenTargets,
  listenTerminalSnapshots,
  listPlugins,
  listProjects,
  listTerminals,
  type LspCallHierarchy,
  lspDidChange,
  lspDidClose,
  lspDidOpen,
  lspDidSave,
  type LspLocation,
  openProject,
  pickProjectFolder,
  type PluginRegistrySnapshot,
  type ProjectInfo,
  readFileText,
  reloadPlugins,
  resizeTerminal,
  sendTerminalInput,
  setActiveTerminal,
  setEditorTheme,
  statFileChange,
  subscribeTerminal,
  type TerminalInfo,
  type TerminalSnapshot,
  writeFileText,
} from "./lib/bareApi";
import {
  type AppAction,
  dispatchFocusedCommand,
  dispatchGlobalCommand,
  matchAppShortcut,
} from "./lib/keymaps";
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

function useTauriSubscription<T>(
  subscribe: (handler: (payload: T) => void) => Promise<() => void>,
  onPayload: (payload: T) => void,
  onCleanup?: () => void,
): void {
  const onPayloadRef = useRef(onPayload);
  const onCleanupRef = useRef(onCleanup);
  onPayloadRef.current = onPayload;
  onCleanupRef.current = onCleanup;

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void subscribe((payload) => {
      if (!disposed) {
        onPayloadRef.current(payload);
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
      onCleanupRef.current?.();
    };
  }, [subscribe]);
}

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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [terminals, setTerminals] = useState<TerminalInfo[]>([]);
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<TerminalSnapshot | null>(null);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [pathFormOpen, setPathFormOpen] = useState(false);

  const [sidebarMode, setSidebarMode] = useState<SidebarMode>("files");
  const [searchFocusSeq, setSearchFocusSeq] = useState(0);
  const [quickOpenOpen, setQuickOpenOpen] = useState(false);
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const [editorByProject, setEditorByProject] = useState<
    Record<string, ProjectEditorState>
  >({});
  const [jumpTarget, setJumpTarget] = useState<JumpTarget | null>(null);
  const [callHierarchy, setCallHierarchy] = useState<LspCallHierarchy | null>(
    null,
  );
  const [editorNotice, setEditorNotice] = useState<string | null>(null);
  const [plugins, setPlugins] = useState<PluginRegistrySnapshot>({
    themes: [],
    lsp_plugins: [],
    formatter_plugins: [],
    warnings: [],
  });
  const [selectedThemeId, setSelectedThemeId] = useState<string | null>(null);

  const selectionVersionRef = useRef(0);
  const activeTerminalIdRef = useRef<string | null>(activeTerminalId);
  activeTerminalIdRef.current = activeTerminalId;
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const editorByProjectRef = useRef(editorByProject);
  editorByProjectRef.current = editorByProject;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const terminalsRef = useRef(terminals);
  terminalsRef.current = terminals;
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

  const refreshProjects = useCallback(async () => {
    const [, nextProjects] = await Promise.all([
      ensureServer(),
      listProjects(),
    ]);
    setProjects(nextProjects);
    return nextProjects;
  }, []);

  const activateTerminal = useCallback(
    async (projectId: string | null, terminalId: string | null, offset = 0) => {
      setActiveTerminalId(terminalId);
      setScrollOffset(offset);
      if (!terminalId) {
        setSnapshot(null);
      }
      if (projectId && terminalId) {
        void setActiveTerminal(projectId, terminalId).catch(() => {});
      }
      await subscribeTerminal(terminalId, offset);
    },
    [],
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
  useTauriSubscription(
    listenTerminalSnapshots,
    (next) => {
      if (next.terminal_id !== activeTerminalIdRef.current) {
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
    },
    () => {
      void subscribeTerminal(null, 0).catch(() => {});
    },
  );

  // Initial bootstrap: ensure daemon is running, load declarative plugins/theme, restore shells.
  const bootstrap = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const [, loadedPlugins, settings] = await Promise.all([
        ensureServer(),
        listPlugins(),
        getEditorSettings(),
      ]);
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
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [loadProjectTerminals]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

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
        const read = await readFileText(absPath);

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
        void lspDidOpen(
          tab.path,
          tab.language,
          tab.content,
          project?.root_path ?? null,
        ).catch(() => {});
      } catch (err) {
        setError(errorMessage(err));
      }
    },
    [updateProjectEditor],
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
      void lspDidClose(path).catch(() => {});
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
    [updateProjectEditor],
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
      if (tab) {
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
    [updateTab],
  );

  const handleSaveTab = useCallback(
    async (path: string) => {
      const projectId = activeProjectIdRef.current;
      if (!projectId) {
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
        setError(errorMessage(err));
      } finally {
        savingPathsRef.current.delete(path);
      }
    },
    [showNotice, updateTab],
  );

  const handleReloadTab = useCallback(
    async (path: string) => {
      const projectId = activeProjectIdRef.current;
      if (!projectId) {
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
        setError(errorMessage(err));
      }
    },
    [showNotice, updateTab],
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
    try {
      const settingsPath = await ensureSettingsFile();
      await handleOpenFile(settingsPath, "settings.json");
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [handleOpenFile]);

  const handleSelectTheme = useCallback(
    async (themeId: string | null) => {
      setSelectedThemeId(themeId);
      const matched =
        (themeId && plugins.themes.find((t) => t.id === themeId)) || null;
      applyThemePlugin(matched);
      try {
        await setEditorTheme(themeId);
        showNotice(matched ? `Theme: ${matched.name}` : "Theme: System");
      } catch (err) {
        setError(errorMessage(err));
      }
    },
    [plugins.themes, showNotice],
  );

  const handleReloadPlugins = useCallback(async () => {
    try {
      const reloaded = await reloadPlugins();
      setPlugins(reloaded);
      const matched =
        (selectedThemeId &&
          reloaded.themes.find((t) => t.id === selectedThemeId)) ||
        null;
      if (selectedThemeId && !matched) {
        setSelectedThemeId(null);
      }
      applyThemePlugin(matched);
      if (reloaded.warnings.length > 0) {
        showNotice(`Plugins reloaded (${reloaded.warnings.length} warning(s))`);
      } else {
        showNotice(
          `Plugins: ${reloaded.themes.length}T · ${reloaded.lsp_plugins.length}L · ${reloaded.formatter_plugins.length}F`,
        );
      }
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [selectedThemeId, showNotice]);

  const handleGotoLocation = useCallback(
    (location: LspLocation) => {
      void handleOpenFile(location.path, undefined, {
        line: location.line,
        col: location.col,
      });
    },
    [handleOpenFile],
  );

  const handleCallHierarchy = useCallback(
    (result: LspCallHierarchy | null, notice?: string) => {
      if (result) {
        setCallHierarchy(result);
      } else if (notice) {
        setCallHierarchy(null);
        showNotice(notice);
      }
    },
    [showNotice],
  );

  // Poll open tabs in the active project and on window focus to sync external disk edits.
  useEffect(() => {
    if (!activeProjectId) {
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
  }, [activeProjectId, showNotice, updateTab]);

  const handleOpenPath = useCallback(
    async (rawPath: string) => {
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

        await refreshProjects();
        setActiveProjectId(opened.id);
        activeProjectIdRef.current = opened.id;
        setTerminals(nextTerminals);
        await activateTerminal(opened.id, targetId, 0);
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
    },
    [activateTerminal, refreshProjects],
  );

  const handleOpenPicker = useCallback(async () => {
    try {
      const selected = await pickProjectFolder();
      if (selected) {
        await handleOpenPath(selected);
      }
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [handleOpenPath]);

  const handleSelectProject = useCallback(
    async (projectId: string) => {
      const project = projects.find((item) => item.id === projectId);
      if (!project) {
        return;
      }
      setError(null);
      setCallHierarchy(null);
      try {
        await loadProjectTerminals(project);
      } catch (err) {
        setError(errorMessage(err));
      }
    },
    [loadProjectTerminals, projects],
  );

  const handleCloseProject = useCallback(
    async (projectId: string) => {
      setBusy(true);
      setError(null);
      try {
        await closeProject(projectId, true);
        const closingTabs =
          editorByProjectRef.current[projectId]?.tabs ?? [];
        for (const tab of closingTabs) {
          void lspDidClose(tab.path).catch(() => {});
        }
        setEditorByProject((prev) => {
          const next = { ...prev };
          delete next[projectId];
          return next;
        });
        if (projectId === activeProjectId) {
          setCallHierarchy(null);
        }
        const nextProjects = await refreshProjects();
        if (projectId === activeProjectId) {
          await loadProjectTerminals(nextProjects[0] ?? null);
        }
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
    },
    [activeProjectId, loadProjectTerminals, refreshProjects],
  );

  const handleCreateTerminal = useCallback(async () => {
    if (!activeProjectId) {
      return;
    }
    setError(null);
    try {
      const created = await createTerminal(activeProjectId, 80, 24);
      setTerminals((prev) => [...prev, created]);
      await activateTerminal(activeProjectId, created.id, 0);
      await refreshProjects();
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [activeProjectId, activateTerminal, refreshProjects]);

  const handleKillTerminal = useCallback(
    async (terminalId: string) => {
      if (!activeProjectId) {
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
        await refreshProjects();
      } catch (err) {
        setError(errorMessage(err));
      }
    },
    [activeProjectId, activeTerminalId, activateTerminal, refreshProjects],
  );

  const handleSelectTerminal = useCallback(
    (terminalId: string) => {
      if (!activeProjectId) {
        return;
      }
      void activateTerminal(activeProjectId, terminalId, 0).catch((err) => {
        setError(errorMessage(err));
      });
    },
    [activeProjectId, activateTerminal],
  );

  const handleTerminalInput = useCallback(
    (data: string) => {
      if (!activeTerminalId || !data) {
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
          setError(errorMessage(err));
        } finally {
          queue.inFlight = false;
          if (queue.pending.length > 0) {
            void drain();
          }
        }
      };

      void drain();
    },
    [activeTerminalId],
  );

  const handleTerminalResize = useCallback(
    (cols: number, rows: number) => {
      if (!activeTerminalId) {
        return;
      }
      void resizeTerminal(activeTerminalId, cols, rows).catch(() => {});
    },
    [activeTerminalId],
  );

  const handleScrollChange = useCallback(
    (offset: number) => {
      setScrollOffset(offset);
      if (!activeTerminalId) {
        return;
      }
      void subscribeTerminal(activeTerminalId, offset).catch(() => {});
    },
    [activeTerminalId],
  );

  const handleClearTerminal = useCallback(() => {
    if (!activeTerminalId) {
      return;
    }
    const id = activeTerminalId;
    setScrollOffset(0);
    void subscribeTerminal(id, 0).catch(() => {});
    void clearTerminal(id).catch(() => {
      // Fallback for an older running bare-server without Request::ClearTerminal.
      handleTerminalInput("\x0c");
    });
  }, [activeTerminalId, handleTerminalInput]);

  const activeProject =
    projects.find((project) => project.id === activeProjectId) ?? null;
  const activeEditorState = activeProjectId
    ? (editorByProject[activeProjectId] ?? EMPTY_EDITOR_STATE)
    : EMPTY_EDITOR_STATE;
  const activeTheme =
    (selectedThemeId &&
      plugins.themes.find((t) => t.id === selectedThemeId)) ||
    null;

  const getActiveTabPath = useCallback(() => {
    const pid = activeProjectIdRef.current;
    return pid ? (editorByProjectRef.current[pid]?.activePath ?? null) : null;
  }, []);

  const runAppAction = useCallback(
    (action: AppAction) => {
      if (typeof action !== "string") {
        if (action.type === "select-project") {
          const target = projectsRef.current[action.index];
          if (target) {
            void handleSelectProject(target.id);
          }
        } else {
          const target = terminalsRef.current[action.index];
          if (target) {
            handleSelectTerminal(target.id);
            dispatchGlobalCommand("focus-terminal");
          }
        }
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
          const active = getActiveTabPath();
          if (active) {
            void handleSaveTab(active);
          }
          break;
        }
        case "close-tab": {
          const active = getActiveTabPath();
          if (active) {
            handleCloseTab(active);
          }
          break;
        }
        case "select-all": {
          if (dispatchFocusedCommand("select-all")) {
            return;
          }
          const active = document.activeElement;
          if (
            active instanceof HTMLInputElement ||
            active instanceof HTMLTextAreaElement
          ) {
            active.select();
          } else {
            document.execCommand("selectAll");
          }
          break;
        }
        case "search-project":
          setSidebarMode("search");
          setSearchFocusSeq((seq) => seq + 1);
          break;
      }
    },
    [
      getActiveTabPath,
      handleCloseTab,
      handleOpenPicker,
      handleOpenSettings,
      handleSaveTab,
      handleSelectProject,
      handleSelectTerminal,
    ],
  );

  // Listen for single-instance CLI handoffs (`bare .`, `bare file:line:col`) via `bare-server`.
  useTauriSubscription(listenOpenTargets, (target) => {
    void (async () => {
      await handleOpenPath(target.project_root);
      if (target.file_path) {
        const jump = target.line
          ? { line: target.line, col: target.col ?? 1 }
          : undefined;
        await handleOpenFile(target.file_path, undefined, jump);
      }
    })();
  });

  // Listen for native macOS menu bar commands.
  useTauriSubscription(listenMenuActions, (action) => {
    runAppAction(action as AppAction);
  });

  // Global cross-platform `Mod` shortcuts run in the capture phase so child panes never need
  // negative shortcut blacklists.
  useEffect(() => {
    const isMac = isMacPlatform();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) {
        return;
      }
      const action = matchAppShortcut(event, isMac);
      if (!action) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      runAppAction(action);
    };

    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () =>
      window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [runAppAction]);

  return (
    <div className="app-shell">
      {error ? (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="editor-tab-close"
            aria-label="Dismiss error"
            onClick={() => setError(null)}
          >
            ×
          </button>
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
            callHierarchy={callHierarchy}
            jumpTarget={jumpTarget}
            notice={editorNotice}
            onSelectTab={handleSelectTab}
            onCloseTab={handleCloseTab}
            onChangeContent={handleChangeTabContent}
            onSaveTab={(path) => void handleSaveTab(path)}
            onReloadTab={(path) => void handleReloadTab(path)}
            onKeepMine={handleKeepMine}
            onOpenQuickOpen={() => setQuickOpenOpen(true)}
            onOpenSettings={() => void handleOpenSettings()}
            onSelectTheme={(id) => void handleSelectTheme(id)}
            onOpenPlugins={() => setPluginsOpen(true)}
            onGotoLocation={handleGotoLocation}
            onCallHierarchy={handleCallHierarchy}
            onCloseCallHierarchy={() => setCallHierarchy(null)}
          />

          <TerminalPanel
            projectName={activeProject?.name ?? null}
            terminals={terminals}
            activeTerminalId={activeTerminalId}
            snapshot={snapshot}
            scrollOffset={scrollOffset}
            onSelectTerminal={handleSelectTerminal}
            onCreateTerminal={() => void handleCreateTerminal()}
            onKillTerminal={(id) => void handleKillTerminal(id)}
            onClearTerminal={handleClearTerminal}
            onInput={handleTerminalInput}
            onResize={handleTerminalResize}
            onScrollChange={handleScrollChange}
          />
        </div>
      </div>

      <QuickOpenDialog
        open={quickOpenOpen}
        projectRoot={activeProject?.root_path ?? null}
        onClose={() => setQuickOpenOpen(false)}
        onSelectFile={(absPath, relPath) => void handleOpenFile(absPath, relPath)}
      />

      <PluginsDialog
        open={pluginsOpen}
        onClose={() => setPluginsOpen(false)}
        onChanged={handleReloadPlugins}
      />
    </div>
  );
}
