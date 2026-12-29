import {
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
  type WheelEvent,
} from "react";

import {
  isMacPlatform,
  type TerminalColor,
  type TerminalSnapshot,
} from "../lib/bareApi";

interface TerminalCanvasProps {
  terminalId: string | null;
  snapshot: TerminalSnapshot | null;
  scrollOffset: number;
  focusSeq?: number;
  disabled?: boolean;
  onInput: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  onScrollChange: (offset: number) => void;
}

const FONT_SIZE = 13;
const LINE_HEIGHT_RATIO = 1.45;
const FONT_STACK = '"Maple Mono NF", "SF Mono", Menlo, monospace';
const PADDING_X = 10;
const PADDING_Y = 8;
const MIN_COLS = 10;
const MIN_ROWS = 4;

interface Palette {
  bg: string;
  fg: string;
  cursor: string;
  ansi: string[];
}

const DARK_PALETTE: Palette = {
  bg: "#161619",
  fg: "#e8e8ec",
  cursor: "#e8e8ec",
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
  cursor: "#1d1d22",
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
        // Standard xterm 6x6x6 RGB color cube.
        const n = idx - 16;
        const r = Math.floor(n / 36);
        const g = Math.floor((n % 36) / 6);
        const b = n % 6;
        const level = (v: number) => (v === 0 ? 0 : 55 + v * 40);
        return `rgb(${level(r)}, ${level(g)}, ${level(b)})`;
      }
      // Standard xterm 24-step grayscale ramp (indices 232..255).
      const shade = 8 + (idx - 232) * 10;
      return `rgb(${shade}, ${shade}, ${shade})`;
    }
  }
}

function buildFont(bold: boolean, italic: boolean): string {
  const style = italic ? "italic " : "";
  const weight = bold ? "600 " : "400 ";
  return `${style}${weight}${FONT_SIZE}px ${FONT_STACK}`;
}

function encodeKeyEvent(
  event: KeyboardEvent<HTMLTextAreaElement>,
  isMac: boolean,
): string | null {
  const modHeld = isMac ? event.metaKey : event.ctrlKey;
  // Let global app shortcuts (project switcher, open dialog, quick open, save, focus, paste)
  // reach their handlers.
  if (modHeld) {
    const lower = event.key.toLowerCase();
    if (event.key >= "1" && event.key <= "9") {
      return null;
    }
    if (
      event.shiftKey &&
      (lower === "o" || lower === "f" || lower === "t" || event.key === "{" || event.key === "}" || event.key === "[" || event.key === "]")
    ) {
      return null;
    }
    if (
      lower === "p" ||
      lower === "s" ||
      lower === "w" ||
      lower === "e" ||
      event.key === "," ||
      event.key === "`"
    ) {
      return null;
    }
    if (isMac && lower === "v") {
      return null;
    }
    if (!isMac && event.shiftKey && lower === "v") {
      return null;
    }
  }

  // Handle Ctrl+A..Z and classic C0 control sequences.
  if (event.ctrlKey && !event.metaKey) {
    if (event.key.length === 1) {
      const upper = event.key.toUpperCase();
      const code = upper.charCodeAt(0);
      if (code >= 65 && code <= 90) {
        return String.fromCharCode(code - 64);
      }
      if (upper === "[") return "\x1b";
      if (upper === "\\") return "\x1c";
      if (upper === "]") return "\x1d";
      if (upper === "^" || upper === "6") return "\x1e";
      if (upper === "_" || upper === "-") return "\x1f";
      if (upper === " " || upper === "@") return "\x00";
    }
    return null;
  }

  // Skip bare Meta/Cmd chords on macOS so system shortcuts keep working.
  if (event.metaKey) {
    return null;
  }

  let seq: string | null = null;
  switch (event.key) {
    case "Enter":
      seq = "\r";
      break;
    case "Backspace":
      seq = "\x7f";
      break;
    case "Tab":
      seq = event.shiftKey ? "\x1b[Z" : "\t";
      break;
    case "Escape":
      seq = "\x1b";
      break;
    case "ArrowUp":
      seq = "\x1b[A";
      break;
    case "ArrowDown":
      seq = "\x1b[B";
      break;
    case "ArrowRight":
      seq = "\x1b[C";
      break;
    case "ArrowLeft":
      seq = "\x1b[D";
      break;
    case "Home":
      seq = "\x1b[H";
      break;
    case "End":
      seq = "\x1b[F";
      break;
    case "PageUp":
      seq = "\x1b[5~";
      break;
    case "PageDown":
      seq = "\x1b[6~";
      break;
    case "Delete":
      seq = "\x1b[3~";
      break;
    default:
      if (event.key.length === 1) {
        seq = event.key;
      }
      break;
  }

  if (seq === null) {
    return null;
  }
  return event.altKey ? `\x1b${seq}` : seq;
}

/**
 * Hand-rolled Canvas 2D terminal renderer consuming run-length-encoded `TerminalSnapshot` frames.
 *
 * A hidden `<textarea>` collects keyboard input, paste events, and CJK IME composition natively
 * while keeping all glyph painting on the Canvas for predictable HiDPI sharpness and speed.
 */
export function TerminalCanvas({
  terminalId,
  snapshot,
  scrollOffset,
  focusSeq = 0,
  disabled = false,
  onInput,
  onResize,
  onScrollChange,
}: TerminalCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const wheelRemainderRef = useRef(0);
  const lastReportedSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const resizeTimerRef = useRef<number | null>(null);
  const [focused, setFocused] = useState(false);
  const [fontRevision, setFontRevision] = useState(0);
  const [isDark, setIsDark] = useState(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  const isMac = isMacPlatform();

  const focusInput = useCallback(() => {
    if (!disabled) {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [disabled]);

  // Focus the terminal when switching tabs, creating a terminal, or opening a project, without
  // stealing focus from explicit text inputs (such as the sidebar Path form).
  useEffect(() => {
    if (disabled || !terminalId) {
      return;
    }
    const active = document.activeElement;
    if (
      active instanceof HTMLInputElement ||
      (active instanceof HTMLTextAreaElement && active !== inputRef.current)
    ) {
      return;
    }
    inputRef.current?.focus({ preventScroll: true });
  }, [disabled, terminalId, focusSeq]);

  // Keep Canvas colors synchronized with OS light/dark appearance.
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = (event: MediaQueryListEvent) => setIsDark(event.matches);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, []);

  // Re-measure and repaint once custom monospace fonts (e.g. Maple Mono NF) finish loading.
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

  const measureCell = (ctx: CanvasRenderingContext2D) => {
    ctx.font = buildFont(false, false);
    const cellWidth = Math.max(6, ctx.measureText("M").width);
    const cellHeight = Math.ceil(FONT_SIZE * LINE_HEIGHT_RATIO);
    return { cellWidth, cellHeight };
  };

  // Paint the current snapshot whenever data, theme, focus, scroll state, or fonts change.
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) {
      return;
    }

    const rect = container.getBoundingClientRect();
    const cssWidth = Math.max(1, Math.floor(rect.width));
    const cssHeight = Math.max(1, Math.floor(rect.height));
    const dpr = window.devicePixelRatio || 1;
    const targetWidth = Math.round(cssWidth * dpr);
    const targetHeight = Math.round(cssHeight * dpr);

    if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
      canvas.width = targetWidth;
      canvas.height = targetHeight;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return;
    }

    const palette = isDark ? DARK_PALETTE : LIGHT_PALETTE;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, cssWidth, cssHeight);

    if (!snapshot) {
      return;
    }

    const { cellWidth, cellHeight } = measureCell(ctx);
    ctx.textBaseline = "middle";

    // Keep the hidden IME textarea aligned with the active cursor so macOS candidate popups open
    // in place.
    if (inputRef.current) {
      const imeX = Math.max(
        0,
        Math.min(
          cssWidth - 1,
          Math.round(PADDING_X + snapshot.cursor_col * cellWidth),
        ),
      );
      const imeY = Math.max(
        0,
        Math.min(
          cssHeight - 1,
          Math.round(PADDING_Y + snapshot.cursor_row * cellHeight),
        ),
      );
      inputRef.current.style.transform = `translate(${imeX}px, ${imeY}px)`;
    }

    for (let row = 0; row < snapshot.lines.length; row += 1) {
      const y = PADDING_Y + row * cellHeight;
      const line = snapshot.lines[row];

      for (const span of line.spans) {
        const x = PADDING_X + span.start_col * cellWidth;
        const spanWidth = span.col_width * cellWidth;

        let fg = resolveColor(span.fg, palette, palette.fg);
        let bg = resolveColor(span.bg, palette, palette.bg);
        if (span.inverse) {
          const swapped = fg;
          fg = bg;
          bg = swapped;
        }

        if (bg !== palette.bg) {
          ctx.fillStyle = bg;
          ctx.fillRect(x, y, Math.ceil(spanWidth), cellHeight);
        }

        ctx.font = buildFont(span.bold, span.italic);
        ctx.fillStyle = fg;

        // Draw single-width runs directly and wide/grapheme spans anchored at their exact cell.
        ctx.fillText(span.text, x, y + cellHeight / 2);

        if (span.underline) {
          ctx.fillRect(x, y + cellHeight - 2, Math.ceil(spanWidth), 1);
        }
      }
    }

    // Draw the block cursor only when viewing the live bottom of an active shell.
    if (snapshot.cursor_visible && scrollOffset === 0 && snapshot.alive) {
      const cx = PADDING_X + snapshot.cursor_col * cellWidth;
      const cy = PADDING_Y + snapshot.cursor_row * cellHeight;
      if (focused) {
        ctx.fillStyle = palette.cursor;
        ctx.globalAlpha = 0.72;
        ctx.fillRect(cx, cy + 1, Math.ceil(cellWidth), cellHeight - 2);
        ctx.globalAlpha = 1;
      } else {
        ctx.strokeStyle = palette.cursor;
        ctx.lineWidth = 1;
        ctx.strokeRect(
          cx + 0.5,
          cy + 1.5,
          Math.max(1, Math.ceil(cellWidth) - 1),
          Math.max(1, cellHeight - 3),
        );
      }
    }
  }, [snapshot, isDark, focused, scrollOffset, fontRevision]);

  // Reset the dedupe cache when switching to a different terminal ID so resize syncs cleanly.
  useEffect(() => {
    lastReportedSizeRef.current = null;
  }, [snapshot?.terminal_id]);

  // Observe container size and emit debounced `(cols, rows)` resize requests.
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas || disabled) {
      return;
    }

    const reportSize = () => {
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        return;
      }
      const { cellWidth, cellHeight } = measureCell(ctx);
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

    const scheduleResize = () => {
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
      }
      resizeTimerRef.current = window.setTimeout(reportSize, 80);
    };

    const observer = new ResizeObserver(scheduleResize);
    observer.observe(container);
    scheduleResize();

    return () => {
      observer.disconnect();
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
      }
    };
  }, [disabled, fontRevision, onResize, snapshot?.terminal_id]);

  const sendAndSnapToBottom = (data: string) => {
    if (disabled || !data) {
      return;
    }
    if (scrollOffset > 0) {
      onScrollChange(0);
    }
    onInput(data);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (disabled) {
      return;
    }
    if (
      composingRef.current ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    ) {
      return;
    }

    const encoded = encodeKeyEvent(event, isMac);
    if (encoded === null) {
      return;
    }
    event.preventDefault();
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
      sendAndSnapToBottom(value);
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (disabled) {
      return;
    }
    const text = event.clipboardData.getData("text");
    if (text) {
      event.preventDefault();
      sendAndSnapToBottom(text);
    }
  };

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (!snapshot || snapshot.scrollback_len === 0) {
      return;
    }
    event.preventDefault();
    // Convert pixel deltas (typical trackpads) into whole terminal rows cleanly.
    const lineHeight = Math.ceil(FONT_SIZE * LINE_HEIGHT_RATIO);
    const deltaLines =
      event.deltaMode === 1
        ? event.deltaY * 3
        : (event.deltaY + wheelRemainderRef.current) / lineHeight;
    const wholeLines = Math.trunc(deltaLines);
    wheelRemainderRef.current =
      event.deltaMode === 1 ? 0 : (deltaLines - wholeLines) * lineHeight;

    if (wholeLines === 0) {
      return;
    }
    // Scrolling up (negative deltaY) increases `scroll_offset` away from the live bottom.
    const next = Math.max(
      0,
      Math.min(snapshot.scrollback_len, scrollOffset - wholeLines),
    );
    if (next !== scrollOffset) {
      onScrollChange(next);
    }
  };

  return (
    <div
      ref={containerRef}
      className="terminal-canvas-wrap"
      onMouseDown={(event) => {
        if (event.button !== 0) {
          return;
        }
        event.preventDefault();
        focusInput();
      }}
      onClick={focusInput}
      onWheel={handleWheel}
    >
      <canvas ref={canvasRef} className="terminal-canvas" />
      <textarea
        ref={inputRef}
        className="terminal-input-sink"
        aria-label="Terminal input"
        tabIndex={disabled ? -1 : 0}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={handleKeyDown}
        onInput={handleInput}
        onPaste={handlePaste}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(event) => {
          composingRef.current = false;
          const committed = event.data || inputRef.current?.value || "";
          if (inputRef.current) {
            inputRef.current.value = "";
          }
          sendAndSnapToBottom(committed);
        }}
      />
    </div>
  );
}
