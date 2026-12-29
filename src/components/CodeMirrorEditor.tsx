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
} from "@codemirror/state";
import {
  crosshairCursor,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { useEffect, useRef, useState } from "react";

import {
  isMacPlatform,
  lspCallHierarchy,
  type LspCallHierarchy,
  lspGotoDefinition,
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
  jumpTarget: JumpTarget | null;
  onChange: (tabId: string, nextContent: string) => void;
  onSave: (tabId: string) => void;
  onGotoLocation: (location: LspLocation) => void;
  onCallHierarchy: (result: LspCallHierarchy | null, notice?: string) => void;
}

const programmaticAnnotation = Annotation.define<boolean>();

const LIGHT_HIGHLIGHT = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword], color: "#7e22ce" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "#15803d" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "#b45309" },
  { tag: [t.comment, t.meta], color: "#71717a", fontStyle: "italic" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "#1d4ed8" },
  { tag: [t.typeName, t.className, t.namespace], color: "#0e7490" },
  { tag: [t.propertyName, t.attributeName], color: "#334155" },
  { tag: [t.heading], color: "#18181b", fontWeight: "600" },
  { tag: [t.invalid], color: "#b91c1c" },
]);

const DARK_HIGHLIGHT = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword], color: "#c678dd" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "#98c379" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "#e5c07b" },
  { tag: [t.comment, t.meta], color: "#7f848e", fontStyle: "italic" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "#61afef" },
  { tag: [t.typeName, t.className, t.namespace], color: "#56b6c2" },
  { tag: [t.propertyName, t.attributeName], color: "#e06c75" },
  { tag: [t.heading], color: "#ececef", fontWeight: "600" },
  { tag: [t.invalid], color: "#f07178" },
]);

function editorThemeExtension(
  isDark: boolean,
  activeTheme: ThemePlugin | null,
): Extension {
  const effectiveDark = activeTheme
    ? activeTheme.appearance === "dark"
    : isDark;
  const customHighlight = activeTheme
    ? buildThemeHighlightStyle(activeTheme)
    : null;
  const highlight =
    customHighlight ?? (effectiveDark ? DARK_HIGHLIGHT : LIGHT_HIGHLIGHT);

  return [
    EditorView.theme(
      {
        "&": {
          height: "100%",
          backgroundColor: "var(--bg-pane)",
          color: "var(--fg-primary)",
          fontFamily: "var(--font-mono)",
          fontSize: "13px",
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
    syntaxHighlighting(highlight),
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

function posToLsp(view: EditorView, pos: number): { line: number; col: number } {
  const clamped = Math.max(0, Math.min(pos, view.state.doc.length));
  const line = view.state.doc.lineAt(clamped);
  return { line: line.number - 1, col: clamped - line.from };
}

/**
 * CodeMirror 6 wrapper preserving per-tab `EditorState`, declarative theme support,
 * multi-cursor editing (`Alt+Click` / `Mod+D`), and navigation-only LSP (`F12` / `Shift+F12`).
 */
export function CodeMirrorEditor({
  tabId,
  openTabIds,
  filePath,
  language,
  content,
  projectRoot,
  activeTheme,
  jumpTarget,
  onChange,
  onSave,
  onGotoLocation,
  onCallHierarchy,
}: CodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const statesRef = useRef<Map<string, EditorState>>(new Map());
  const themeCompartmentRef = useRef(new Compartment());
  const languageCompartmentRef = useRef(new Compartment());
  const activeTabIdRef = useRef(tabId);
  const filePathRef = useRef(filePath);
  const languageRef = useRef(language);
  const projectRootRef = useRef(projectRoot);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const onGotoLocationRef = useRef(onGotoLocation);
  const onCallHierarchyRef = useRef(onCallHierarchy);
  const lastJumpNonceRef = useRef<number | null>(null);

  activeTabIdRef.current = tabId;
  filePathRef.current = filePath;
  languageRef.current = language;
  projectRootRef.current = projectRoot;
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  onGotoLocationRef.current = onGotoLocation;
  onCallHierarchyRef.current = onCallHierarchy;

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

  const triggerGotoDefinition = (view: EditorView, pos: number) => {
    const { line, col } = posToLsp(view, pos);
    void lspGotoDefinition(
      filePathRef.current,
      languageRef.current,
      view.state.doc.toString(),
      line,
      col,
      projectRootRef.current,
    )
      .then((location) => {
        if (location) {
          onGotoLocationRef.current(location);
        }
      })
      .catch(() => {});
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
      .catch(() => {
        onCallHierarchyRef.current(null, "Call hierarchy unavailable");
      });
  };

  const buildState = (
    docText: string,
    lang: string,
    path: string,
  ): EditorState => {
    const extensions: Extension[] = [
      lineNumbers(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      history(),
      drawSelection(),
      EditorState.allowMultipleSelections.of(true),
      rectangularSelection(),
      crosshairCursor(),
      // Alt+Click adds extra cursors; Mod+Click triggers LSP Go-to-Definition.
      EditorView.clickAddsSelectionRange.of((event) => event.altKey),
      EditorView.domEventHandlers({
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
          triggerGotoDefinition(view, pos);
          return true;
        },
      }),
      bracketMatching(),
      closeBrackets(),
      indentOnInput(),
      languageCompartmentRef.current.of(languageExtensionFor(lang, path)),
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
          key: "F12",
          run: (view) => {
            triggerGotoDefinition(view, view.state.selection.main.head);
            return true;
          },
        },
        {
          key: "Shift-F12",
          run: (view) => {
            triggerCallHierarchy(view, view.state.selection.main.head);
            return true;
          },
        },
        {
          key: "Mod-Alt-f",
          run: openSearchPanel,
        },
        ...closeBracketsKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...defaultKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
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

    return () => {
      statesRef.current.set(activeTabIdRef.current, view.state);
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
      ],
      annotations: programmaticAnnotation.of(true),
    });

    syncDocContent(view, content);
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

  // Handle declarative `select-all` command when the editor owns focus.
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

    host.addEventListener(COMMAND_EVENT, onLocalCommand);
    return () => {
      host.removeEventListener(COMMAND_EVENT, onLocalCommand);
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

  return <div ref={hostRef} className="cm-host" />;
}
