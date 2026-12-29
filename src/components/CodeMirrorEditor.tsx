import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import {
  bracketMatching,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { searchKeymap } from "@codemirror/search";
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

import { isMacPlatform } from "../lib/bareApi";
import { languageExtensionFor } from "../lib/languages";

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
  jumpTarget: JumpTarget | null;
  onChange: (tabId: string, nextContent: string) => void;
  onSave: (tabId: string) => void;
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

function editorThemeExtension(isDark: boolean): Extension {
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
          backgroundColor: isDark ? "rgba(255,255,255,0.035)" : "rgba(0,0,0,0.028)",
        },
        ".cm-activeLineGutter": {
          backgroundColor: "transparent",
          color: "var(--fg-primary)",
        },
        ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
          backgroundColor: isDark ? "rgba(97,175,239,0.28)" : "rgba(29,78,216,0.16)",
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
      { dark: isDark },
    ),
    syntaxHighlighting(isDark ? DARK_HIGHLIGHT : LIGHT_HIGHLIGHT),
  ];
}

/**
 * CodeMirror 6 wrapper preserving per-tab `EditorState` (undo history, cursors, scroll)
 * across tab and project switches while supporting programmatic disk/format sync.
 */
export function CodeMirrorEditor({
  tabId,
  openTabIds,
  filePath,
  language,
  content,
  jumpTarget,
  onChange,
  onSave,
}: CodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const statesRef = useRef<Map<string, EditorState>>(new Map());
  const themeCompartmentRef = useRef(new Compartment());
  const activeTabIdRef = useRef(tabId);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const lastJumpNonceRef = useRef<number | null>(null);

  activeTabIdRef.current = tabId;
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;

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

  const buildState = (docText: string, lang: string, path: string): EditorState => {
    const extensions: Extension[] = [
      lineNumbers(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      history(),
      drawSelection(),
      EditorState.allowMultipleSelections.of(true),
      rectangularSelection(),
      crosshairCursor(),
      EditorView.clickAddsSelectionRange.of(
        (event) => event.altKey || (isMac ? event.metaKey : event.ctrlKey),
      ),
      bracketMatching(),
      closeBrackets(),
      indentOnInput(),
      languageExtensionFor(lang, path),
      themeCompartmentRef.current.of(editorThemeExtension(isDark)),
      keymap.of([
        {
          key: "Mod-s",
          run: () => {
            onSaveRef.current(activeTabIdRef.current);
            return true;
          },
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
        onChangeRef.current(activeTabIdRef.current, update.state.doc.toString());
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
      statesRef.current.get(tabId) ?? buildState(content, language, filePath);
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
    // Intentionally run once per mounted editor instance; tab switching is handled below.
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
      effects: themeCompartmentRef.current.reconfigure(
        editorThemeExtension(isDark),
      ),
      annotations: programmaticAnnotation.of(true),
    });

    if (view.state.doc.toString() !== content) {
      const clampPos = (pos: number) => Math.min(pos, content.length);
      const nextRanges = view.state.selection.ranges.map((range) =>
        EditorSelection.range(clampPos(range.anchor), clampPos(range.head)),
      );
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: content },
        selection: EditorSelection.create(nextRanges, view.state.selection.mainIndex),
        annotations: programmaticAnnotation.of(true),
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId]);

  // Sync external document replacements (format-on-save or disk auto-reload) into the live view.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || prevTabIdRef.current !== tabId) {
      return;
    }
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
      selection: EditorSelection.create(nextRanges, view.state.selection.mainIndex),
      annotations: programmaticAnnotation.of(true),
    });
  }, [content, tabId]);

  // Reconfigure colors immediately when OS light/dark mode changes.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    view.dispatch({
      effects: themeCompartmentRef.current.reconfigure(
        editorThemeExtension(isDark),
      ),
      annotations: programmaticAnnotation.of(true),
    });
  }, [isDark]);

  // Jump to requested line/column (e.g. from project search).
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
