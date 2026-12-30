import {
  type CSSProperties,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { JumpTarget } from "./components/CodeMirrorEditor";
import {
  EditorPanel,
  type EditorTab,
  type LspPanelState,
} from "./components/EditorPanel";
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
  type GitWorktreeInfo,
  isMacPlatform,
  killTerminal,
  listenLspDiagnostics,
  listenMenuActions,
  listenOpenTargets,
  listenTerminalSnapshots,
  listGitWorktrees,
  listPlugins,
  listProjects,
  listTerminals,
  type LspCallHierarchy,
  type LspDiagnostic,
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
  relativePathFrom,
  reloadPlugins,
  resizeTerminal,
  resolveExistingFile,
  sendTerminalInput,
  setActiveTerminal,
  setEditorTheme,
  setWordWrap as saveWordWrapSetting,
  subscribeTerminal,
  writeFileText,
} from "./lib/bareApi";
import {
  clamp,
  DEFAULT_FONT_SIZE,
  DEFAULT_SIDEBAR_WIDTH,
  DEFAULT_TERMINAL_HEIGHT,
  MAX_FONT_SIZE,
  MAX_SIDEBAR_WIDTH,
  MIN_FONT_SIZE,
  MIN_SIDEBAR_WIDTH,
  MIN_TERMINAL_HEIGHT,
  useLayoutState,
} from "./lib/useLayoutState";
import {
  INITIAL_TERMINAL_CONTROLLER_STATE,
  type TerminalControllerState,
  TerminalSessionController,
} from "./lib/terminalController";
import {
  type AppAction,
  dispatchFocusedCommand,
  dispatchGlobalCommand,
  matchAppShortcut,
} from "./lib/keymaps";
import { detectLanguageId } from "./lib/languages";
import { applyThemePlugin } from "./lib/themes";
import {
  activeWorktreeContext,
  buildSidebarProjectGroups,
  mergeWorktreeInfoMap,
  normalizePath,
  orderedOpenProjects,
  selectNextProjectAfterClose,
  selectRefreshProbePaths,
  type SidebarProjectGroup,
} from "./lib/worktreeGroups";

interface ProjectEditorState {
  tabs: EditorTab[];
  activePath: string | null;
}

const EMPTY_EDITOR_STATE: ProjectEditorState = {
  tabs: [],
  activePath: null,
};
const EMPTY_DIAGNOSTICS: LspDiagnostic[] = [];

const TABS_STORAGE_KEY = "bare.tabs.v1";
const MAX_CLOSED_TABS = 30;
const MAX_JUMP_HISTORY = 100;

interface JumpHistoryStack {
  back: LspLocation[];
  forward: LspLocation[];
}

function sameLocation(a: LspLocation, b: LspLocation): boolean {
  return a.path === b.path && a.line === b.line && a.col === b.col;
}

function pushJumpEntry(stack: LspLocation[], location: LspLocation): void {
  const last = stack[stack.length - 1];
  if (last && sameLocation(last, location)) {
    return;
  }
  stack.push(location);
  if (stack.length > MAX_JUMP_HISTORY) {
    stack.shift();
  }
}

interface PersistedProjectTabs {
  paths: string[];
  activePath: string | null;
}

function loadPersistedTabs(): Record<string, PersistedProjectTabs> {
  try {
    const raw = window.localStorage.getItem(TABS_STORAGE_KEY);
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return {};
    }
    return parsed as Record<string, PersistedProjectTabs>;
  } catch {
    return {};
  }
}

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

export function App() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [worktreesByRepo, setWorktreesByRepo] = useState<
    Record<string, GitWorktreeInfo>
  >({});
  const [terminalState, setTerminalState] = useState<TerminalControllerState>(
    INITIAL_TERMINAL_CONTROLLER_STATE,
  );
  const {
    activeProjectId,
    activeTerminalId,
    terminals,
    snapshot,
    scrollOffset,
    loading: terminalsLoading,
  } = terminalState;
  const [pathFormOpen, setPathFormOpen] = useState(false);

  const [sidebarMode, setSidebarMode] = useState<SidebarMode>("files");
  const [searchFocusSeq, setSearchFocusSeq] = useState(0);
  const [quickOpenOpen, setQuickOpenOpen] = useState(false);
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const {
    sidebarWidth,
    setSidebarWidth,
    sidebarOpen,
    setSidebarOpen,
    terminalHeight,
    setTerminalHeight,
    terminalOpen,
    setTerminalOpen,
    fontSize,
    setFontSize,
    draggingAxis,
    workspaceRef,
    mainColumnRef,
    startResize,
    moveResize,
    endResizeDrag,
    keyResize,
  } = useLayoutState();
  const [wordWrap, setWordWrap] = useState(false);
  const [lspDiagnosticsEnabled, setLspDiagnosticsEnabled] = useState(false);
  const [diagnosticsByPath, setDiagnosticsByPath] = useState<
    Record<string, LspDiagnostic[]>
  >({});
  const [editorByProject, setEditorByProject] = useState<
    Record<string, ProjectEditorState>
  >({});
  const [jumpTarget, setJumpTarget] = useState<JumpTarget | null>(null);
  const [lspPanel, setLspPanel] = useState<LspPanelState | null>(null);
  const [editorNotice, setEditorNotice] = useState<string | null>(null);
  const [plugins, setPlugins] = useState<PluginRegistrySnapshot>({
    themes: [],
    lsp_plugins: [],
    formatter_plugins: [],
    warnings: [],
  });
  const [selectedThemeId, setSelectedThemeId] = useState<string | null>(null);

  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const editorByProjectRef = useRef(editorByProject);
  editorByProjectRef.current = editorByProject;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const worktreesByRepoRef = useRef(worktreesByRepo);
  worktreesByRepoRef.current = worktreesByRepo;
  const lastActiveProjectByRepoRef = useRef<Record<string, string>>({});
  const worktreeRefreshSeqRef = useRef(0);
  const worktreeRefreshInFlightRef = useRef(false);
  const worktreeSwitchSeqRef = useRef(0);
  const sidebarGroupsRef = useRef<SidebarProjectGroup[]>([]);
  const terminalsRef = useRef(terminals);
  terminalsRef.current = terminals;
  const controllerRef = useRef<TerminalSessionController | null>(null);
  const getTerminalController = useCallback(() => {
    if (!controllerRef.current) {
      controllerRef.current = new TerminalSessionController(
        {
          listTerminals,
          createTerminal,
          killTerminal,
          setActiveTerminal,
          subscribeTerminal,
        },
        {
          onChange: (next) => {
            activeProjectIdRef.current = next.activeProjectId;
            terminalsRef.current = next.terminals;
            setTerminalState(next);
          },
          onProjectMetaMutated: (
            projectId,
            terminalCount,
            nextActiveTerminalId,
          ) => {
            setProjects((prev) =>
              prev.map((project) =>
                project.id === projectId
                  ? {
                      ...project,
                      terminal_count: terminalCount,
                      active_terminal_id: nextActiveTerminalId,
                    }
                  : project,
              ),
            );
          },
        },
      );
    }
    return controllerRef.current;
  }, []);
  const terminalOpenRef = useRef(terminalOpen);
  terminalOpenRef.current = terminalOpen;
  const pluginsRef = useRef(plugins);
  pluginsRef.current = plugins;
  const wordWrapRef = useRef(wordWrap);
  wordWrapRef.current = wordWrap;
  const savingPathsRef = useRef<Set<string>>(new Set());
  const lspChangeTimersRef = useRef<Map<string, number>>(new Map());
  const noticeTimerRef = useRef<number | null>(null);
  const jumpNonceRef = useRef(0);
  const currentCursorRef = useRef<LspLocation | null>(null);
  const jumpHistoryRef = useRef<Record<string, JumpHistoryStack>>({});
  const closedTabsRef = useRef<Record<string, string[]>>({});
  const restoredProjectsRef = useRef<Set<string>>(new Set());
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

  // Persist open editor tab paths per project root so restart restores them.
  useEffect(() => {
    if (projects.length === 0) {
      return;
    }
    try {
      const persisted = loadPersistedTabs();
      for (const project of projects) {
        const state = editorByProject[project.id];
        if (!state) {
          continue;
        }
        persisted[project.root_path] = {
          paths: state.tabs.map((tab) => tab.path),
          activePath: state.activePath,
        };
      }
      window.localStorage.setItem(TABS_STORAGE_KEY, JSON.stringify(persisted));
    } catch {
      // Ignore storage errors.
    }
  }, [editorByProject, projects]);

  // Warn before closing the window when any tab has unsaved changes.
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      const hasDirty = Object.values(editorByProjectRef.current).some((state) =>
        state.tabs.some((tab) => tab.dirty),
      );
      if (hasDirty) {
        event.preventDefault();
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  const applyLoadedSettings = useCallback(
    (
      settings: Awaited<ReturnType<typeof getEditorSettings>>,
      themes: PluginRegistrySnapshot["themes"],
    ) => {
      setWordWrap(Boolean(settings.wordWrap));
      setLspDiagnosticsEnabled(Boolean(settings.lspDiagnostics));
      const nextThemeId = settings.theme ?? null;
      setSelectedThemeId(nextThemeId);
      const matched =
        (nextThemeId && themes.find((t) => t.id === nextThemeId)) || null;
      applyThemePlugin(matched);
    },
    [],
  );

  const handleToggleTerminal = useCallback(() => {
    setTerminalOpen((prev) => {
      const next = !prev;
      window.requestAnimationFrame(() => {
        dispatchGlobalCommand(next ? "focus-terminal" : "focus-editor");
      });
      return next;
    });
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

  const refreshWorktrees = useCallback(
    async (
      targetProjects?: ProjectInfo[],
      onlyRepoRoot?: string,
      options?: { dedupe?: boolean },
    ) => {
      if (options?.dedupe && worktreeRefreshInFlightRef.current) {
        return;
      }
      const list = targetProjects ?? projectsRef.current;
      if (list.length === 0) {
        setWorktreesByRepo((prev) => (Object.keys(prev).length === 0 ? prev : {}));
        return;
      }

      const seq = ++worktreeRefreshSeqRef.current;
      const isFullRefresh = !onlyRepoRoot;
      if (isFullRefresh) {
        worktreeRefreshInFlightRef.current = true;
      }

      try {
        const snapshotMap = worktreesByRepoRef.current;
        let probePaths: string[];
        if (onlyRepoRoot) {
          const normTarget = normalizePath(onlyRepoRoot);
          const known = snapshotMap[normTarget];
          const knownPaths = known
            ? new Set(known.worktrees.map((wt) => normalizePath(wt.path)))
            : null;
          const matched = knownPaths
            ? list.filter((p) => knownPaths.has(normalizePath(p.root_path)))
            : list.filter((p) => normalizePath(p.root_path) === normTarget);
          const activeMatch = matched.find(
            (p) => p.id === activeProjectIdRef.current,
          );
          const chosen = activeMatch ?? matched[0];
          probePaths = chosen ? [chosen.root_path] : [];
        } else {
          probePaths = selectRefreshProbePaths(
            list,
            snapshotMap,
            activeProjectIdRef.current,
          );
        }

        if (probePaths.length === 0) {
          return;
        }

        const probedResults = await Promise.all(
          probePaths.map(async (probePath) => {
            const info = await listGitWorktrees(probePath).catch(() => null);
            if (info) {
              return { probePath, info };
            }
            // If a known repo probe failed (e.g. deleted worktree), retry an open sibling.
            const normProbe = normalizePath(probePath);
            const knownEntry = Object.entries(snapshotMap).find(([, entry]) =>
              entry.worktrees.some((wt) => normalizePath(wt.path) === normProbe),
            );
            if (knownEntry) {
              const knownPaths = new Set(
                knownEntry[1].worktrees.map((wt) => normalizePath(wt.path)),
              );
              const fallback = list.find(
                (p) =>
                  normalizePath(p.root_path) !== normProbe &&
                  knownPaths.has(normalizePath(p.root_path)),
              );
              if (fallback) {
                const retryInfo = await listGitWorktrees(fallback.root_path).catch(
                  () => null,
                );
                if (retryInfo) {
                  return { probePath: fallback.root_path, info: retryInfo };
                }
              }
            }
            return { probePath, info: null };
          }),
        );

        if (seq !== worktreeRefreshSeqRef.current && isFullRefresh) {
          return;
        }
        setWorktreesByRepo((prev) =>
          mergeWorktreeInfoMap(prev, probedResults, projectsRef.current),
        );
      } finally {
        if (isFullRefresh) {
          worktreeRefreshInFlightRef.current = false;
        }
      }
    },
    [],
  );

  const restoreProjectEditorTabs = useCallback(
    (project: ProjectInfo) => {
      if (restoredProjectsRef.current.has(project.id)) {
        return;
      }
      restoredProjectsRef.current.add(project.id);
      const saved = loadPersistedTabs()[project.root_path];
      if (!saved || saved.paths.length === 0) {
        return;
      }
      void (async () => {
        const loadedTabs: EditorTab[] = [];
        for (const filePath of saved.paths) {
          try {
            const read = await readFileText(filePath);
            const lang = detectLanguageId(read.path);
            loadedTabs.push({
              path: read.path,
              name: basename(read.path),
              relPath: relativePathFrom(project.root_path, read.path),
              language: lang,
              content: read.content,
              savedContent: read.content,
              version: 1,
              dirty: false,
              saving: false,
            });
            void lspDidOpen(
              read.path,
              lang,
              read.content,
              project.root_path,
            ).catch(() => {});
          } catch {
            // Skip deleted or unreadable files during restore.
          }
        }
        if (loadedTabs.length === 0) {
          return;
        }
        updateProjectEditor(project.id, (state) => {
          const existingPaths = new Set(state.tabs.map((t) => t.path));
          const merged = [
            ...loadedTabs.filter((t) => !existingPaths.has(t.path)),
            ...state.tabs,
          ];
          const preferredActive =
            state.activePath ??
            (saved.activePath &&
            merged.some((t) => t.path === saved.activePath)
              ? saved.activePath
              : merged[0].path);
          return { tabs: merged, activePath: preferredActive };
        });
      })();
    },
    [updateProjectEditor],
  );

  const loadProject = useCallback(
    async (project: ProjectInfo | null) => {
      if (project) {
        restoreProjectEditorTabs(project);
      }
      await getTerminalController().activateProject(project);
    },
    [getTerminalController, restoreProjectEditorTabs],
  );

  // Subscribe once to Tauri snapshot events before allowing any `subscribeTerminal` IPC call.
  useEffect(() => {
    const controller = getTerminalController();
    let disposed = false;
    let unlisten: (() => void) | null = null;
    let markReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    controller.setSnapshotListenerReady(readyPromise);

    void listenTerminalSnapshots((next) => {
      if (!disposed) {
        controller.receiveSnapshot(next);
      }
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {})
      .finally(() => {
        markReady();
      });

    return () => {
      disposed = true;
      markReady();
      unlisten?.();
      controller.disconnect();
    };
  }, [getTerminalController]);

  // Initial bootstrap: ensure daemon is running, load declarative plugins/theme, restore shells.
  useEffect(() => {
    let cancelled = false;
    const controller = getTerminalController();

    const run = async () => {
      setBusy(true);
      setError(null);
      try {
        const [, loadedPlugins, settings] = await Promise.all([
          ensureServer(),
          listPlugins(),
          getEditorSettings(),
        ]);
        if (cancelled) {
          return;
        }
        setPlugins(loadedPlugins);
        applyLoadedSettings(settings, loadedPlugins.themes);

        const nextProjects = await listProjects();
        if (cancelled) {
          return;
        }
        setProjects(nextProjects);
        controller.seedProjects(nextProjects);
        void refreshWorktrees(nextProjects);
        const first = nextProjects[0] ?? null;
        await loadProject(first);
      } catch (err) {
        if (!cancelled) {
          setError(errorMessage(err));
        }
      } finally {
        if (!cancelled) {
          setBusy(false);
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [applyLoadedSettings, getTerminalController, loadProject, refreshWorktrees]);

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
        } else {
          window.requestAnimationFrame(() =>
            dispatchGlobalCommand("focus-editor"),
          );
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
        } else {
          window.requestAnimationFrame(() =>
            dispatchGlobalCommand("focus-editor"),
          );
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

  const handlePathRenamed = useCallback(
    (
      oldAbsPath: string,
      newAbsPath: string,
      newRelPath: string,
      isDir: boolean,
    ) => {
      const projectId = activeProjectIdRef.current;
      if (!projectId) {
        return;
      }
      const project =
        projectsRef.current.find((item) => item.id === projectId) ?? null;
      const oldPrefix = `${oldAbsPath.replace(/\/+$/, "")}/`;
      updateProjectEditor(projectId, (state) => {
        let changed = false;
        const nextTabs = state.tabs.map((tab) => {
          const matchesExact = tab.path === oldAbsPath;
          const matchesChild = isDir && tab.path.startsWith(oldPrefix);
          if (!matchesExact && !matchesChild) {
            return tab;
          }
          changed = true;
          const nextPath = matchesExact
            ? newAbsPath
            : `${newAbsPath.replace(/\/+$/, "")}/${tab.path.slice(oldPrefix.length)}`;
          const nextRel = matchesExact
            ? newRelPath
            : relativePathFrom(project?.root_path ?? null, nextPath);
          const nextLang = detectLanguageId(nextPath);
          disposeTabLsp(tab.path);
          void lspDidOpen(
            nextPath,
            nextLang,
            tab.content,
            project?.root_path ?? null,
          ).catch(() => {});
          return {
            ...tab,
            path: nextPath,
            name: basename(nextPath),
            relPath: nextRel,
            language: nextLang,
          };
        });
        if (!changed) {
          return state;
        }
        let nextActive = state.activePath;
        if (state.activePath === oldAbsPath) {
          nextActive = newAbsPath;
        } else if (isDir && state.activePath?.startsWith(oldPrefix)) {
          nextActive = `${newAbsPath.replace(/\/+$/, "")}/${state.activePath.slice(oldPrefix.length)}`;
        }
        return { tabs: nextTabs, activePath: nextActive };
      });
    },
    [updateProjectEditor],
  );

  const handlePathDeleted = useCallback(
    (absPath: string, isDir: boolean) => {
      const projectId = activeProjectIdRef.current;
      if (!projectId) {
        return;
      }
      const prefix = `${absPath.replace(/\/+$/, "")}/`;
      updateProjectEditor(projectId, (state) => {
        const remaining = state.tabs.filter((tab) => {
          const match = tab.path === absPath || (isDir && tab.path.startsWith(prefix));
          if (match) {
            disposeTabLsp(tab.path);
          }
          return !match;
        });
        if (remaining.length === state.tabs.length) {
          return state;
        }
        const activeStillOpen =
          state.activePath &&
          remaining.some((tab) => tab.path === state.activePath);
        return {
          tabs: remaining,
          activePath: activeStillOpen
            ? state.activePath
            : (remaining[0]?.path ?? null),
        };
      });
    },
    [updateProjectEditor],
  );

  const pushClosedTab = useCallback((projectId: string, path: string) => {
    const stack = closedTabsRef.current[projectId] ?? [];
    const next = stack.filter((item) => item !== path);
    next.push(path);
    if (next.length > MAX_CLOSED_TABS) {
      next.shift();
    }
    closedTabsRef.current[projectId] = next;
  }, []);

  const disposeTabLsp = useCallback((path: string) => {
    const pendingTimer = lspChangeTimersRef.current.get(path);
    if (pendingTimer !== undefined) {
      window.clearTimeout(pendingTimer);
      lspChangeTimersRef.current.delete(path);
    }
    void lspDidClose(path).catch(() => {});
  }, []);

  const handleCloseTab = useCallback(
    (path: string) => {
      const projectId = activeProjectIdRef.current;
      if (!projectId) {
        return;
      }
      const state = editorByProjectRef.current[projectId] ?? EMPTY_EDITOR_STATE;
      const target = state.tabs.find((tab) => tab.path === path);
      if (!target) {
        return;
      }
      if (
        target.dirty &&
        !window.confirm(`"${target.name}" has unsaved changes. Close without saving?`)
      ) {
        return;
      }
      pushClosedTab(projectId, path);
      disposeTabLsp(path);
      updateProjectEditor(projectId, (prev) => {
        const idx = prev.tabs.findIndex((tab) => tab.path === path);
        if (idx < 0) {
          return prev;
        }
        const remaining = prev.tabs.filter((tab) => tab.path !== path);
        let nextActive = prev.activePath;
        if (prev.activePath === path) {
          nextActive = remaining[idx]?.path ?? remaining[idx - 1]?.path ?? null;
        }
        return { tabs: remaining, activePath: nextActive };
      });
    },
    [disposeTabLsp, pushClosedTab, updateProjectEditor],
  );

  const handleCloseOtherTabs = useCallback(
    (keepPath: string) => {
      const projectId = activeProjectIdRef.current;
      if (!projectId) {
        return;
      }
      const state = editorByProjectRef.current[projectId] ?? EMPTY_EDITOR_STATE;
      const closing = state.tabs.filter((tab) => tab.path !== keepPath);
      if (closing.length === 0) {
        return;
      }
      const dirtyCount = closing.filter((tab) => tab.dirty).length;
      if (
        dirtyCount > 0 &&
        !window.confirm(
          `${dirtyCount} other tab(s) have unsaved changes. Close them without saving?`,
        )
      ) {
        return;
      }
      for (const tab of closing) {
        pushClosedTab(projectId, tab.path);
        disposeTabLsp(tab.path);
      }
      updateProjectEditor(projectId, (prev) => ({
        tabs: prev.tabs.filter((tab) => tab.path === keepPath),
        activePath: keepPath,
      }));
    },
    [disposeTabLsp, pushClosedTab, updateProjectEditor],
  );

  const handleCloseSavedTabs = useCallback(() => {
    const projectId = activeProjectIdRef.current;
    if (!projectId) {
      return;
    }
    const state = editorByProjectRef.current[projectId] ?? EMPTY_EDITOR_STATE;
    const closing = state.tabs.filter((tab) => !tab.dirty);
    if (closing.length === 0) {
      return;
    }
    for (const tab of closing) {
      pushClosedTab(projectId, tab.path);
      disposeTabLsp(tab.path);
    }
    updateProjectEditor(projectId, (prev) => {
      const remaining = prev.tabs.filter((tab) => tab.dirty);
      const activeKept =
        prev.activePath && remaining.some((tab) => tab.path === prev.activePath);
      return {
        tabs: remaining,
        activePath: activeKept ? prev.activePath : (remaining[0]?.path ?? null),
      };
    });
  }, [disposeTabLsp, pushClosedTab, updateProjectEditor]);

  const handleReopenClosedTab = useCallback(() => {
    const projectId = activeProjectIdRef.current;
    if (!projectId) {
      return;
    }
    const stack = closedTabsRef.current[projectId];
    if (!stack || stack.length === 0) {
      return;
    }
    const openPaths = new Set(
      (editorByProjectRef.current[projectId] ?? EMPTY_EDITOR_STATE).tabs.map(
        (tab) => tab.path,
      ),
    );
    while (stack.length > 0) {
      const candidate = stack.pop()!;
      if (!openPaths.has(candidate)) {
        void handleOpenFile(candidate);
        return;
      }
    }
  }, [handleOpenFile]);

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

        await writeFileText(path, textToWrite);
        void lspDidSave(path, textToWrite).catch(() => {});

        if (/[\\/]settings\.json$/i.test(path)) {
          void getEditorSettings()
            .then((nextSettings) => {
              applyLoadedSettings(nextSettings, pluginsRef.current.themes);
            })
            .catch(() => {});
        }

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
    [applyLoadedSettings, showNotice, updateTab],
  );

  const handleOpenSettings = useCallback(async () => {
    try {
      const settingsPath = await ensureSettingsFile();
      await handleOpenFile(settingsPath, "settings.json");
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [handleOpenFile]);

  const handleToggleWordWrap = useCallback(async () => {
    const next = !wordWrapRef.current;
    setWordWrap(next);
    try {
      await saveWordWrapSetting(next);
      showNotice(next ? "Word wrap: On" : "Word wrap: Off");
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [showNotice]);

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

  const getJumpHistory = useCallback((projectId: string): JumpHistoryStack => {
    let history = jumpHistoryRef.current[projectId];
    if (!history) {
      history = { back: [], forward: [] };
      jumpHistoryRef.current[projectId] = history;
    }
    return history;
  }, []);

  const recordJumpOrigin = useCallback(
    (target: LspLocation) => {
      const projectId = activeProjectIdRef.current;
      const origin = currentCursorRef.current;
      if (!projectId || !origin || sameLocation(origin, target)) {
        return;
      }
      const history = getJumpHistory(projectId);
      pushJumpEntry(history.back, origin);
      history.forward.length = 0;
    },
    [getJumpHistory],
  );

  const handleGotoLocation = useCallback(
    (location: LspLocation) => {
      recordJumpOrigin(location);
      void handleOpenFile(location.path, undefined, {
        line: location.line,
        col: location.col,
      });
    },
    [handleOpenFile, recordJumpOrigin],
  );

  const handleShowLocations = useCallback(
    (
      title: string,
      symbol: string,
      locations: LspLocation[],
      emptyNotice: string,
    ) => {
      if (locations.length === 0) {
        setLspPanel(null);
        showNotice(emptyNotice);
        return;
      }
      if (locations.length === 1 && title !== "References") {
        handleGotoLocation(locations[0]);
        return;
      }
      setLspPanel({ kind: "locations", title, symbol, locations });
    },
    [handleGotoLocation, showNotice],
  );

  const handleNavigateHistory = useCallback(
    (direction: "back" | "forward") => {
      const projectId = activeProjectIdRef.current;
      if (!projectId) {
        return;
      }
      const history = getJumpHistory(projectId);
      const fromStack = direction === "back" ? history.back : history.forward;
      const toStack = direction === "back" ? history.forward : history.back;
      const target = fromStack.pop();
      if (!target) {
        return;
      }
      const origin = currentCursorRef.current;
      if (origin && !sameLocation(origin, target)) {
        pushJumpEntry(toStack, origin);
      }
      void handleOpenFile(target.path, undefined, {
        line: target.line,
        col: target.col,
      });
    },
    [getJumpHistory, handleOpenFile],
  );

  const handleOpenTerminalFileLink = useCallback(
    (
      rawPath: string,
      line: number | null,
      col: number | null,
      cwd: string,
    ) => {
      const projectId = activeProjectIdRef.current;
      const project = projectId
        ? projectsRef.current.find((item) => item.id === projectId)
        : undefined;
      const baseDir = cwd || project?.root_path || null;
      void resolveExistingFile(rawPath, baseDir)
        .then((resolved) => {
          if (resolved) {
            handleGotoLocation({
              path: resolved,
              line: line ?? 1,
              col: col ?? 1,
            });
          }
        })
        .catch(() => {});
    },
    [handleGotoLocation],
  );

  const handleCallHierarchy = useCallback(
    (result: LspCallHierarchy | null, notice?: string) => {
      if (result) {
        setLspPanel({ kind: "call-hierarchy", data: result });
      } else if (notice) {
        setLspPanel(null);
        showNotice(notice);
      }
    },
    [showNotice],
  );

  // Silently reload unmodified open tabs when the window regains focus.
  useEffect(() => {
    if (!activeProjectId) {
      return;
    }

    let stopped = false;
    const reloadCleanTabs = async () => {
      const projectId = activeProjectIdRef.current;
      if (!projectId || stopped) {
        return;
      }
      const project =
        projectsRef.current.find((item) => item.id === projectId) ?? null;
      const tabs = (editorByProjectRef.current[projectId] ?? EMPTY_EDITOR_STATE)
        .tabs;
      for (const tab of tabs) {
        if (
          stopped ||
          tab.dirty ||
          tab.saving ||
          savingPathsRef.current.has(tab.path)
        ) {
          continue;
        }
        try {
          const read = await readFileText(tab.path);
          if (stopped || savingPathsRef.current.has(tab.path)) {
            continue;
          }
          const latest = (
            editorByProjectRef.current[projectId] ?? EMPTY_EDITOR_STATE
          ).tabs.find((item) => item.path === tab.path);
          if (!latest || latest.dirty || latest.saving) {
            continue;
          }
          if (read.content !== latest.content) {
            updateTab(projectId, tab.path, (item) => ({
              ...item,
              content: read.content,
              savedContent: read.content,
              version: item.version + 1,
              dirty: false,
            }));
            void lspDidChange(
              tab.path,
              latest.language,
              read.content,
              project?.root_path ?? null,
            ).catch(() => {});
            showNotice(`Reloaded ${latest.name} from disk`);
          }
        } catch {
          // Ignore deleted or unreadable files during focus refresh.
        }
      }
    };

    const onFocus = () => {
      void reloadCleanTabs();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      stopped = true;
      window.removeEventListener("focus", onFocus);
    };
  }, [activeProjectId, showNotice, updateTab]);

  // Refresh Git worktree lists on window focus so added or removed worktrees appear live.
  useEffect(() => {
    const onFocus = () => {
      void refreshWorktrees(undefined, undefined, { dedupe: true });
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshWorktrees]);

  const handleOpenPath = useCallback(
    async (rawPath: string): Promise<boolean> => {
      setBusy(true);
      setError(null);
      try {
        const opened = await openProject(rawPath);
        const nextProjects = await refreshProjects();
        getTerminalController().seedProjects(nextProjects);
        void refreshWorktrees(nextProjects);
        const target =
          nextProjects.find((item) => item.id === opened.id) ?? opened;
        await loadProject(target);
        return true;
      } catch (err) {
        setError(errorMessage(err));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [getTerminalController, loadProject, refreshProjects, refreshWorktrees],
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
      worktreeSwitchSeqRef.current += 1;
      if (projectId === activeProjectIdRef.current) {
        return;
      }
      const project = projectsRef.current.find((item) => item.id === projectId);
      if (!project) {
        return;
      }
      setError(null);
      setLspPanel(null);
      try {
        await loadProject(project);
      } catch (err) {
        setError(errorMessage(err));
      }
    },
    [loadProject],
  );

  const handleSelectWorktree = useCallback(
    async (worktreePath: string) => {
      const normPath = normalizePath(worktreePath);
      const existing = projectsRef.current.find(
        (item) => normalizePath(item.root_path) === normPath,
      );
      if (existing) {
        await handleSelectProject(existing.id);
        return;
      }

      const switchSeq = ++worktreeSwitchSeqRef.current;
      setError(null);
      setLspPanel(null);
      try {
        const opened = await openProject(worktreePath);
        const nextProjects = await refreshProjects();
        getTerminalController().seedProjects(nextProjects);
        if (worktreeSwitchSeqRef.current !== switchSeq) {
          return;
        }
        const target =
          nextProjects.find((item) => item.id === opened.id) ?? opened;
        await loadProject(target);
        void refreshWorktrees(nextProjects);
      } catch (err) {
        if (worktreeSwitchSeqRef.current === switchSeq) {
          setError(errorMessage(err));
        }
      }
    },
    [
      getTerminalController,
      handleSelectProject,
      loadProject,
      refreshProjects,
      refreshWorktrees,
    ],
  );

  const handleCloseProjects = useCallback(
    async (projectIds: string[], displayName: string, isRepoGroup: boolean) => {
      const uniqueIds = Array.from(new Set(projectIds));
      if (uniqueIds.length === 0) {
        return;
      }
      const closingTabs = uniqueIds.flatMap(
        (id) => editorByProjectRef.current[id]?.tabs ?? [],
      );
      const dirtyCount = closingTabs.filter((tab) => tab.dirty).length;
      if (dirtyCount > 0) {
        const subject = isRepoGroup ? `Repository "${displayName}"` : `Project "${displayName}"`;
        if (
          !window.confirm(
            `${subject} has ${dirtyCount} unsaved file(s). Close anyway?`,
          )
        ) {
          return;
        }
      }

      const nextTarget = selectNextProjectAfterClose(
        uniqueIds,
        projectsRef.current,
        sidebarGroupsRef.current,
        activeProjectIdRef.current,
      );

      setBusy(true);
      setError(null);
      try {
        const wasActive =
          activeProjectIdRef.current !== null &&
          uniqueIds.includes(activeProjectIdRef.current);
        for (const id of uniqueIds) {
          await closeProject(id, true);
          getTerminalController().onProjectClosed(id);
        }
        for (const tab of closingTabs) {
          disposeTabLsp(tab.path);
        }
        setEditorByProject((prev) => {
          const next = { ...prev };
          for (const id of uniqueIds) {
            delete next[id];
          }
          return next;
        });
        for (const id of uniqueIds) {
          delete jumpHistoryRef.current[id];
          delete closedTabsRef.current[id];
          restoredProjectsRef.current.delete(id);
        }
        if (wasActive) {
          setLspPanel(null);
        }
        const nextProjects = await refreshProjects();
        getTerminalController().seedProjects(nextProjects);
        setWorktreesByRepo((prev) =>
          mergeWorktreeInfoMap(prev, [], nextProjects),
        );
        void refreshWorktrees(nextProjects);
        if (wasActive) {
          const resolvedNext = nextTarget
            ? (nextProjects.find((item) => item.id === nextTarget.id) ??
              nextProjects[0] ??
              null)
            : (nextProjects[0] ?? null);
          await loadProject(resolvedNext);
        }
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
    },
    [
      disposeTabLsp,
      getTerminalController,
      loadProject,
      refreshProjects,
      refreshWorktrees,
    ],
  );

  const handleCreateTerminal = useCallback(async () => {
    const projectId = activeProjectIdRef.current;
    if (!projectId) {
      return;
    }
    const project =
      projectsRef.current.find((item) => item.id === projectId) ?? null;
    setError(null);
    try {
      const created =
        await getTerminalController().createTerminalForActiveProject(
          project?.root_path,
        );
      if (created && activeProjectIdRef.current === projectId) {
        dispatchGlobalCommand("focus-terminal");
      }
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [getTerminalController]);

  const handleKillTerminal = useCallback(
    async (terminalId: string) => {
      setError(null);
      try {
        await getTerminalController().killTerminal(terminalId);
      } catch (err) {
        setError(errorMessage(err));
      }
    },
    [getTerminalController],
  );

  const handleRestartTerminal = useCallback(
    async (terminalId: string, cwd: string) => {
      const projectId = activeProjectIdRef.current;
      if (!projectId) {
        return;
      }
      const project =
        projectsRef.current.find((item) => item.id === projectId) ?? null;
      const controller = getTerminalController();
      setError(null);
      try {
        const created = await controller.createTerminalForActiveProject(
          cwd || project?.root_path,
        );
        if (created) {
          await controller.killTerminal(terminalId);
          if (activeProjectIdRef.current === projectId) {
            dispatchGlobalCommand("focus-terminal");
          }
        }
      } catch (err) {
        setError(errorMessage(err));
      }
    },
    [getTerminalController],
  );

  const handleSelectTerminal = useCallback(
    (terminalId: string) => {
      void getTerminalController()
        .selectTerminal(terminalId)
        .catch((err) => {
          setError(errorMessage(err));
        });
    },
    [getTerminalController],
  );

  const handleTerminalInput = useCallback(
    (data: string) => {
      const terminalId = getTerminalController().getState().activeTerminalId;
      if (!terminalId || !data) {
        return;
      }
      const queue = inputQueueRef.current;
      const last = queue.pending[queue.pending.length - 1];
      if (last && last.terminalId === terminalId) {
        last.data += data;
      } else {
        queue.pending.push({ terminalId, data });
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
    [getTerminalController],
  );

  const handleTerminalResize = useCallback(
    (cols: number, rows: number) => {
      const controller = getTerminalController();
      controller.setDefaultSize({ cols, rows });
      const terminalId = controller.getState().activeTerminalId;
      if (!terminalId) {
        return;
      }
      void resizeTerminal(terminalId, cols, rows).catch(() => {});
    },
    [getTerminalController],
  );

  const handleScrollChange = useCallback(
    (offset: number) => {
      getTerminalController().setScrollOffset(offset);
    },
    [getTerminalController],
  );

  const handleClearTerminal = useCallback(() => {
    const controller = getTerminalController();
    const id = controller.getState().activeTerminalId;
    if (!id) {
      return;
    }
    controller.setScrollOffset(0);
    void clearTerminal(id).catch(() => {
      // Fallback for an older running bare-server without Request::ClearTerminal.
      handleTerminalInput("\x0c");
    });
  }, [getTerminalController, handleTerminalInput]);

  const activeProject =
    projects.find((project) => project.id === activeProjectId) ?? null;
  const activeWorktree = useMemo(
    () => activeWorktreeContext(activeProject, worktreesByRepo),
    [activeProject, worktreesByRepo],
  );
  if (activeWorktree && activeProject) {
    lastActiveProjectByRepoRef.current[activeWorktree.repoRoot] =
      activeProject.id;
  }
  const sidebarGroups = useMemo(
    () =>
      buildSidebarProjectGroups(
        projects,
        worktreesByRepo,
        activeProjectId,
        lastActiveProjectByRepoRef.current,
      ),
    [activeProjectId, projects, worktreesByRepo],
  );
  sidebarGroupsRef.current = sidebarGroups;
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
          const target = sidebarGroupsRef.current[action.index]?.primaryProject;
          if (target && target.id !== activeProjectIdRef.current) {
            void handleSelectProject(target.id);
          }
        } else {
          const target = terminalsRef.current[action.index];
          if (target) {
            if (!terminalOpenRef.current) {
              setTerminalOpen(true);
            }
            handleSelectTerminal(target.id);
            window.requestAnimationFrame(() => {
              dispatchGlobalCommand("focus-terminal");
            });
          }
        }
        return;
      }

      switch (action) {
        case "settings":
          if (!activeProjectIdRef.current) {
            showNotice("Open a project first");
            break;
          }
          void handleOpenSettings();
          break;
        case "open-folder":
          void handleOpenPicker();
          break;
        case "quick-open":
          if (activeProjectIdRef.current) {
            setQuickOpenOpen(true);
          } else {
            showNotice("Open a project first");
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
          if (dispatchFocusedCommand("close-terminal")) {
            break;
          }
          const active = getActiveTabPath();
          if (active) {
            handleCloseTab(active);
          }
          break;
        }
        case "reopen-tab":
          handleReopenClosedTab();
          break;
        case "prev-tab":
        case "next-tab": {
          if (dispatchFocusedCommand(action)) {
            return;
          }
          const pid = activeProjectIdRef.current;
          if (!pid) {
            return;
          }
          const state = editorByProjectRef.current[pid] ?? EMPTY_EDITOR_STATE;
          if (state.tabs.length <= 1) {
            return;
          }
          const currentIdx = state.tabs.findIndex(
            (tab) => tab.path === state.activePath,
          );
          const delta = action === "prev-tab" ? -1 : 1;
          const nextIdx =
            currentIdx < 0
              ? 0
              : (currentIdx + delta + state.tabs.length) % state.tabs.length;
          handleSelectTab(state.tabs[nextIdx].path);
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
          setSidebarOpen(true);
          setSidebarMode("search");
          setSearchFocusSeq((seq) => seq + 1);
          break;
        case "toggle-terminal":
          handleToggleTerminal();
          break;
        case "new-terminal":
          dispatchFocusedCommand("new-terminal");
          break;
        case "navigate-back":
          handleNavigateHistory("back");
          break;
        case "navigate-forward":
          handleNavigateHistory("forward");
          break;
        case "zoom-in":
          setFontSize((prev) => clamp(prev + 1, MIN_FONT_SIZE, MAX_FONT_SIZE));
          break;
        case "zoom-out":
          setFontSize((prev) => clamp(prev - 1, MIN_FONT_SIZE, MAX_FONT_SIZE));
          break;
        case "zoom-reset":
          setFontSize(DEFAULT_FONT_SIZE);
          break;
        case "prev-project":
        case "next-project": {
          const list = orderedOpenProjects(sidebarGroupsRef.current);
          if (list.length <= 1) {
            return;
          }
          const currentIdx = list.findIndex(
            (item) => item.id === activeProjectIdRef.current,
          );
          const delta = action === "prev-project" ? -1 : 1;
          const nextIdx =
            currentIdx < 0 ? 0 : (currentIdx + delta + list.length) % list.length;
          const target = list[nextIdx];
          if (target) {
            void handleSelectProject(target.id);
          }
          break;
        }
      }
    },
    [
      getActiveTabPath,
      handleCloseTab,
      handleNavigateHistory,
      handleOpenPicker,
      handleOpenSettings,
      handleReopenClosedTab,
      handleSaveTab,
      handleSelectProject,
      handleSelectTab,
      handleSelectTerminal,
      handleToggleTerminal,
      setSidebarOpen,
      showNotice,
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

  // Listen for LSP diagnostics (rendered only when `lspDiagnostics: true` in settings.json).
  useTauriSubscription(listenLspDiagnostics, (payload) => {
    setDiagnosticsByPath((prev) => ({
      ...prev,
      [payload.path]: payload.diagnostics,
    }));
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
      if (action === "new-terminal") {
        if (dispatchFocusedCommand("new-terminal")) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (
        (action === "navigate-back" || action === "navigate-forward") &&
        !isMac &&
        document.activeElement?.closest(".terminal-pane")
      ) {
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
    <div
      className="app-shell"
      style={{ "--editor-font-size": `${fontSize}px` } as CSSProperties}
    >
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

      <div
        ref={workspaceRef}
        className="workspace-grid"
        style={{ "--sidebar-width": `${sidebarWidth}px` } as CSSProperties}
      >
        {sidebarOpen ? (
          <>
            <ProjectSidebar
              projectGroups={sidebarGroups}
              activeProjectRoot={activeProject?.root_path ?? null}
              activeWorktreeBranch={activeWorktree?.branchLabel || null}
              activeFilePath={activeEditorState.activePath}
              sidebarMode={sidebarMode}
              searchFocusSeq={searchFocusSeq}
              pathFormOpen={pathFormOpen}
              busy={busy}
              onSelectProject={(id) => void handleSelectProject(id)}
              onSelectWorktree={(wtPath) => void handleSelectWorktree(wtPath)}
              onRefreshRepoWorktrees={(repoRoot) =>
                void refreshWorktrees(undefined, repoRoot)
              }
              onOpenPicker={() => void handleOpenPicker()}
              onTogglePathForm={setPathFormOpen}
              onOpenPath={handleOpenPath}
              onCloseProject={(id) => {
                const target = projectsRef.current.find((item) => item.id === id);
                void handleCloseProjects([id], target?.name ?? "project", false);
              }}
              onCloseGroup={(group) =>
                void handleCloseProjects(
                  group.openProjects.map((item) => item.id),
                  group.name,
                  true,
                )
              }
              onSidebarModeChange={(mode) => {
                setSidebarMode(mode);
                if (mode === "search") {
                  setSearchFocusSeq((seq) => seq + 1);
                }
              }}
              onOpenFile={(absPath, relPath) => void handleOpenFile(absPath, relPath)}
              onPathRenamed={handlePathRenamed}
              onPathDeleted={handlePathDeleted}
              onOpenMatch={(absPath, relPath, line, col) => {
                recordJumpOrigin({ path: absPath, line, col });
                void handleOpenFile(absPath, relPath, { line, col });
              }}
            />

            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize sidebar"
              aria-valuemin={MIN_SIDEBAR_WIDTH}
              aria-valuemax={MAX_SIDEBAR_WIDTH}
              aria-valuenow={sidebarWidth}
              tabIndex={0}
              className={
                draggingAxis === "sidebar"
                  ? "split-handle split-handle--vertical split-handle--dragging"
                  : "split-handle split-handle--vertical"
              }
              onPointerDown={(e) => startResize("sidebar", e)}
              onPointerMove={(e) => moveResize("sidebar", e)}
              onPointerUp={endResizeDrag}
              onPointerCancel={endResizeDrag}
              onLostPointerCapture={endResizeDrag}
              onDoubleClick={() => setSidebarWidth(DEFAULT_SIDEBAR_WIDTH)}
              onKeyDown={(e) => keyResize("sidebar", e)}
            />
          </>
        ) : null}

        <div
          ref={mainColumnRef}
          className="main-column"
          style={{ "--terminal-height": `${terminalHeight}px` } as CSSProperties}
        >
          <EditorPanel
            projectName={activeProject?.name ?? null}
            projectRoot={activeProject?.root_path ?? null}
            tabs={activeEditorState.tabs}
            activePath={activeEditorState.activePath}
            themes={plugins.themes}
            selectedThemeId={selectedThemeId}
            activeTheme={activeTheme}
            wordWrap={wordWrap}
            onToggleWordWrap={() => void handleToggleWordWrap()}
            diagnostics={
              lspDiagnosticsEnabled && activeEditorState.activePath
                ? (diagnosticsByPath[activeEditorState.activePath] ??
                  EMPTY_DIAGNOSTICS)
                : EMPTY_DIAGNOSTICS
            }
            lspPanel={lspPanel}
            jumpTarget={jumpTarget}
            currentCursorRef={currentCursorRef}
            notice={editorNotice}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
            terminalOpen={terminalOpen}
            onToggleTerminal={handleToggleTerminal}
            onSelectTab={handleSelectTab}
            onCloseTab={handleCloseTab}
            onCloseOtherTabs={handleCloseOtherTabs}
            onCloseSavedTabs={handleCloseSavedTabs}
            onChangeContent={handleChangeTabContent}
            onSelectTheme={(id) => void handleSelectTheme(id)}
            onOpenPlugins={() => setPluginsOpen(true)}
            onGotoLocation={handleGotoLocation}
            onShowLocations={handleShowLocations}
            onCallHierarchy={handleCallHierarchy}
            onCloseLspPanel={() => setLspPanel(null)}
          />

          {terminalOpen ? (
            <>
              <div
                role="separator"
                aria-orientation="horizontal"
                aria-label="Resize terminal panel"
                aria-valuemin={MIN_TERMINAL_HEIGHT}
                aria-valuenow={terminalHeight}
                tabIndex={0}
                className={
                  draggingAxis === "terminal"
                    ? "split-handle split-handle--horizontal split-handle--dragging"
                    : "split-handle split-handle--horizontal"
                }
                onPointerDown={(e) => startResize("terminal", e)}
                onPointerMove={(e) => moveResize("terminal", e)}
                onPointerUp={endResizeDrag}
                onPointerCancel={endResizeDrag}
                onLostPointerCapture={endResizeDrag}
                onDoubleClick={() => setTerminalHeight(DEFAULT_TERMINAL_HEIGHT)}
                onKeyDown={(e) => keyResize("terminal", e)}
              />

              <TerminalPanel
                projectName={activeProject?.name ?? null}
                terminals={terminals}
                activeTerminalId={activeTerminalId}
                snapshot={snapshot}
                scrollOffset={scrollOffset}
                loading={terminalsLoading}
                fontSize={fontSize}
                themeAppearance={activeTheme?.appearance ?? null}
                onSelectTerminal={handleSelectTerminal}
                onCreateTerminal={() => void handleCreateTerminal()}
                onKillTerminal={(id) => void handleKillTerminal(id)}
                onRestartTerminal={(id, cwd) =>
                  void handleRestartTerminal(id, cwd)
                }
                onClearTerminal={handleClearTerminal}
                onOpenFileLink={handleOpenTerminalFileLink}
                onInput={handleTerminalInput}
                onResize={handleTerminalResize}
                onScrollChange={handleScrollChange}
              />
            </>
          ) : null}
        </div>
      </div>

      <QuickOpenDialog
        open={quickOpenOpen}
        projectRoot={activeProject?.root_path ?? null}
        activeFilePath={activeEditorState.activePath}
        onClose={() => setQuickOpenOpen(false)}
        onSelectFile={(absPath, relPath, jump) =>
          void handleOpenFile(absPath, relPath, jump)
        }
        onJumpActiveLine={(line, col) => {
          const activePath = activeEditorState.activePath;
          if (activePath) {
            handleGotoLocation({ path: activePath, line, col });
          }
        }}
      />

      <PluginsDialog
        open={pluginsOpen}
        onClose={() => setPluginsOpen(false)}
        onChanged={handleReloadPlugins}
      />
    </div>
  );
}
