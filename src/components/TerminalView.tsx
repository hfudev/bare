import {
  type ClipboardEvent,
  type CSSProperties,
  type FocusEvent,
  type FormEvent,
  type KeyboardEvent,
  memo,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type WheelEvent,
} from "react";

import {
  isMacPlatform,
  openExternalUrl,
  type TerminalColor,
  type TerminalLine,
  type TerminalSnapshot,
  type TerminalSpan,
} from "../lib/bareApi";
import { COMMAND_EVENT, type PaneCommand } from "../lib/keymaps";
import {
  encodeTerminalKeyEvent,
  formatPastePayload,
  resolveTerminalAction,
} from "../lib/terminalLogic";

interface TerminalViewProps {
  terminalId: string | null;
  snapshot: TerminalSnapshot | null;
  scrollOffset: number;
  fontSize?: number;
  disabled?: boolean;
  onInput: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  onScrollChange: (offset: number) => void;
  onClear?: () => void;
  onOpenFileLink?: (
    rawPath: string,
    line: number | null,
    col: number | null,
    cwd: string,
  ) => void;
}

const DEFAULT_FONT_SIZE = 13;
const LINE_HEIGHT_RATIO = 1.45;
const PADDING_X = 10;
const PADDING_Y = 8;
const MIN_COLS = 10;
const MIN_ROWS = 4;

interface Palette {
  bg: string;
  fg: string;
  ansi: string[];
}

const DARK_PALETTE: Palette = {
  bg: "#161619",
  fg: "#e8e8ec",
  ansi: [
    "#1d1f21",
    "#f07178",
    "#98c379",
    "#e5c07b",
    "#61afef",
    "#c678dd",
    "#56b6c2",
    "#d0d0d5",
    "#666a73",
    "#ff8b92",
    "#b5e890",
    "#ffd98e",
    "#7ec8ff",
    "#dda0f0",
    "#76d4e0",
    "#ffffff",
  ],
};

const LIGHT_PALETTE: Palette = {
  bg: "#fbfbfc",
  fg: "#1d1d22",
  ansi: [
    "#18181b",
    "#b91c1c",
    "#15803d",
    "#a16207",
    "#1d4ed8",
    "#7e22ce",
    "#0e7490",
    "#52525b",
    "#71717a",
    "#dc2626",
    "#16a34a",
    "#ca8a04",
    "#2563eb",
    "#9333ea",
    "#0891b2",
    "#09090b",
  ],
};

function resolveColor(
  color: TerminalColor,
  palette: Palette,
  fallback: string,
): string {
  switch (color.kind) {
    case "default":
      return fallback;
    case "rgb":
      return `rgb(${color.r}, ${color.g}, ${color.b})`;
    case "indexed": {
      const idx = color.index;
      if (idx < 16) {
        return palette.ansi[idx];
      }
      if (idx < 232) {
        const n = idx - 16;
        const r = Math.floor(n / 36);
        const g = Math.floor((n % 36) / 6);
        const b = n % 6;
        const level = (v: number) => (v === 0 ? 0 : 55 + v * 40);
        return `rgb(${level(r)}, ${level(g)}, ${level(b)})`;
      }
      const shade = 8 + (idx - 232) * 10;
      return `rgb(${shade}, ${shade}, ${shade})`;
    }
  }
}

function colorsEqual(a: TerminalColor, b: TerminalColor): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "indexed" && b.kind === "indexed") {
    return a.index === b.index;
  }
  if (a.kind === "rgb" && b.kind === "rgb") {
    return a.r === b.r && a.g === b.g && a.b === b.b;
  }
  return true;
}

function spansEqual(a: TerminalSpan, b: TerminalSpan): boolean {
  return (
    a.start_col === b.start_col &&
    a.col_width === b.col_width &&
    a.text === b.text &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.inverse === b.inverse &&
    colorsEqual(a.fg, b.fg) &&
    colorsEqual(a.bg, b.bg)
  );
}

function linesEqual(a: TerminalLine, b: TerminalLine): boolean {
  if (Boolean(a.wrapped) !== Boolean(b.wrapped)) {
    return false;
  }
  if (a.spans.length !== b.spans.length) {
    return false;
  }
  for (let i = 0; i < a.spans.length; i += 1) {
    if (!spansEqual(a.spans[i], b.spans[i])) {
      return false;
    }
  }
  return true;
}

interface TerminalRowProps {
  line: TerminalLine;
  cellHeight: number;
  palette: Palette;
}

const TerminalRow = memo(
  function TerminalRow({ line, cellHeight, palette }: TerminalRowProps) {
    const rowStyle: CSSProperties = {
      height: `${cellHeight}px`,
      lineHeight: `${cellHeight}px`,
    };

    if (line.spans.length === 0) {
      return (
        <div className="terminal-line" style={rowStyle}>
          <br />
        </div>
      );
    }

    const nodes: ReactNode[] = [];
    let col = 0;

    for (let i = 0; i < line.spans.length; i += 1) {
      const span = line.spans[i];
      if (span.start_col > col) {
        nodes.push(" ".repeat(span.start_col - col));
      }

      const rawFg = resolveColor(span.fg, palette, palette.fg);
      const rawBg = resolveColor(span.bg, palette, palette.bg);
      const fg = span.inverse ? rawBg : rawFg;
      const bg = span.inverse ? rawFg : rawBg;

      const style: CSSProperties = {};
      if (fg !== palette.fg) {
        style.color = fg;
      }
      if (bg !== palette.bg) {
        style.backgroundColor = bg;
      }
      if (span.bold) {
        style.fontWeight = 600;
      }
      if (span.italic) {
        style.fontStyle = "italic";
      }
      if (span.underline) {
        style.textDecoration = "underline";
      }

      if (Object.keys(style).length === 0) {
        nodes.push(span.text);
      } else {
        nodes.push(
          <span key={i} style={style}>
            {span.text}
          </span>,
        );
      }

      col = span.start_col + span.col_width;
    }

    return (
      <div className="terminal-line" style={rowStyle}>
        {nodes}
      </div>
    );
  },
  (prev, next) =>
    prev.cellHeight === next.cellHeight &&
    prev.palette === next.palette &&
    linesEqual(prev.line, next.line),
);

function hasActiveSelectionWithin(root: HTMLElement | null): boolean {
  if (!root) {
    return false;
  }
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) {
    return false;
  }
  const anchorInside = sel.anchorNode ? root.contains(sel.anchorNode) : false;
  const focusInside = sel.focusNode ? root.contains(sel.focusNode) : false;
  return anchorInside || focusInside;
}

function clearSelectionWithin(root: HTMLElement | null): void {
  if (hasActiveSelectionWithin(root)) {
    window.getSelection()?.removeAllRanges();
  }
}

function reconstructLineText(line: TerminalLine): string {
  let text = "";
  let col = 0;
  for (const span of line.spans) {
    if (span.start_col > col) {
      text += " ".repeat(span.start_col - col);
    }
    text += span.text;
    col = span.start_col + span.col_width;
  }
  return text;
}

function extractTokenAtCol(text: string, col: number): string | null {
  if (!text || col < 0 || col >= text.length || /\s/.test(text[col])) {
    return null;
  }
  let start = col;
  while (start > 0 && !/\s/.test(text[start - 1])) {
    start -= 1;
  }
  let end = col + 1;
  while (end < text.length && !/\s/.test(text[end])) {
    end += 1;
  }
  const cleaned = text
    .slice(start, end)
    .replace(/^['"`(\[<]+/, "")
    .replace(/['"`)\]>.,;:]+$/, "");
  return cleaned || null;
}

function parseFileLinkToken(token: string): {
  rawPath: string;
  line: number | null;
  col: number | null;
} | null {
  const match = /^(.+?)(?::(\d+)(?::(\d+))?)?$/.exec(token);
  if (!match || !match[1]) {
    return null;
  }
  return {
    rawPath: match[1],
    line: match[2] ? Math.max(1, Number(match[2])) : null,
    col: match[3] ? Math.max(1, Number(match[3])) : null,
  };
}

/**
 * Lightweight DOM terminal viewport consuming run-length-encoded `TerminalSnapshot` frames.
 *
 * Text selection, word/line selection, and `Cmd+C` copy are handled natively by WebKit on the
 * rendered rows. A tiny hidden `<textarea>` collects keyboard input, paste events, and CJK IME
 * composition without ever mirroring selection text.
 */
export function TerminalView({
  terminalId,
  snapshot,
  scrollOffset,
  fontSize = DEFAULT_FONT_SIZE,
  disabled = false,
  onInput,
  onResize,
  onScrollChange,
  onClear,
  onOpenFileLink,
}: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const wheelRemainderRef = useRef(0);
  const lastReportedSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const resizeTimerRef = useRef<number | null>(null);

  const [focused, setFocused] = useState(false);
  const [fontRevision, setFontRevision] = useState(0);
  const [metrics, setMetrics] = useState(() => ({
    cellWidth: 7.8,
    cellHeight: Math.ceil(fontSize * LINE_HEIGHT_RATIO),
  }));
  const [isDark, setIsDark] = useState(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches,
  );

  const isMac = isMacPlatform();
  const palette = isDark ? DARK_PALETTE : LIGHT_PALETTE;
  const activeSnapshot =
    snapshot && terminalId && snapshot.terminal_id === terminalId
      ? snapshot
      : null;
  const lines = activeSnapshot?.lines ?? [];

  const focusInput = useCallback(() => {
    if (!disabled) {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [disabled]);

  const selectAllScreen = useCallback(() => {
    const screen = screenRef.current;
    if (!screen) {
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(screen);
    const sel = window.getSelection();
    if (sel) {
      sel.removeAllRanges();
      sel.addRange(range);
    }
    containerRef.current?.focus({ preventScroll: true });
  }, []);

  // Auto-focus when switching terminals without stealing focus from explicit text inputs.
  useEffect(() => {
    if (disabled || !terminalId) {
      return;
    }
    clearSelectionWithin(screenRef.current);
    const active = document.activeElement;
    if (
      active instanceof HTMLInputElement ||
      (active instanceof HTMLTextAreaElement && active !== inputRef.current)
    ) {
      return;
    }
    inputRef.current?.focus({ preventScroll: true });
  }, [disabled, terminalId]);

  // Listen for declarative pane commands from `App.tsx` / `TerminalPanel.tsx`.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const onLocalCommand = (event: Event) => {
      const command = (event as CustomEvent<PaneCommand>).detail;
      if (command === "select-all" && !disabled) {
        event.preventDefault();
        selectAllScreen();
      }
    };

    const onWindowCommand = (event: Event) => {
      const command = (event as CustomEvent<PaneCommand>).detail;
      if (command === "focus-terminal" && !disabled && terminalId) {
        clearSelectionWithin(screenRef.current);
        inputRef.current?.focus({ preventScroll: true });
      }
    };

    container.addEventListener(COMMAND_EVENT, onLocalCommand);
    window.addEventListener(COMMAND_EVENT, onWindowCommand);
    return () => {
      container.removeEventListener(COMMAND_EVENT, onLocalCommand);
      window.removeEventListener(COMMAND_EVENT, onWindowCommand);
    };
  }, [disabled, selectAllScreen, terminalId]);

  // Keep palette synchronized with OS light/dark appearance.
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = (event: MediaQueryListEvent) => setIsDark(event.matches);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, []);

  // Re-measure monospace cell metrics once custom fonts finish loading.
  useEffect(() => {
    let active = true;
    document.fonts?.ready.then(() => {
      if (active) {
        setFontRevision((rev) => rev + 1);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  // Reset the resize dedupe cache and wheel accumulator when switching terminals.
  useEffect(() => {
    lastReportedSizeRef.current = null;
    wheelRemainderRef.current = 0;
  }, [terminalId]);

  // Observe container size and measure cell width/height from the DOM probe.
  useEffect(() => {
    const container = containerRef.current;
    const probe = measureRef.current;
    if (!container || !probe) {
      return;
    }

    const measureAndReport = () => {
      const sampleWidth = probe.getBoundingClientRect().width;
      const cellWidth = sampleWidth > 0 ? sampleWidth / 10 : 7.8;
      const cellHeight = Math.ceil(fontSize * LINE_HEIGHT_RATIO);
      setMetrics((prev) =>
        Math.abs(prev.cellWidth - cellWidth) < 0.01 &&
        prev.cellHeight === cellHeight
          ? prev
          : { cellWidth, cellHeight },
      );

      if (disabled || !terminalId) {
        return;
      }
      const rect = container.getBoundingClientRect();
      const usableWidth = Math.max(0, rect.width - PADDING_X * 2);
      const usableHeight = Math.max(0, rect.height - PADDING_Y * 2);
      const cols = Math.max(MIN_COLS, Math.floor(usableWidth / cellWidth));
      const rows = Math.max(MIN_ROWS, Math.floor(usableHeight / cellHeight));

      const prev = lastReportedSizeRef.current;
      if (prev && prev.cols === cols && prev.rows === rows) {
        return;
      }
      lastReportedSizeRef.current = { cols, rows };
      onResize(cols, rows);
    };

    const scheduleMeasure = () => {
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
      }
      resizeTimerRef.current = window.setTimeout(measureAndReport, 80);
    };

    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(container);
    scheduleMeasure();

    return () => {
      observer.disconnect();
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
      }
    };
  }, [disabled, fontRevision, fontSize, onResize, terminalId]);

  const sendAndSnapToBottom = useCallback(
    (data: string) => {
      if (disabled || !data) {
        return;
      }
      if (scrollOffset > 0) {
        onScrollChange(0);
      }
      onInput(data);
    },
    [disabled, onInput, onScrollChange, scrollOffset],
  );

  const scrollBy = useCallback(
    (delta: number) => {
      if (!activeSnapshot || activeSnapshot.scrollback_len === 0) {
        return;
      }
      const next = Math.max(
        0,
        Math.min(activeSnapshot.scrollback_len, scrollOffset + delta),
      );
      if (next !== scrollOffset) {
        onScrollChange(next);
      }
    },
    [activeSnapshot, onScrollChange, scrollOffset],
  );

  const handleMouseUp = (event: MouseEvent<HTMLDivElement>) => {
    if (disabled) {
      return;
    }
    const modHeld = isMac ? event.metaKey : event.ctrlKey;
    if (
      modHeld &&
      !event.altKey &&
      !event.shiftKey &&
      event.button === 0 &&
      !hasActiveSelectionWithin(screenRef.current) &&
      activeSnapshot &&
      screenRef.current
    ) {
      const rect = screenRef.current.getBoundingClientRect();
      const row = Math.floor((event.clientY - rect.top - PADDING_Y) / metrics.cellHeight);
      const col = Math.floor((event.clientX - rect.left - PADDING_X) / metrics.cellWidth);
      const line = activeSnapshot.lines[row];
      if (line) {
        const token = extractTokenAtCol(reconstructLineText(line), col);
        if (token) {
          if (/^https?:\/\/\S+$/i.test(token)) {
            event.preventDefault();
            void openExternalUrl(token).catch(() => {});
            return;
          }
          const parsed = parseFileLinkToken(token);
          if (parsed && onOpenFileLink) {
            event.preventDefault();
            onOpenFileLink(
              parsed.rawPath,
              parsed.line,
              parsed.col,
              activeSnapshot.cwd || "",
            );
            return;
          }
        }
      }
    }
    if (!hasActiveSelectionWithin(screenRef.current)) {
      focusInput();
    }
  };

  const handleCopy = () => {
    // Do not preventDefault: let WebKit copy the native DOM selection directly, then return focus
    // to the input sink on the next frame so an immediate Cmd+V pastes cleanly into the terminal.
    window.requestAnimationFrame(() => {
      clearSelectionWithin(screenRef.current);
      focusInput();
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      disabled ||
      event.defaultPrevented ||
      composingRef.current ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    ) {
      return;
    }

    const action = resolveTerminalAction(event, isMac);
    if (action) {
      switch (action.type) {
        case "clear":
          event.preventDefault();
          clearSelectionWithin(screenRef.current);
          onClear?.();
          return;
        case "select-all":
          event.preventDefault();
          selectAllScreen();
          return;
        case "copy":
          if (hasActiveSelectionWithin(screenRef.current)) {
            event.preventDefault();
            document.execCommand("copy");
            window.requestAnimationFrame(() => {
              clearSelectionWithin(screenRef.current);
              focusInput();
            });
          }
          return;
        case "paste":
          event.preventDefault();
          if (navigator.clipboard?.readText) {
            void navigator.clipboard
              .readText()
              .then((text) => {
                if (!text) {
                  return;
                }
                clearSelectionWithin(screenRef.current);
                focusInput();
                sendAndSnapToBottom(
                  formatPastePayload(
                    text,
                    Boolean(activeSnapshot?.bracketed_paste),
                  ),
                );
              })
              .catch(() => {});
          }
          return;
        case "scroll": {
          if (!activeSnapshot || activeSnapshot.scrollback_len === 0) {
            return;
          }
          event.preventDefault();
          const page = Math.max(1, activeSnapshot.rows - 1);
          switch (action.direction) {
            case "top":
              onScrollChange(activeSnapshot.scrollback_len);
              break;
            case "bottom":
              onScrollChange(0);
              break;
            case "page-up":
              scrollBy(page);
              break;
            case "page-down":
              scrollBy(-page);
              break;
            case "line-up":
              scrollBy(1);
              break;
            case "line-down":
              scrollBy(-1);
              break;
          }
          return;
        }
      }
    }

    const encoded = encodeTerminalKeyEvent(event, {
      isMac,
      applicationCursor: Boolean(activeSnapshot?.application_cursor),
    });
    if (encoded === null) {
      return;
    }

    event.preventDefault();
    clearSelectionWithin(screenRef.current);
    focusInput();
    sendAndSnapToBottom(encoded);
  };

  const handleInput = (event: FormEvent<HTMLTextAreaElement>) => {
    if (disabled || composingRef.current) {
      return;
    }
    const native = event.nativeEvent as InputEvent;
    if (
      native.isComposing ||
      native.inputType === "insertCompositionText" ||
      native.inputType === "insertFromComposition"
    ) {
      return;
    }
    const value = event.currentTarget.value;
    if (value) {
      event.currentTarget.value = "";
      clearSelectionWithin(screenRef.current);
      sendAndSnapToBottom(value);
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (disabled) {
      return;
    }
    const text =
      event.clipboardData.getData("text/plain") ||
      event.clipboardData.getData("text");
    if (text) {
      event.preventDefault();
      clearSelectionWithin(screenRef.current);
      sendAndSnapToBottom(
        formatPastePayload(text, Boolean(activeSnapshot?.bracketed_paste)),
      );
    }
  };

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (!activeSnapshot || activeSnapshot.scrollback_len === 0) {
      return;
    }
    event.preventDefault();
    const deltaLines =
      event.deltaMode === 1
        ? event.deltaY * 3
        : (event.deltaY + wheelRemainderRef.current) / metrics.cellHeight;
    const wholeLines = Math.trunc(deltaLines);
    wheelRemainderRef.current =
      event.deltaMode === 1 ? 0 : (deltaLines - wholeLines) * metrics.cellHeight;

    if (wholeLines === 0) {
      return;
    }
    scrollBy(-wholeLines);
  };

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!containerRef.current?.contains(event.relatedTarget as Node | null)) {
      setFocused(false);
    }
  };

  const cursorStyle = useMemo<CSSProperties | null>(() => {
    if (
      !activeSnapshot ||
      !activeSnapshot.cursor_visible ||
      scrollOffset !== 0 ||
      !activeSnapshot.alive
    ) {
      return null;
    }
    return {
      transform: `translate(${PADDING_X + activeSnapshot.cursor_col * metrics.cellWidth}px, ${PADDING_Y + activeSnapshot.cursor_row * metrics.cellHeight + 1}px)`,
      width: `${Math.ceil(metrics.cellWidth)}px`,
      height: `${Math.max(1, metrics.cellHeight - 2)}px`,
    };
  }, [activeSnapshot, metrics.cellHeight, metrics.cellWidth, scrollOffset]);

  const inputSinkStyle = useMemo<CSSProperties>(
    () => ({
      transform: `translate(${Math.round(PADDING_X + (activeSnapshot?.cursor_col ?? 0) * metrics.cellWidth)}px, ${Math.round(PADDING_Y + (activeSnapshot?.cursor_row ?? 0) * metrics.cellHeight)}px)`,
    }),
    [
      activeSnapshot?.cursor_col,
      activeSnapshot?.cursor_row,
      metrics.cellHeight,
      metrics.cellWidth,
    ],
  );

  return (
    <div
      ref={containerRef}
      className="terminal-viewport"
      style={{ fontSize: `${fontSize}px` }}
      tabIndex={disabled ? -1 : 0}
      onFocus={() => setFocused(true)}
      onBlur={handleBlur}
      onMouseUp={handleMouseUp}
      onCopy={handleCopy}
      onKeyDown={handleKeyDown}
      onWheel={handleWheel}
    >
      <span
        ref={measureRef}
        className="terminal-measure"
        style={{ fontSize: `${fontSize}px` }}
        aria-hidden="true"
      >
        MMMMMMMMMM
      </span>
      <div ref={screenRef} className="terminal-screen">
        {lines.map((line, index) => (
          <TerminalRow
            key={index}
            line={line}
            cellHeight={metrics.cellHeight}
            palette={palette}
          />
        ))}
      </div>
      {cursorStyle ? (
        <div
          className={
            focused
              ? "terminal-cursor terminal-cursor--focused"
              : "terminal-cursor"
          }
          style={cursorStyle}
          aria-hidden="true"
        />
      ) : null}
      <textarea
        ref={inputRef}
        className="terminal-input-sink"
        style={inputSinkStyle}
        aria-label="Terminal input"
        tabIndex={-1}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        onInput={handleInput}
        onPaste={handlePaste}
        onCompositionStart={() => {
          composingRef.current = true;
          clearSelectionWithin(screenRef.current);
        }}
        onCompositionEnd={(event) => {
          composingRef.current = false;
          const committed = event.data || "";
          if (inputRef.current) {
            inputRef.current.value = "";
          }
          sendAndSnapToBottom(committed);
        }}
      />
    </div>
  );
}
