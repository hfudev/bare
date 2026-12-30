export const COMMAND_EVENT = "bare:command";

export type PaneCommand =
  | "select-all"
  | "focus-terminal"
  | "focus-editor"
  | "new-terminal"
  | "close-terminal"
  | "prev-tab"
  | "next-tab";

export type AppAction =
  | "settings"
  | "open-folder"
  | "quick-open"
  | "save"
  | "close-tab"
  | "reopen-tab"
  | "prev-tab"
  | "next-tab"
  | "select-all"
  | "search-project"
  | "toggle-terminal"
  | "new-terminal"
  | "prev-project"
  | "next-project"
  | "navigate-back"
  | "navigate-forward"
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset"
  | { type: "select-project"; index: number }
  | { type: "select-terminal"; index: number };

export interface ShortcutKeyEvent {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

interface ShortcutBinding {
  key: string;
  shift?: boolean;
  action: Exclude<AppAction, { type: "select-project" } | { type: "select-terminal" }>;
}

/**
 * Minimal declarative table of global `Mod` shortcuts handled in the capture phase so child panes
 * (such as the terminal) never need negative shortcut blacklists.
 */
export const APP_SHORTCUTS: readonly ShortcutBinding[] = [
  { key: ",", action: "settings" },
  { key: "p", action: "quick-open" },
  { key: "s", action: "save" },
  { key: "w", action: "close-tab" },
  { key: "t", action: "new-terminal" },
  { key: "t", shift: true, action: "reopen-tab" },
  { key: "arrowup", action: "prev-project" },
  { key: "arrowdown", action: "next-project" },
  { key: "[", action: "navigate-back" },
  { key: "]", action: "navigate-forward" },
  { key: "f", shift: true, action: "search-project" },
];

const DIGIT_CODE_RE = /^Digit([1-9])$/;

/**
 * Matches a global `Mod` shortcut (`Cmd` on macOS, `Ctrl` elsewhere) against `APP_SHORTCUTS`,
 * cross-platform `Ctrl+Shift+~` terminal toggling, and `Mod+[Shift+]1..9` project/terminal switching.
 */
export function matchAppShortcut(
  event: ShortcutKeyEvent,
  isMac: boolean,
): AppAction | null {
  if (
    event.ctrlKey &&
    event.shiftKey &&
    !event.metaKey &&
    !event.altKey &&
    (event.code === "Backquote" || event.key === "~" || event.key === "`")
  ) {
    return "toggle-terminal";
  }

  const modHeld = isMac ? event.metaKey : event.ctrlKey;
  const otherModHeld = isMac ? event.ctrlKey : event.metaKey;
  if (!modHeld || otherModHeld) {
    return null;
  }

  if (event.altKey && !event.shiftKey) {
    if (event.key === "ArrowLeft") {
      return "prev-tab";
    }
    if (event.key === "ArrowRight") {
      return "next-tab";
    }
    return null;
  }
  if (event.altKey) {
    return null;
  }

  if (
    event.key === "=" ||
    event.key === "+" ||
    event.code === "Equal"
  ) {
    return "zoom-in";
  }
  if (!event.shiftKey && (event.key === "-" || event.code === "Minus")) {
    return "zoom-out";
  }
  if (!event.shiftKey && (event.key === "0" || event.code === "Digit0")) {
    return "zoom-reset";
  }

  const codeMatch = event.code ? DIGIT_CODE_RE.exec(event.code) : null;
  const digit = codeMatch
    ? Number(codeMatch[1])
    : event.key >= "1" && event.key <= "9"
      ? Number(event.key)
      : null;

  if (digit !== null) {
    return {
      type: event.shiftKey ? "select-terminal" : "select-project",
      index: digit - 1,
    };
  }

  const lower = event.key.toLowerCase();
  const binding = APP_SHORTCUTS.find(
    (entry) => Boolean(entry.shift) === event.shiftKey && entry.key === lower,
  );
  return binding ? binding.action : null;
}

/**
 * Dispatches a cancelable, bubbling command event to the currently focused element so whichever
 * pane owns focus handles it without `App.tsx` inspecting child DOM classes.
 */
export function dispatchFocusedCommand(command: PaneCommand): boolean {
  const target = document.activeElement ?? window;
  const event = new CustomEvent<PaneCommand>(COMMAND_EVENT, {
    detail: command,
    bubbles: true,
    cancelable: true,
  });
  return !target.dispatchEvent(event);
}

/**
 * Broadcasts a focus command on `window`.
 */
export function dispatchGlobalCommand(
  command: "focus-terminal" | "focus-editor",
): void {
  window.dispatchEvent(
    new CustomEvent<PaneCommand>(COMMAND_EVENT, { detail: command }),
  );
}
