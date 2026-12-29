import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  type CompletionContext,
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
import {
  type Diagnostic,
  lintGutter,
  setDiagnostics,
} from "@codemirror/lint";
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
  hoverTooltip,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { useEffect, useRef, useState } from "react";

import {
  type GrammarPlugin,
  isMacPlatform,
  lspCompletion,
  type LspDiagnostic,
  lspGotoDefinition,
  lspHover,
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
  isDesktop: boolean;
  activeTheme: ThemePlugin | null;
  grammarPlugin: GrammarPlugin | null;
  diagnostics: LspDiagnostic[];
  jumpTarget: JumpTarget | null;
  onChange: (tabId: string, nextContent: string) => void;
  onSave: (tabId: string) => void;
  onGotoLocation: (location: LspLocation) => void;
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

function toCodeMirrorDiagnostics(
  view: EditorView,
  items: LspDiagnostic[],
): Diagnostic[] {
  const doc = view.state.doc;
  if (doc.lines === 0) {
    return [];
  }

  return items.map((item) => {
    const startLineNum = Math.max(1, Math.min(item.start_line + 1, doc.lines));
    const endLineNum = Math.max(startLineNum, Math.min(item.end_line + 1, doc.lines));
    const startLine = doc.line(startLineNum);
    const endLine = doc.line(endLineNum);
    const from = Math.min(
      startLine.from + Math.max(0, item.start_col),
      startLine.to,
    );
    let to = Math.min(endLine.from + Math.max(0, item.end_col), endLine.to);
    if (to < from) {
      to = from;
    }
    if (to === from && to < doc.length) {
      to += 1;
    }

    const severity: Diagnostic["severity"] =
      item.severity === 1 ? "error" : item.severity === 2 ? "warning" : "info";
    return {
      from,
      to,
      severity,
      source: item.source ?? undefined,
      message: item.message,
    };
  });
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
 * CodeMirror 6 wrapper preserving per-tab `EditorState`, declarative theme/grammar support,
 * multi-cursor editing (`Alt+Click` / `Mod+D`), and unified LSP hover/completion/definition/lint.
 */
export function CodeMirrorEditor({
  tabId,
  openTabIds,
  filePath,
  language,
  content,
  projectRoot,
  isDesktop,
  activeTheme,
  grammarPlugin,
  diagnostics,
  jumpTarget,
  onChange,
  onSave,
  onGotoLocation,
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
  const isDesktopRef = useRef(isDesktop);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const onGotoLocationRef = useRef(onGotoLocation);
  const lastJumpNonceRef = useRef<number | null>(null);

  activeTabIdRef.current = tabId;
  filePathRef.current = filePath;
  languageRef.current = language;
  projectRootRef.current = projectRoot;
  isDesktopRef.current = isDesktop;
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  onGotoLocationRef.current = onGotoLocation;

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
    if (!isDesktopRef.current) {
      return;
    }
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

  const lspCompletionSource = async (context: CompletionContext) => {
    if (!isDesktopRef.current) {
      return null;
    }
    const word = context.matchBefore(/[\w$]+/);
    if ((!word || word.from === word.to) && !context.explicit) {
      return null;
    }
    const { line, col } = posToLsp(context.view!, context.pos);
    try {
      const items = await lspCompletion(
        filePathRef.current,
        languageRef.current,
        context.state.doc.toString(),
        line,
        col,
        projectRootRef.current,
      );
      if (items.length === 0) {
        return null;
      }
      return {
        from: word ? word.from : context.pos,
        options: items.map((item) => ({
          label: item.label,
          detail: item.detail ?? undefined,
          info: item.documentation ?? undefined,
          apply: item.insert_text ?? item.label,
        })),
      };
    } catch {
      return null;
    }
  };

  const lspHoverExtension = hoverTooltip(async (view, pos) => {
    if (!isDesktopRef.current) {
      return null;
    }
    const { line, col } = posToLsp(view, pos);
    try {
      const result = await lspHover(
        filePathRef.current,
        languageRef.current,
        view.state.doc.toString(),
        line,
        col,
        projectRootRef.current,
      );
      if (!result || !result.contents.trim()) {
        return null;
      }
      return {
        pos,
        above: true,
        create() {
          const dom = document.createElement("div");
          dom.className = "cm-lsp-hover";
          dom.textContent = result.contents;
          return { dom };
        },
      };
    } catch {
      return null;
    }
  });

  const buildState = (
    docText: string,
    lang: string,
    path: string,
    grammar: GrammarPlugin | null,
  ): EditorState => {
    const extensions: Extension[] = [
      lineNumbers(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      lintGutter(),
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
      autocompletion({ override: [lspCompletionSource] }),
      lspHoverExtension,
      languageCompartmentRef.current.of(
        languageExtensionFor(lang, path, grammar),
      ),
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
      buildState(content, language, filePath, grammarPlugin);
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
      nextState = buildState(content, language, filePath, grammarPlugin);
      statesRef.current.set(tabId, nextState);
    }

    view.setState(nextState);
    view.dispatch({
      effects: [
        themeCompartmentRef.current.reconfigure(
          editorThemeExtension(isDark, activeTheme),
        ),
        languageCompartmentRef.current.reconfigure(
          languageExtensionFor(language, filePath, grammarPlugin),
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

  // Reconfigure grammar extension if plugins are reloaded.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    view.dispatch({
      effects: languageCompartmentRef.current.reconfigure(
        languageExtensionFor(language, filePath, grammarPlugin),
      ),
      annotations: programmaticAnnotation.of(true),
    });
  }, [filePath, grammarPlugin, language]);

  // Push LSP diagnostics into CodeMirror lint view and gutter.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    const mapped = toCodeMirrorDiagnostics(view, diagnostics);
    view.dispatch({
      ...setDiagnostics(view.state, mapped),
      annotations: programmaticAnnotation.of(true),
    });
  }, [diagnostics, tabId, content]);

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
