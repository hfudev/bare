import {
  closeBrackets,
  closeBracketsKeymap,
} from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  selectAll,
} from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { openSearchPanel, searchKeymap } from "@codemirror/search";
import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  type Extension,
  StateEffect,
  StateField,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { type MutableRefObject, useEffect, useRef, useState } from "react";

import {
  errorMessage,
  isMacPlatform,
  lspCallHierarchy,
  type LspCallHierarchy,
  type LspDiagnostic,
  lspFindReferences,
  lspGotoDefinition,
  lspGotoImplementation,
  type LspLocation,
  type ThemePlugin,
} from "../lib/bareApi";
import { COMMAND_EVENT, type PaneCommand } from "../lib/keymaps";
import { languageExtensionFor } from "../lib/languages";
import { buildThemeHighlightStyle } from "../lib/themes";

export interface JumpTarget {
  line: number;
  col: number;
  nonce: number;
}

interface CodeMirrorEditorProps {
  tabId: string;
  openTabIds: string[];
  filePath: string;
  language: string;
  content: string;
  projectRoot: string | null;
  activeTheme: ThemePlugin | null;
  wordWrap?: boolean;
  diagnostics?: LspDiagnostic[];
  jumpTarget: JumpTarget | null;
  currentCursorRef?: MutableRefObject<LspLocation | null>;
  onCursorPosChange?: (pos: { line: number; col: number }) => void;
  onToggleWordWrap?: () => void;
  onChange: (tabId: string, nextContent: string) => void;
  onSave: (tabId: string) => void;
  onGotoLocation: (location: LspLocation) => void;
  onShowLocations: (
    title: string,
    symbol: string,
    locations: LspLocation[],
    emptyNotice: string,
  ) => void;
  onCallHierarchy: (result: LspCallHierarchy | null, notice?: string) => void;
}

const programmaticAnnotation = Annotation.define<boolean>();

const IDENT_CHAR_RE = /[\p{L}\p{N}_$]/u;
const setDefLinkEffect = StateEffect.define<{ from: number; to: number } | null>();
const defLinkMark = Decoration.mark({ class: "cm-def-link" });
const setDiagnosticsEffect = StateEffect.define<LspDiagnostic[]>();

const diagnosticsField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(value, tr) {
    let next = tr.docChanged ? Decoration.none : value;
    for (const effect of tr.effects) {
      if (effect.is(setDiagnosticsEffect)) {
        const doc = tr.state.doc;
        if (doc.length === 0 || effect.value.length === 0) {
          next = Decoration.none;
          continue;
        }
        const marks: Array<{ from: number; to: number; deco: Decoration }> = [];
        for (const diag of effect.value) {
          const startLineNum = Math.max(1, Math.min(diag.start_line, doc.lines));
          const endLineNum = Math.max(startLineNum, Math.min(diag.end_line, doc.lines));
          const startLine = doc.line(startLineNum);
          const endLine = doc.line(endLineNum);
          let from = startLine.from + Math.max(0, Math.min(diag.start_col - 1, startLine.length));
          let to = endLine.from + Math.max(0, Math.min(diag.end_col - 1, endLine.length));
          if (to <= from) {
            if (from < doc.length) {
              to = Math.min(doc.length, from + 1);
            } else if (from > 0) {
              from -= 1;
            } else {
              continue;
            }
          }
          const cls = diag.severity === 1 ? "cm-diag-error" : "cm-diag-warning";
          marks.push({
            from,
            to,
            deco: Decoration.mark({
              class: cls,
              attributes: { title: diag.message },
            }),
          });
        }
        marks.sort((a, b) => a.from - b.from || a.to - b.to);
        next = Decoration.set(marks.map((m) => m.deco.range(m.from, m.to)));
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const defLinkField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(value, tr) {
    let next = tr.docChanged ? Decoration.none : value;
    for (const effect of tr.effects) {
      if (effect.is(setDefLinkEffect)) {
        next = effect.value
          ? Decoration.set([defLinkMark.range(effect.value.from, effect.value.to)])
          : Decoration.none;
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

function wordRangeAt(
  doc: Text,
  pos: number,
): { from: number; to: number } | null {
  if (doc.length === 0) {
    return null;
  }
  const clamped = Math.max(0, Math.min(pos, doc.length));
  const line = doc.lineAt(clamped);
  const text = line.text;
  let offset = clamped - line.from;
  if (offset >= text.length || !IDENT_CHAR_RE.test(text[offset])) {
    if (offset > 0 && IDENT_CHAR_RE.test(text[offset - 1])) {
      offset -= 1;
    } else {
      return null;
    }
  }

  let start = offset;
  while (start > 0 && IDENT_CHAR_RE.test(text[start - 1])) {
    start -= 1;
  }
  let end = offset + 1;
  while (end < text.length && IDENT_CHAR_RE.test(text[end])) {
    end += 1;
  }
  return { from: line.from + start, to: line.from + end };
}

const LIGHT_HIGHLIGHT = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword], color: "#7e22ce" },
  {
    tag: [t.string, t.special(t.string), t.regexp, t.attributeValue],
    color: "#15803d",
  },
  { tag: [t.number, t.bool, t.null, t.atom], color: "#b45309" },
  { tag: [t.comment, t.meta], color: "#71717a", fontStyle: "italic" },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName)],
    color: "#1d4ed8",
  },
  { tag: [t.typeName, t.className, t.namespace], color: "#0e7490" },
  {
    tag: [t.propertyName, t.definition(t.propertyName), t.attributeName],
    color: "#0369a1",
  },
  { tag: [t.labelName], color: "#b45309" },
  { tag: [t.tagName], color: "#be123c" },
  { tag: [t.operator, t.separator], color: "#64748b" },
  { tag: [t.heading], color: "#18181b", fontWeight: "600" },
  { tag: [t.strong], fontWeight: "600" },
  { tag: [t.emphasis], fontStyle: "italic" },
  { tag: [t.link, t.url], color: "#1d4ed8", textDecoration: "underline" },
  { tag: [t.monospace], color: "#0e7490" },
  { tag: [t.quote], color: "#71717a", fontStyle: "italic" },
  { tag: [t.inserted], color: "#15803d" },
  { tag: [t.deleted], color: "#b91c1c" },
  { tag: [t.changed], color: "#b45309" },
  { tag: [t.invalid], color: "#b91c1c" },
]);

const DARK_HIGHLIGHT = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword], color: "#c678dd" },
  {
    tag: [t.string, t.special(t.string), t.regexp, t.attributeValue],
    color: "#98c379",
  },
  { tag: [t.number, t.bool, t.null, t.atom], color: "#e5c07b" },
  { tag: [t.comment, t.meta], color: "#7f848e", fontStyle: "italic" },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName)],
    color: "#61afef",
  },
  { tag: [t.typeName, t.className, t.namespace], color: "#56b6c2" },
  {
    tag: [t.propertyName, t.definition(t.propertyName), t.attributeName],
    color: "#e06c75",
  },
  { tag: [t.labelName], color: "#d19a66" },
  { tag: [t.tagName], color: "#e06c75" },
  { tag: [t.operator, t.separator], color: "#8b949e" },
  { tag: [t.heading], color: "#ececef", fontWeight: "600" },
  { tag: [t.strong], fontWeight: "600" },
  { tag: [t.emphasis], fontStyle: "italic" },
  { tag: [t.link, t.url], color: "#61afef", textDecoration: "underline" },
  { tag: [t.monospace], color: "#56b6c2" },
  { tag: [t.quote], color: "#7f848e", fontStyle: "italic" },
  { tag: [t.inserted], color: "#98c379" },
  { tag: [t.deleted], color: "#f07178" },
  { tag: [t.changed], color: "#e5c07b" },
  { tag: [t.invalid], color: "#f07178" },
]);

function editorThemeExtension(
  isDark: boolean,
  activeTheme: ThemePlugin | null,
): Extension {
  const effectiveDark = activeTheme
    ? activeTheme.appearance === "dark"
    : isDark;
  const baseHighlight = effectiveDark ? DARK_HIGHLIGHT : LIGHT_HIGHLIGHT;
  const customHighlight = activeTheme
    ? buildThemeHighlightStyle(activeTheme)
    : null;
  const highlightingExtensions: Extension = customHighlight
    ? [
        syntaxHighlighting(customHighlight),
        syntaxHighlighting(baseHighlight, { fallback: true }),
      ]
    : syntaxHighlighting(baseHighlight);

  return [
    EditorView.theme(
      {
        "&": {
          height: "100%",
          backgroundColor: "var(--bg-pane)",
          color: "var(--fg-primary)",
          fontFamily: "var(--font-mono)",
          fontSize: "var(--editor-font-size, 13px)",
        },
        ".cm-scroller": {
          overflow: "auto",
          fontFamily: "var(--font-mono)",
          lineHeight: "1.52",
        },
        ".cm-content": {
          paddingBlock: "10px",
          caretColor: "var(--accent-color)",
        },
        ".cm-gutters": {
          backgroundColor: "var(--bg-pane)",
          color: "var(--fg-muted)",
          borderRight: "1px solid var(--border-color)",
          userSelect: "none",
        },
        ".cm-activeLine": {
          backgroundColor: effectiveDark
            ? "rgba(255,255,255,0.035)"
            : "rgba(0,0,0,0.028)",
        },
        ".cm-activeLineGutter": {
          backgroundColor: "transparent",
          color: "var(--fg-primary)",
        },
        ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
          backgroundColor: effectiveDark
            ? "rgba(97,175,239,0.28)"
            : "rgba(29,78,216,0.16)",
        },
        ".cm-cursor, .cm-dropCursor": {
          borderLeftColor: "var(--accent-color)",
        },
        ".cm-panels": {
          backgroundColor: "var(--bg-subtle)",
          color: "var(--fg-primary)",
          borderBottom: "1px solid var(--border-color)",
        },
        ".cm-panels input, .cm-panels button": {
          fontFamily: "inherit",
          fontSize: "12px",
        },
        "&.cm-focused": {
          outline: "none",
        },
      },
      { dark: effectiveDark },
    ),
    highlightingExtensions,
  ];
}

function syncDocContent(view: EditorView, content: string): void {
  const current = view.state.doc.toString();
  if (current === content) {
    return;
  }
  const clampPos = (pos: number) => Math.min(pos, content.length);
  const nextRanges = view.state.selection.ranges.map((range) =>
    EditorSelection.range(clampPos(range.anchor), clampPos(range.head)),
  );
  view.dispatch({
    changes: { from: 0, to: current.length, insert: content },
    selection: EditorSelection.create(
      nextRanges,
      view.state.selection.mainIndex,
    ),
    annotations: programmaticAnnotation.of(true),
  });
}

function formatLspError(label: string, err: unknown): string {
  const raw = errorMessage(err);
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return `${label} unavailable`;
  }
  const clipped =
    firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine;
  return `${label}: ${clipped}`;
}

function posToLsp(view: EditorView, pos: number): { line: number; col: number } {
  const clamped = Math.max(0, Math.min(pos, view.state.doc.length));
  const line = view.state.doc.lineAt(clamped);
  return { line: line.number - 1, col: clamped - line.from };
}

/**
 * CodeMirror 6 wrapper preserving per-tab `EditorState`, declarative theme support,
 * multi-cursor editing (`Mod+D`), and navigation-only LSP (`Mod+B` / `Mod+Shift+B` / context menu).
 */
export function CodeMirrorEditor({
  tabId,
  openTabIds,
  filePath,
  language,
  content,
  projectRoot,
  activeTheme,
  wordWrap = false,
  diagnostics,
  jumpTarget,
  currentCursorRef,
  onCursorPosChange,
  onToggleWordWrap,
  onChange,
  onSave,
  onGotoLocation,
  onShowLocations,
  onCallHierarchy,
}: CodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const statesRef = useRef<Map<string, EditorState>>(new Map());
  const themeCompartmentRef = useRef(new Compartment());
  const languageCompartmentRef = useRef(new Compartment());
  const wrapCompartmentRef = useRef(new Compartment());
  const activeTabIdRef = useRef(tabId);
  const filePathRef = useRef(filePath);
  const languageRef = useRef(language);
  const projectRootRef = useRef(projectRoot);
  const currentCursorRefHolder = useRef(currentCursorRef);
  const lastCursorPosRef = useRef<{ line: number; col: number } | null>(null);
  const onCursorPosChangeRef = useRef(onCursorPosChange);
  const onToggleWordWrapRef = useRef(onToggleWordWrap);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const onGotoLocationRef = useRef(onGotoLocation);
  const onShowLocationsRef = useRef(onShowLocations);
  const onCallHierarchyRef = useRef(onCallHierarchy);
  const lastJumpNonceRef = useRef<number | null>(null);
  const modHeldRef = useRef(false);
  const hoverProbeRef = useRef<{
    lastCoords: { x: number; y: number } | null;
    activeRange: { from: number; to: number } | null;
    cached: { key: string; locations: LspLocation[] } | null;
    seq: number;
    timer: number | null;
  }>({
    lastCoords: null,
    activeRange: null,
    cached: null,
    seq: 0,
    timer: null,
  });

  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    pos: number;
    hasSelection: boolean;
  } | null>(null);

  activeTabIdRef.current = tabId;
  filePathRef.current = filePath;
  languageRef.current = language;
  projectRootRef.current = projectRoot;
  currentCursorRefHolder.current = currentCursorRef;
  onCursorPosChangeRef.current = onCursorPosChange;
  onToggleWordWrapRef.current = onToggleWordWrap;
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  onGotoLocationRef.current = onGotoLocation;
  onShowLocationsRef.current = onShowLocations;
  onCallHierarchyRef.current = onCallHierarchy;

  const syncCursorRef = (view: EditorView) => {
    const head = view.state.selection.main.head;
    const line = view.state.doc.lineAt(head);
    const lineNum = line.number;
    const colNum = head - line.from + 1;
    const targetRef = currentCursorRefHolder.current;
    if (targetRef) {
      targetRef.current = {
        path: filePathRef.current,
        line: lineNum,
        col: colNum,
      };
    }
    const prev = lastCursorPosRef.current;
    if (!prev || prev.line !== lineNum || prev.col !== colNum) {
      lastCursorPosRef.current = { line: lineNum, col: colNum };
      onCursorPosChangeRef.current?.({ line: lineNum, col: colNum });
    }
  };

  const wordTextAt = (view: EditorView, pos: number): string => {
    const range = wordRangeAt(view.state.doc, pos);
    return range ? view.state.doc.sliceString(range.from, range.to) : "symbol";
  };

  const [isDark, setIsDark] = useState(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  const isMac = isMacPlatform();

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = (event: MediaQueryListEvent) => setIsDark(event.matches);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, []);

  const handleResolvedLocations = (
    title: string,
    symbol: string,
    locations: LspLocation[],
    emptyNotice: string,
    silentEmpty = false,
  ) => {
    if (locations.length === 0) {
      if (!silentEmpty) {
        onShowLocationsRef.current(title, symbol, [], emptyNotice);
      }
      return;
    }
    if (locations.length === 1 && title !== "References") {
      onGotoLocationRef.current(locations[0]);
      return;
    }
    onShowLocationsRef.current(title, symbol, locations, emptyNotice);
  };

  const triggerGotoDefinition = (
    view: EditorView,
    pos: number,
    silentEmpty = false,
  ) => {
    const { line, col } = posToLsp(view, pos);
    const symbol = wordTextAt(view, pos);
    void lspGotoDefinition(
      filePathRef.current,
      languageRef.current,
      view.state.doc.toString(),
      line,
      col,
      projectRootRef.current,
    )
      .then((locations) => {
        handleResolvedLocations(
          "Definitions",
          symbol,
          locations,
          "No definition found",
          silentEmpty,
        );
      })
      .catch((err) => {
        onShowLocationsRef.current(
          "Definitions",
          symbol,
          [],
          formatLspError("Definition error", err),
        );
      });
  };

  const triggerGotoImplementation = (view: EditorView, pos: number) => {
    const { line, col } = posToLsp(view, pos);
    const symbol = wordTextAt(view, pos);
    void lspGotoImplementation(
      filePathRef.current,
      languageRef.current,
      view.state.doc.toString(),
      line,
      col,
      projectRootRef.current,
    )
      .then((locations) => {
        handleResolvedLocations(
          "Implementations",
          symbol,
          locations,
          "No implementation found",
        );
      })
      .catch((err) => {
        onShowLocationsRef.current(
          "Implementations",
          symbol,
          [],
          formatLspError("Implementation error", err),
        );
      });
  };

  const triggerFindReferences = (view: EditorView, pos: number) => {
    const { line, col } = posToLsp(view, pos);
    const symbol = wordTextAt(view, pos);
    void lspFindReferences(
      filePathRef.current,
      languageRef.current,
      view.state.doc.toString(),
      line,
      col,
      projectRootRef.current,
    )
      .then((locations) => {
        handleResolvedLocations(
          "References",
          symbol,
          locations,
          "No references found",
        );
      })
      .catch((err) => {
        onShowLocationsRef.current(
          "References",
          symbol,
          [],
          formatLspError("References error", err),
        );
      });
  };

  const triggerCallHierarchy = (view: EditorView, pos: number) => {
    const { line, col } = posToLsp(view, pos);
    void lspCallHierarchy(
      filePathRef.current,
      languageRef.current,
      view.state.doc.toString(),
      line,
      col,
      projectRootRef.current,
    )
      .then((result) => {
        if (result) {
          onCallHierarchyRef.current(result);
        } else {
          onCallHierarchyRef.current(null, "No call hierarchy at cursor");
        }
      })
      .catch((err) => {
        onCallHierarchyRef.current(
          null,
          formatLspError("Call hierarchy error", err),
        );
      });
  };

  const setDefLinkRange = (
    view: EditorView,
    range: { from: number; to: number } | null,
  ) => {
    const state = hoverProbeRef.current;
    const same =
      state.activeRange?.from === range?.from &&
      state.activeRange?.to === range?.to;
    if (same) {
      return;
    }
    state.activeRange = range;
    view.dispatch({
      effects: setDefLinkEffect.of(range),
      annotations: programmaticAnnotation.of(true),
    });
  };

  const clearDefLink = (view?: EditorView | null) => {
    const state = hoverProbeRef.current;
    if (state.timer !== null) {
      window.clearTimeout(state.timer);
      state.timer = null;
    }
    state.seq += 1;
    const target = view ?? viewRef.current;
    if (target && state.activeRange) {
      setDefLinkRange(target, null);
    } else {
      state.activeRange = null;
    }
  };

  const probeDefLinkAt = (
    view: EditorView,
    coords: { x: number; y: number },
  ) => {
    const state = hoverProbeRef.current;
    const pos = view.posAtCoords(coords);
    if (pos === null) {
      clearDefLink(view);
      return;
    }
    const word = wordRangeAt(view.state.doc, pos);
    if (!word) {
      clearDefLink(view);
      return;
    }

    const cacheKey = `${filePathRef.current}:${word.from}:${word.to}:${view.state.doc.length}`;
    if (state.cached && state.cached.key === cacheKey) {
      if (state.timer !== null) {
        window.clearTimeout(state.timer);
        state.timer = null;
      }
      setDefLinkRange(view, state.cached.locations.length > 0 ? word : null);
      return;
    }

    if (state.timer !== null) {
      window.clearTimeout(state.timer);
      state.timer = null;
    }
    const reqSeq = ++state.seq;
    const reqDocText = view.state.doc.toString();
    const { line, col } = posToLsp(view, word.from);

    state.timer = window.setTimeout(() => {
      state.timer = null;
      void lspGotoDefinition(
        filePathRef.current,
        languageRef.current,
        reqDocText,
        line,
        col,
        projectRootRef.current,
      )
        .then((locations) => {
          if (hoverProbeRef.current.seq !== reqSeq) {
            return;
          }
          if (locations.length > 0) {
            hoverProbeRef.current.cached = { key: cacheKey, locations };
          }
          if (!modHeldRef.current || viewRef.current !== view) {
            return;
          }
          setDefLinkRange(view, locations.length > 0 ? word : null);
        })
        .catch(() => {
          if (hoverProbeRef.current.seq === reqSeq) {
            setDefLinkRange(view, null);
          }
        });
    }, 50);
  };

  const buildState = (
    docText: string,
    lang: string,
    path: string,
  ): EditorState => {
    const extensions: Extension[] = [
      lineNumbers(),
      foldGutter(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      history(),
      drawSelection(),
      EditorState.allowMultipleSelections.of(true),
      defLinkField,
      diagnosticsField,
      EditorView.domEventHandlers({
        mousemove(event, view) {
          const coords = { x: event.clientX, y: event.clientY };
          hoverProbeRef.current.lastCoords = coords;
          const mod = isMac ? event.metaKey : event.ctrlKey;
          modHeldRef.current = mod && !event.altKey && !event.shiftKey;
          if (modHeldRef.current) {
            probeDefLinkAt(view, coords);
          } else {
            clearDefLink(view);
          }
          return false;
        },
        mouseleave(_event, view) {
          hoverProbeRef.current.lastCoords = null;
          clearDefLink(view);
          return false;
        },
        mousedown(event, view) {
          const mod = isMac ? event.metaKey : event.ctrlKey;
          if (!mod || event.button !== 0 || event.altKey || event.shiftKey) {
            return false;
          }
          const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
          if (pos === null) {
            return false;
          }
          event.preventDefault();
          const word = wordRangeAt(view.state.doc, pos);
          const cacheKey = word
            ? `${filePathRef.current}:${word.from}:${word.to}:${view.state.doc.length}`
            : null;
          const cached =
            cacheKey && hoverProbeRef.current.cached?.key === cacheKey
              ? hoverProbeRef.current.cached.locations
              : undefined;
          clearDefLink(view);
          if (cached && cached.length > 0) {
            handleResolvedLocations(
              "Definitions",
              wordTextAt(view, pos),
              cached,
              "No definition found",
              true,
            );
          } else {
            triggerGotoDefinition(view, pos, true);
          }
          return true;
        },
        contextmenu(event, view) {
          event.preventDefault();
          const coords = { x: event.clientX, y: event.clientY };
          const pos =
            view.posAtCoords(coords) ?? view.state.selection.main.head;
          const menuWidth = 224;
          const menuHeight = 200;
          const x = Math.max(
            8,
            Math.min(event.clientX, window.innerWidth - menuWidth - 8),
          );
          const y = Math.max(
            8,
            Math.min(event.clientY, window.innerHeight - menuHeight - 8),
          );
          const hasSelection = !view.state.selection.main.empty;
          setContextMenu({ x, y, pos, hasSelection });
          return true;
        },
      }),
      bracketMatching(),
      closeBrackets(),
      indentOnInput(),
      languageCompartmentRef.current.of(languageExtensionFor(lang, path)),
      wrapCompartmentRef.current.of(wordWrap ? EditorView.lineWrapping : []),
      themeCompartmentRef.current.of(
        editorThemeExtension(isDark, activeTheme),
      ),
      keymap.of([
        {
          key: "Mod-s",
          run: () => {
            onSaveRef.current(activeTabIdRef.current);
            return true;
          },
        },
        {
          key: "Mod-b",
          run: (view) => {
            triggerGotoDefinition(view, view.state.selection.main.head);
            return true;
          },
        },
        {
          key: "Mod-Shift-b",
          run: (view) => {
            triggerGotoImplementation(view, view.state.selection.main.head);
            return true;
          },
        },
        {
          key: "Mod-Alt-f",
          run: openSearchPanel,
        },
        ...closeBracketsKeymap,
        ...foldKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...defaultKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.selectionSet || update.docChanged) {
          syncCursorRef(update.view);
        }
        if (!update.docChanged) {
          return;
        }
        const isProgrammatic = update.transactions.some((tr) =>
          tr.annotation(programmaticAnnotation),
        );
        if (isProgrammatic) {
          return;
        }
        onChangeRef.current(
          activeTabIdRef.current,
          update.state.doc.toString(),
        );
      }),
    ];

    return EditorState.create({ doc: docText, extensions });
  };

  // Mount the EditorView once and clean it up on unmount.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    const initialState =
      statesRef.current.get(tabId) ??
      buildState(content, language, filePath);
    statesRef.current.set(tabId, initialState);

    const view = new EditorView({
      state: initialState,
      parent: host,
    });
    viewRef.current = view;
    syncCursorRef(view);

    return () => {
      clearDefLink(view);
      statesRef.current.set(activeTabIdRef.current, view.state);
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Track modifier key presses/releases so holding Mod over a stationary cursor underlines it.
  useEffect(() => {
    const modKey = isMac ? "Meta" : "Control";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== modKey || event.altKey || event.shiftKey) {
        return;
      }
      modHeldRef.current = true;
      const view = viewRef.current;
      const coords = hoverProbeRef.current.lastCoords;
      if (view && coords) {
        probeDefLinkAt(view, coords);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === modKey) {
        modHeldRef.current = false;
        clearDefLink();
      }
    };
    const onBlur = () => {
      modHeldRef.current = false;
      clearDefLink();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMac]);

  // Prune cached states for closed tabs so memory stays bounded.
  useEffect(() => {
    const live = new Set(openTabIds);
    for (const id of statesRef.current.keys()) {
      if (!live.has(id)) {
        statesRef.current.delete(id);
      }
    }
  }, [openTabIds]);

  // Swap EditorState when switching active tabs while keeping undo history and cursors intact.
  const prevTabIdRef = useRef(tabId);
  useEffect(() => {
    const view = viewRef.current;
    if (!view || prevTabIdRef.current === tabId) {
      return;
    }

    hoverProbeRef.current.cached = null;
    setContextMenu(null);
    clearDefLink(view);
    statesRef.current.set(prevTabIdRef.current, view.state);
    prevTabIdRef.current = tabId;

    let nextState = statesRef.current.get(tabId);
    if (!nextState) {
      nextState = buildState(content, language, filePath);
      statesRef.current.set(tabId, nextState);
    }

    view.setState(nextState);
    view.dispatch({
      effects: [
        themeCompartmentRef.current.reconfigure(
          editorThemeExtension(isDark, activeTheme),
        ),
        languageCompartmentRef.current.reconfigure(
          languageExtensionFor(language, filePath),
        ),
        wrapCompartmentRef.current.reconfigure(
          wordWrap ? EditorView.lineWrapping : [],
        ),
      ],
      annotations: programmaticAnnotation.of(true),
    });

    syncDocContent(view, content);
    lastCursorPosRef.current = null;
    syncCursorRef(view);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId]);

  // Sync external document replacements (format-on-save or disk auto-reload) into the live view.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || prevTabIdRef.current !== tabId) {
      return;
    }
    syncDocContent(view, content);
  }, [content, tabId]);

  // Reconfigure colors immediately when OS scheme or selected Theme plugin changes.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    view.dispatch({
      effects: themeCompartmentRef.current.reconfigure(
        editorThemeExtension(isDark, activeTheme),
      ),
      annotations: programmaticAnnotation.of(true),
    });
  }, [activeTheme, isDark]);

  // Reconfigure language extension when switching file types.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    view.dispatch({
      effects: languageCompartmentRef.current.reconfigure(
        languageExtensionFor(language, filePath),
      ),
      annotations: programmaticAnnotation.of(true),
    });
  }, [filePath, language]);

  // Reconfigure soft word wrapping when toggled via settings or right-click menu.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    view.dispatch({
      effects: wrapCompartmentRef.current.reconfigure(
        wordWrap ? EditorView.lineWrapping : [],
      ),
      annotations: programmaticAnnotation.of(true),
    });
  }, [wordWrap]);

  // Apply opt-in LSP diagnostics underlines.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    view.dispatch({
      effects: setDiagnosticsEffect.of(diagnostics ?? []),
      annotations: programmaticAnnotation.of(true),
    });
  }, [diagnostics, tabId]);

  // Handle declarative `select-all` and `focus-editor` commands.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    const onLocalCommand = (event: Event) => {
      const command = (event as CustomEvent<PaneCommand>).detail;
      if (command === "select-all" && viewRef.current) {
        event.preventDefault();
        selectAll(viewRef.current);
      }
    };

    const onWindowCommand = (event: Event) => {
      const command = (event as CustomEvent<PaneCommand>).detail;
      if (command === "focus-editor") {
        viewRef.current?.focus();
      }
    };

    host.addEventListener(COMMAND_EVENT, onLocalCommand);
    window.addEventListener(COMMAND_EVENT, onWindowCommand);
    return () => {
      host.removeEventListener(COMMAND_EVENT, onLocalCommand);
      window.removeEventListener(COMMAND_EVENT, onWindowCommand);
    };
  }, []);

  // Jump to requested line/column (from project search or LSP go-to-definition).
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jumpTarget || lastJumpNonceRef.current === jumpTarget.nonce) {
      return;
    }
    lastJumpNonceRef.current = jumpTarget.nonce;

    const doc = view.state.doc;
    const lineNum = Math.max(1, Math.min(jumpTarget.line, doc.lines));
    const lineInfo = doc.line(lineNum);
    const colOffset = Math.max(0, Math.min(jumpTarget.col - 1, lineInfo.length));
    const pos = lineInfo.from + colOffset;

    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
      annotations: programmaticAnnotation.of(true),
    });
    view.focus();
  }, [jumpTarget, tabId]);

  // Dismiss the right-click context menu on outside click, Escape, scroll, or blur.
  useEffect(() => {
    if (!contextMenu) {
      return;
    }
    const close = () => setContextMenu(null);
    const onPointerDown = (event: PointerEvent) => {
      if (
        menuRef.current &&
        event.target instanceof Node &&
        menuRef.current.contains(event.target)
      ) {
        return;
      }
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("blur", close);
    };
  }, [contextMenu]);

  const handleCopySelection = () => {
    const view = viewRef.current;
    setContextMenu(null);
    if (!view || view.state.selection.main.empty) {
      return;
    }
    const range = view.state.selection.main;
    const text = view.state.doc.sliceString(range.from, range.to);
    view.focus();
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => {
        document.execCommand("copy");
      });
    } else {
      document.execCommand("copy");
    }
  };

  const handlePasteClipboard = () => {
    const view = viewRef.current;
    setContextMenu(null);
    if (!view) {
      return;
    }
    view.focus();
    if (navigator.clipboard?.readText) {
      void navigator.clipboard
        .readText()
        .then((text) => {
          if (!text || viewRef.current !== view) {
            return;
          }
          const range = view.state.selection.main;
          view.dispatch({
            changes: { from: range.from, to: range.to, insert: text },
            selection: { anchor: range.from + text.length },
          });
        })
        .catch(() => {});
    }
  };

  const modSymbol = isMac ? "⌘" : "Ctrl+";

  return (
    <div ref={hostRef} className="cm-host">
      {contextMenu ? (
        <div
          ref={menuRef}
          className="editor-context-menu"
          role="menu"
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
        >
          <button
            type="button"
            role="menuitem"
            className="editor-context-item"
            onClick={() => {
              const view = viewRef.current;
              const pos = contextMenu.pos;
              setContextMenu(null);
              if (view) {
                triggerGotoDefinition(view, pos);
              }
            }}
          >
            <span>Go to Definition</span>
            <span className="editor-context-shortcut">{modSymbol}B</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="editor-context-item"
            onClick={() => {
              const view = viewRef.current;
              const pos = contextMenu.pos;
              setContextMenu(null);
              if (view) {
                triggerGotoImplementation(view, pos);
              }
            }}
          >
            <span>Go to Implementation</span>
            <span className="editor-context-shortcut">
              {modSymbol}⇧B
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="editor-context-item"
            onClick={() => {
              const view = viewRef.current;
              const pos = contextMenu.pos;
              setContextMenu(null);
              if (view) {
                triggerFindReferences(view, pos);
              }
            }}
          >
            <span>Find All References</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="editor-context-item"
            onClick={() => {
              const view = viewRef.current;
              const pos = contextMenu.pos;
              setContextMenu(null);
              if (view) {
                triggerCallHierarchy(view, pos);
              }
            }}
          >
            <span>Call Hierarchy</span>
          </button>
          <div className="editor-context-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="editor-context-item"
            onClick={() => {
              setContextMenu(null);
              onToggleWordWrapRef.current?.();
            }}
          >
            <span>{wordWrap ? "✓ Toggle Word Wrap" : "Toggle Word Wrap"}</span>
          </button>
          <div className="editor-context-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="editor-context-item"
            disabled={!contextMenu.hasSelection}
            onClick={handleCopySelection}
          >
            <span>Copy</span>
            <span className="editor-context-shortcut">{modSymbol}C</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="editor-context-item"
            onClick={handlePasteClipboard}
          >
            <span>Paste</span>
            <span className="editor-context-shortcut">{modSymbol}V</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
