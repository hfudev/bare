import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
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
  isMacPlatform,
  killTerminal,
  listenLspDiagnostics,
  listenMenuActions,
  listenOpenTargets,
  listenTerminalSnapshots,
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

interface ProjectEditorState {
  tabs: EditorTab[];
  activePath: string | null;
}

const EMPTY_EDITOR_STATE: ProjectEditorState = {
  tabs: [],
  activePath: null,
};
const EMPTY_DIAGNOSTICS: LspDiagnostic[] = [];

const LAYOUT_STORAGE_KEY = "bare.layout.v1";
const TABS_STORAGE_KEY = "bare.tabs.v1";
const MAX_CLOSED_TABS = 30;
const DEFAULT_SIDEBAR_WIDTH = 264;
const MIN_SIDEBAR_WIDTH = 160;
const MAX_SIDEBAR_WIDTH = 600;
const MIN_MAIN_WIDTH = 280;
const DEFAULT_TERMINAL_HEIGHT = 260;
const MIN_TERMINAL_HEIGHT = 110;
const MIN_EDITOR_HEIGHT = 120;
const KEYBOARD_RESIZE_STEP = 16;
const DEFAULT_FONT_SIZE = 13;
const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 22;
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

interface LayoutState {
  sidebarWidth: number;
  sidebarOpen: boolean;
  terminalHeight: number;
  terminalOpen: boolean;
  fontSize: number;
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

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function loadLayoutState(): LayoutState {
  const defaults: LayoutState = {
    sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
    sidebarOpen: true,
    terminalHeight: DEFAULT_TERMINAL_HEIGHT,
    terminalOpen: true,
    fontSize: DEFAULT_FONT_SIZE,
  };
  try {
    const raw = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) {
      return defaults;
    }
    const parsed = JSON.parse(raw) as Partial<LayoutState>;
    return {
      sidebarWidth:
        typeof parsed.sidebarWidth === "number" &&
        Number.isFinite(parsed.sidebarWidth)
          ? clamp(parsed.sidebarWidth, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH)
          : defaults.sidebarWidth,
      sidebarOpen:
        typeof parsed.sidebarOpen === "boolean"
          ? parsed.sidebarOpen
          : defaults.sidebarOpen,
      terminalHeight:
        typeof parsed.terminalHeight === "number" &&
        Number.isFinite(parsed.terminalHeight)
          ? Math.max(MIN_TERMINAL_HEIGHT, parsed.terminalHeight)
          : defaults.terminalHeight,
      terminalOpen:
        typeof parsed.terminalOpen === "boolean"
          ? parsed.terminalOpen
          : defaults.terminalOpen,
      fontSize:
        typeof parsed.fontSize === "number" && Number.isFinite(parsed.fontSize)
          ? clamp(Math.round(parsed.fontSize), MIN_FONT_SIZE, MAX_FONT_SIZE)
          : defaults.fontSize,
    };
  } catch {
    return defaults;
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
  const [initialLayout] = useState<LayoutState>(loadLayoutState);
  const [sidebarWidth, setSidebarWidth] = useState(initialLayout.sidebarWidth);
  const [sidebarOpen, setSidebarOpen] = useState(initialLayout.sidebarOpen);
  const [terminalHeight, setTerminalHeight] = useState(
    initialLayout.terminalHeight,
  );
  const [terminalOpen, setTerminalOpen] = useState(initialLayout.terminalOpen);
  const [fontSize, setFontSize] = useState(initialLayout.fontSize);
  const [wordWrap, setWordWrap] = useState(false);
  const [lspDiagnosticsEnabled, setLspDiagnosticsEnabled] = useState(false);
  const [diagnosticsByPath, setDiagnosticsByPath] = useState<
    Record<string, LspDiagnostic[]>
  >({});
  const [draggingAxis, setDraggingAxis] = useState<
    "sidebar" | "terminal" | null
  >(null);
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
            activeTerminalIdRef.current = next.activeTerminalId;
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
  const workspaceRef = useRef<HTMLDivElement>(null);
  const mainColumnRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    axis: "sidebar" | "terminal";
    pointerId: number;
    startPos: number;
    startSize: number;
  } | null>(null);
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
      document.body.classList.remove("is-resizing-col", "is-resizing-row");
    };
  }, []);

  useEffect(() => {
    try {
      const payload: LayoutState = {
        sidebarWidth,
        sidebarOpen,
        terminalHeight,
        terminalOpen,
        fontSize,
      };
      window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage quota/availability errors.
    }
  }, [fontSize, sidebarOpen, sidebarWidth, terminalHeight, terminalOpen]);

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

  const endResizeDrag = useCallback(() => {
    dragRef.current = null;
    setDraggingAxis(null);
    document.body.classList.remove("is-resizing-col", "is-resizing-row");
  }, []);

  const clampSidebarWidth = useCallback((width: number) => {
    const workspaceWidth = workspaceRef.current?.getBoundingClientRect().width;
    const maxWidth = workspaceWidth
      ? Math.max(
          MIN_SIDEBAR_WIDTH,
          Math.min(MAX_SIDEBAR_WIDTH, workspaceWidth - MIN_MAIN_WIDTH),
        )
      : MAX_SIDEBAR_WIDTH;
    return Math.round(clamp(width, MIN_SIDEBAR_WIDTH, maxWidth));
  }, []);

  const clampTerminalHeight = useCallback((height: number) => {
    const mainHeight = mainColumnRef.current?.getBoundingClientRect().height;
    const maxHeight = mainHeight
      ? Math.max(MIN_TERMINAL_HEIGHT, mainHeight - MIN_EDITOR_HEIGHT)
      : height;
    return Math.round(clamp(height, MIN_TERMINAL_HEIGHT, maxHeight));
  }, []);

  const handleSidebarResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) {
        return;
      }
      event.preventDefault();
      const renderedWidth =
        workspaceRef.current?.firstElementChild?.getBoundingClientRect().width ??
        sidebarWidth;
      dragRef.current = {
        axis: "sidebar",
        pointerId: event.pointerId,
        startPos: event.clientX,
        startSize: renderedWidth,
      };
      setDraggingAxis("sidebar");
      document.body.classList.add("is-resizing-col");
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [sidebarWidth],
  );

  const handleSidebarResizeMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.axis !== "sidebar" || drag.pointerId !== event.pointerId) {
        return;
      }
      setSidebarWidth(
        clampSidebarWidth(drag.startSize + (event.clientX - drag.startPos)),
      );
    },
    [clampSidebarWidth],
  );

  const handleTerminalResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) {
        return;
      }
      event.preventDefault();
      const renderedHeight =
        mainColumnRef.current?.lastElementChild?.getBoundingClientRect().height ??
        terminalHeight;
      dragRef.current = {
        axis: "terminal",
        pointerId: event.pointerId,
        startPos: event.clientY,
        startSize: renderedHeight,
      };
      setDraggingAxis("terminal");
      document.body.classList.add("is-resizing-row");
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [terminalHeight],
  );

  const handleTerminalResizeMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.axis !== "terminal" || drag.pointerId !== event.pointerId) {
        return;
      }
      setTerminalHeight(
        clampTerminalHeight(drag.startSize - (event.clientY - drag.startPos)),
      );
    },
    [clampTerminalHeight],
  );

  const handleSidebarResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        setSidebarWidth((prev) => clampSidebarWidth(prev - KEYBOARD_RESIZE_STEP));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setSidebarWidth((prev) => clampSidebarWidth(prev + KEYBOARD_RESIZE_STEP));
      }
    },
    [clampSidebarWidth],
  );

  const handleTerminalResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setTerminalHeight((prev) =>
          clampTerminalHeight(prev + KEYBOARD_RESIZE_STEP),
        );
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        setTerminalHeight((prev) =>
          clampTerminalHeight(prev - KEYBOARD_RESIZE_STEP),
        );
      }
    },
    [clampTerminalHeight],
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

        const themeId = settings.theme ?? null;
        setSelectedThemeId(themeId);
        setWordWrap(Boolean(settings.wordWrap));
        setLspDiagnosticsEnabled(Boolean(settings.lspDiagnostics));
        const matchedTheme =
          (themeId && loadedPlugins.themes.find((t) => t.id === themeId)) ||
          null;
        applyThemePlugin(matchedTheme);

        const nextProjects = await listProjects();
        if (cancelled) {
          return;
        }
        setProjects(nextProjects);
        controller.seedProjects(nextProjects);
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
  }, [getTerminalController, loadProject]);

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
          void lspDidClose(tab.path).catch(() => {});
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
            void lspDidClose(tab.path).catch(() => {});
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
              setWordWrap(Boolean(nextSettings.wordWrap));
              setLspDiagnosticsEnabled(Boolean(nextSettings.lspDiagnostics));
              const nextThemeId = nextSettings.theme ?? null;
              setSelectedThemeId(nextThemeId);
              const matched =
                (nextThemeId &&
                  pluginsRef.current.themes.find((t) => t.id === nextThemeId)) ||
                null;
              applyThemePlugin(matched);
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
    [showNotice, updateTab],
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

  const handleOpenPath = useCallback(
    async (rawPath: string) => {
      setBusy(true);
      setError(null);
      try {
        const opened = await openProject(rawPath);
        const nextProjects = await refreshProjects();
        getTerminalController().seedProjects(nextProjects);
        const target =
          nextProjects.find((item) => item.id === opened.id) ?? opened;
        await loadProject(target);
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
    },
    [getTerminalController, loadProject, refreshProjects],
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

  const handleCloseProject = useCallback(
    async (projectId: string) => {
      const closingTabs =
        editorByProjectRef.current[projectId]?.tabs ?? [];
      const dirtyCount = closingTabs.filter((tab) => tab.dirty).length;
      if (dirtyCount > 0) {
        const project = projectsRef.current.find((item) => item.id === projectId);
        const name = project?.name ?? "project";
        if (
          !window.confirm(
            `Project "${name}" has ${dirtyCount} unsaved file(s). Close anyway?`,
          )
        ) {
          return;
        }
      }
      setBusy(true);
      setError(null);
      try {
        const wasActive = projectId === activeProjectIdRef.current;
        await closeProject(projectId, true);
        getTerminalController().onProjectClosed(projectId);
        for (const tab of closingTabs) {
          void lspDidClose(tab.path).catch(() => {});
        }
        setEditorByProject((prev) => {
          const next = { ...prev };
          delete next[projectId];
          return next;
        });
        delete jumpHistoryRef.current[projectId];
        delete closedTabsRef.current[projectId];
        restoredProjectsRef.current.delete(projectId);
        if (wasActive) {
          setLspPanel(null);
        }
        const nextProjects = await refreshProjects();
        getTerminalController().seedProjects(nextProjects);
        if (wasActive) {
          await loadProject(nextProjects[0] ?? null);
        }
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
    },
    [getTerminalController, loadProject, refreshProjects],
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
      await refreshProjects();
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [getTerminalController, refreshProjects]);

  const handleKillTerminal = useCallback(
    async (terminalId: string) => {
      setError(null);
      try {
        await getTerminalController().killTerminal(terminalId);
        await refreshProjects();
      } catch (err) {
        setError(errorMessage(err));
      }
    },
    [getTerminalController, refreshProjects],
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
          const list = projectsRef.current;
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
              onPointerDown={handleSidebarResizeStart}
              onPointerMove={handleSidebarResizeMove}
              onPointerUp={endResizeDrag}
              onPointerCancel={endResizeDrag}
              onLostPointerCapture={endResizeDrag}
              onDoubleClick={() => setSidebarWidth(DEFAULT_SIDEBAR_WIDTH)}
              onKeyDown={handleSidebarResizeKeyDown}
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
            onSaveTab={(path) => void handleSaveTab(path)}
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
                onPointerDown={handleTerminalResizeStart}
                onPointerMove={handleTerminalResizeMove}
                onPointerUp={endResizeDrag}
                onPointerCancel={endResizeDrag}
                onLostPointerCapture={endResizeDrag}
                onDoubleClick={() => setTerminalHeight(DEFAULT_TERMINAL_HEIGHT)}
                onKeyDown={handleTerminalResizeKeyDown}
              />

              <TerminalPanel
                projectName={activeProject?.name ?? null}
                terminals={terminals}
                activeTerminalId={activeTerminalId}
                snapshot={snapshot}
                scrollOffset={scrollOffset}
                loading={terminalsLoading}
                fontSize={fontSize}
                onSelectTerminal={handleSelectTerminal}
                onCreateTerminal={() => void handleCreateTerminal()}
                onKillTerminal={(id) => void handleKillTerminal(id)}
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
