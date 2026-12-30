import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

const LAYOUT_STORAGE_KEY = "bare.layout.v1";
export const DEFAULT_SIDEBAR_WIDTH = 264;
export const MIN_SIDEBAR_WIDTH = 160;
export const MAX_SIDEBAR_WIDTH = 600;
const MIN_MAIN_WIDTH = 280;
export const DEFAULT_TERMINAL_HEIGHT = 260;
export const MIN_TERMINAL_HEIGHT = 110;
const MIN_EDITOR_HEIGHT = 120;
const KEYBOARD_RESIZE_STEP = 16;
export const DEFAULT_FONT_SIZE = 13;
export const MIN_FONT_SIZE = 10;
export const MAX_FONT_SIZE = 22;

export type ResizeAxis = "sidebar" | "terminal";

interface LayoutState {
  sidebarWidth: number;
  sidebarOpen: boolean;
  terminalHeight: number;
  terminalOpen: boolean;
  fontSize: number;
}

export function clamp(value: number, min: number, max: number): number {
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

/** Manages persisted pane geometry, font size, and unified pointer/keyboard splitter resizing. */
export function useLayoutState() {
  const [initial] = useState<LayoutState>(loadLayoutState);
  const [sidebarWidth, setSidebarWidth] = useState(initial.sidebarWidth);
  const [sidebarOpen, setSidebarOpen] = useState(initial.sidebarOpen);
  const [terminalHeight, setTerminalHeight] = useState(initial.terminalHeight);
  const [terminalOpen, setTerminalOpen] = useState(initial.terminalOpen);
  const [fontSize, setFontSize] = useState(initial.fontSize);
  const [draggingAxis, setDraggingAxis] = useState<ResizeAxis | null>(null);

  const workspaceRef = useRef<HTMLDivElement>(null);
  const mainColumnRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    axis: ResizeAxis;
    pointerId: number;
    startPos: number;
    startSize: number;
  } | null>(null);

  useEffect(() => {
    return () => {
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

  const clampAxisSize = useCallback((axis: ResizeAxis, size: number) => {
    if (axis === "sidebar") {
      const workspaceWidth = workspaceRef.current?.getBoundingClientRect().width;
      const maxWidth = workspaceWidth
        ? Math.max(
            MIN_SIDEBAR_WIDTH,
            Math.min(MAX_SIDEBAR_WIDTH, workspaceWidth - MIN_MAIN_WIDTH),
          )
        : MAX_SIDEBAR_WIDTH;
      return Math.round(clamp(size, MIN_SIDEBAR_WIDTH, maxWidth));
    }
    const mainHeight = mainColumnRef.current?.getBoundingClientRect().height;
    const maxHeight = mainHeight
      ? Math.max(MIN_TERMINAL_HEIGHT, mainHeight - MIN_EDITOR_HEIGHT)
      : size;
    return Math.round(clamp(size, MIN_TERMINAL_HEIGHT, maxHeight));
  }, []);

  const endResizeDrag = useCallback(() => {
    dragRef.current = null;
    setDraggingAxis(null);
    document.body.classList.remove("is-resizing-col", "is-resizing-row");
  }, []);

  const startResize = useCallback(
    (axis: ResizeAxis, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) {
        return;
      }
      event.preventDefault();
      const renderedSize =
        axis === "sidebar"
          ? (workspaceRef.current?.firstElementChild?.getBoundingClientRect().width ??
              sidebarWidth)
          : (mainColumnRef.current?.lastElementChild?.getBoundingClientRect().height ??
              terminalHeight);
      dragRef.current = {
        axis,
        pointerId: event.pointerId,
        startPos: axis === "sidebar" ? event.clientX : event.clientY,
        startSize: renderedSize,
      };
      setDraggingAxis(axis);
      document.body.classList.add(
        axis === "sidebar" ? "is-resizing-col" : "is-resizing-row",
      );
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [sidebarWidth, terminalHeight],
  );

  const moveResize = useCallback(
    (axis: ResizeAxis, event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.axis !== axis || drag.pointerId !== event.pointerId) {
        return;
      }
      const delta =
        axis === "sidebar"
          ? event.clientX - drag.startPos
          : drag.startPos - event.clientY;
      const next = clampAxisSize(axis, drag.startSize + delta);
      if (axis === "sidebar") {
        setSidebarWidth(next);
      } else {
        setTerminalHeight(next);
      }
    },
    [clampAxisSize],
  );

  const keyResize = useCallback(
    (axis: ResizeAxis, event: ReactKeyboardEvent<HTMLDivElement>) => {
      const step =
        axis === "sidebar"
          ? event.key === "ArrowLeft"
            ? -KEYBOARD_RESIZE_STEP
            : event.key === "ArrowRight"
              ? KEYBOARD_RESIZE_STEP
              : 0
          : event.key === "ArrowUp"
            ? KEYBOARD_RESIZE_STEP
            : event.key === "ArrowDown"
              ? -KEYBOARD_RESIZE_STEP
              : 0;
      if (step === 0) {
        return;
      }
      event.preventDefault();
      if (axis === "sidebar") {
        setSidebarWidth((prev) => clampAxisSize("sidebar", prev + step));
      } else {
        setTerminalHeight((prev) => clampAxisSize("terminal", prev + step));
      }
    },
    [clampAxisSize],
  );

  return {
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
  };
}
