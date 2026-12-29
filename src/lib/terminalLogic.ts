export interface KeyEncodeOptions {
  isMac: boolean;
  applicationCursor: boolean;
}

export interface KeyLikeEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export type ScrollDirection =
  | "top"
  | "bottom"
  | "page-up"
  | "page-down"
  | "line-up"
  | "line-down";

export type TerminalAction =
  | { type: "clear" }
  | { type: "select-all" }
  | { type: "copy" }
  | { type: "paste" }
  | { type: "scroll"; direction: ScrollDirection };

const MAC_CMD_PTY_SEQUENCES: Readonly<Record<string, string>> = {
  ArrowLeft: "\x01", // Ctrl+A (beginning of line)
  ArrowRight: "\x05", // Ctrl+E (end of line)
  Backspace: "\x15", // Ctrl+U (kill to start of line)
  Delete: "\x0b", // Ctrl+K (kill to end of line)
};

const ALT_WORD_SEQUENCES: Readonly<Record<string, string>> = {
  ArrowLeft: "\x1bb",
  ArrowRight: "\x1bf",
  Backspace: "\x1b\x7f",
  Delete: "\x1bd",
};

const MODIFIED_CURSOR_FINAL: Readonly<Record<string, string>> = {
  ArrowUp: "A",
  ArrowDown: "B",
  ArrowRight: "C",
  ArrowLeft: "D",
  Home: "H",
  End: "F",
};

const MODIFIED_TILDE_CODE: Readonly<Record<string, number>> = {
  Delete: 3,
  PageUp: 5,
  PageDown: 6,
};

const CTRL_PUNCT_SEQUENCES: Readonly<Record<string, string>> = {
  "[": "\x1b",
  "\\": "\x1c",
  "]": "\x1d",
  "^": "\x1e",
  "6": "\x1e",
  _: "\x1f",
  "-": "\x1f",
  " ": "\x00",
  "@": "\x00",
};

const MAC_CMD_SCROLL: Readonly<Record<string, ScrollDirection>> = {
  Home: "top",
  End: "bottom",
  PageUp: "page-up",
  PageDown: "page-down",
  ArrowUp: "line-up",
  ArrowDown: "line-down",
};

const SHIFT_SCROLL: Readonly<Record<string, ScrollDirection>> = {
  PageUp: "page-up",
  PageDown: "page-down",
};

/**
 * Normalizes pasted newlines to CR and wraps payloads in bracketed paste markers when active.
 */
export function formatPastePayload(
  text: string,
  bracketedPaste: boolean,
): string {
  const normalized = text.replace(/\r\n|\n/g, "\r");
  if (!bracketedPaste) {
    return normalized;
  }
  const sanitized = normalized
    .replaceAll("\x1b[200~", "")
    .replaceAll("\x1b[201~", "");
  return `\x1b[200~${sanitized}\x1b[201~`;
}

/**
 * Resolves declarative terminal-local actions (clear, select-all, scrollback, non-macOS copy/paste).
 */
export function resolveTerminalAction(
  event: KeyLikeEvent,
  isMac: boolean,
): TerminalAction | null {
  const lower = event.key.toLowerCase();

  if (
    isMac &&
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey
  ) {
    if (lower === "k") {
      return { type: "clear" };
    }
    if (lower === "a") {
      return { type: "select-all" };
    }
    const direction = MAC_CMD_SCROLL[event.key];
    if (direction) {
      return { type: "scroll", direction };
    }
    return null;
  }

  if (
    !isMac &&
    event.ctrlKey &&
    event.shiftKey &&
    !event.metaKey &&
    !event.altKey
  ) {
    if (lower === "c") {
      return { type: "copy" };
    }
    if (lower === "v") {
      return { type: "paste" };
    }
  }

  if (event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
    const direction = SHIFT_SCROLL[event.key];
    if (direction) {
      return { type: "scroll", direction };
    }
  }

  return null;
}

function xtermModifierParam(event: KeyLikeEvent): number {
  return (
    1 +
    (event.shiftKey ? 1 : 0) +
    (event.altKey ? 2 : 0) +
    (event.ctrlKey ? 4 : 0)
  );
}

/**
 * Encodes a keyboard event into terminal PTY bytes using positive, declarative maps only.
 *
 * Global shortcuts are intercepted earlier in the window capture phase, so this encoder never
 * maintains a negative shortcut blacklist.
 */
export function encodeTerminalKeyEvent(
  event: KeyLikeEvent,
  options: KeyEncodeOptions,
): string | null {
  const { isMac, applicationCursor } = options;

  // On macOS, Meta/Cmd never enters the PTY except for explicit line-editing chords.
  if (event.metaKey) {
    if (isMac && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      return MAC_CMD_PTY_SEQUENCES[event.key] ?? null;
    }
    return null;
  }

  // Option/Alt word navigation and deletion (matching Terminal.app / iTerm2 / Ghostty defaults).
  if (event.altKey && !event.ctrlKey && !event.shiftKey) {
    const altSeq = ALT_WORD_SEQUENCES[event.key];
    if (altSeq) {
      return altSeq;
    }
  }

  // Modified cursor/navigation keys emit standard xterm CSI modifier parameters.
  if (event.ctrlKey || event.shiftKey || event.altKey) {
    const mod = xtermModifierParam(event);
    const cursorFinal = MODIFIED_CURSOR_FINAL[event.key];
    if (cursorFinal) {
      return `\x1b[1;${mod}${cursorFinal}`;
    }
    const tildeCode = MODIFIED_TILDE_CODE[event.key];
    if (tildeCode !== undefined) {
      return `\x1b[${tildeCode};${mod}~`;
    }
  }

  // Classic Ctrl+A..Z and C0 punctuation sequences.
  if (event.ctrlKey) {
    if (event.key.length === 1) {
      const upper = event.key.toUpperCase();
      const code = upper.charCodeAt(0);
      const c0 =
        code >= 65 && code <= 90
          ? String.fromCharCode(code - 64)
          : (CTRL_PUNCT_SEQUENCES[upper] ?? null);
      if (c0 !== null) {
        return event.altKey ? `\x1b${c0}` : c0;
      }
    }
    return null;
  }

  const cursorPrefix = applicationCursor ? "\x1bO" : "\x1b[";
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
      seq = `${cursorPrefix}A`;
      break;
    case "ArrowDown":
      seq = `${cursorPrefix}B`;
      break;
    case "ArrowRight":
      seq = `${cursorPrefix}C`;
      break;
    case "ArrowLeft":
      seq = `${cursorPrefix}D`;
      break;
    case "Home":
      seq = `${cursorPrefix}H`;
      break;
    case "End":
      seq = `${cursorPrefix}F`;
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
