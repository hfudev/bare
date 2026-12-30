import { HighlightStyle } from "@codemirror/language";
import { type Tag, tags as t } from "@lezer/highlight";

import type { ThemePlugin } from "./bareApi";

const MANAGED_CSS_VARS = [
  "--bg-app",
  "--bg-pane",
  "--bg-subtle",
  "--term-bg",
  "--term-fg",
  "--term-cursor",
  "--fg-primary",
  "--fg-secondary",
  "--fg-muted",
  "--border-color",
  "--accent-color",
  "--status-ok",
  "--status-warn",
  "--status-err",
] as const;

const VSCODE_COLOR_MAP: Array<[string, (typeof MANAGED_CSS_VARS)[number]]> = [
  ["background", "--bg-pane"],
  ["editor.background", "--bg-pane"],
  ["editor.background", "--term-bg"],
  ["terminal.background", "--term-bg"],
  ["panel.background", "--bg-app"],
  ["sideBar.background", "--bg-app"],
  ["tab.inactiveBackground", "--bg-subtle"],
  ["statusBar.background", "--bg-subtle"],
  ["foreground", "--fg-primary"],
  ["editor.foreground", "--fg-primary"],
  ["editor.foreground", "--term-fg"],
  ["terminal.foreground", "--term-fg"],
  ["editor.foreground", "--term-cursor"],
  ["terminalCursor.foreground", "--term-cursor"],
  ["sideBar.foreground", "--fg-secondary"],
  ["editorLineNumber.foreground", "--fg-muted"],
  ["descriptionForeground", "--fg-muted"],
  ["contrastBorder", "--border-color"],
  ["sideBar.border", "--border-color"],
  ["panel.border", "--border-color"],
  ["textLink.foreground", "--accent-color"],
  ["focusBorder", "--accent-color"],
  ["editorWarning.foreground", "--status-warn"],
  ["editorError.foreground", "--status-err"],
];

/** Applies a declarative `ThemePlugin` to root CSS variables, or resets to OS system theme. */
export function applyThemePlugin(theme: ThemePlugin | null): void {
  const root = document.documentElement;
  for (const cssVar of MANAGED_CSS_VARS) {
    root.style.removeProperty(cssVar);
  }
  if (!theme) {
    root.removeAttribute("data-theme-appearance");
    return;
  }

  root.setAttribute("data-theme-appearance", theme.appearance);

  for (const [key, cssVar] of VSCODE_COLOR_MAP) {
    const val = theme.colors[key];
    if (val) {
      root.style.setProperty(cssVar, val);
    }
  }

  // Allow simplified bare theme keys (e.g. `"--bg-pane": "#111"`) directly.
  for (const cssVar of MANAGED_CSS_VARS) {
    const direct = theme.colors[cssVar];
    if (direct) {
      root.style.setProperty(cssVar, direct);
    }
  }
}

function mapScopeToTags(scope: string): Tag[] {
  const s = scope.toLowerCase();
  if (s.startsWith("comment")) return [t.comment, t.meta];
  if (s.startsWith("keyword") || s.startsWith("storage")) {
    return [t.keyword, t.controlKeyword, t.operatorKeyword];
  }
  if (s.startsWith("string") || s.includes("regexp")) {
    return [t.string, t.special(t.string), t.regexp];
  }
  if (
    s.startsWith("constant.numeric") ||
    s.startsWith("constant.language")
  ) {
    return [t.number, t.bool, t.null, t.atom];
  }
  if (s.startsWith("entity.name.function") || s.startsWith("support.function")) {
    return [t.function(t.variableName), t.function(t.propertyName)];
  }
  if (
    s.startsWith("entity.name.type") ||
    s.startsWith("entity.name.class") ||
    s.startsWith("support.type")
  ) {
    return [t.typeName, t.className, t.namespace];
  }
  if (
    s.startsWith("variable.other.property") ||
    s.startsWith("support.type.property-name") ||
    s.startsWith("meta.object-literal.key") ||
    s.startsWith("entity.other.attribute")
  ) {
    return [t.propertyName, t.definition(t.propertyName), t.attributeName];
  }
  if (s.startsWith("entity.name.tag")) return [t.tagName, t.labelName];
  if (s.startsWith("markup.heading")) return [t.heading];
  if (s.startsWith("markup.inserted")) return [t.inserted];
  if (s.startsWith("markup.deleted")) return [t.deleted];
  if (s.startsWith("markup.changed")) return [t.changed];
  if (s.startsWith("markup.underline.link")) return [t.link, t.url];
  if (s.startsWith("invalid")) return [t.invalid];
  return [];
}

/** Builds a CodeMirror `HighlightStyle` from a declarative theme's `tokenColors`. */
export function buildThemeHighlightStyle(
  theme: ThemePlugin,
): HighlightStyle | null {
  const specs: Array<{
    tag: Tag[];
    color?: string;
    fontStyle?: string;
    fontWeight?: string;
  }> = [];

  for (const entry of theme.token_colors) {
    const matched = new Set<Tag>();
    for (const scope of entry.scope) {
      for (const tag of mapScopeToTags(scope)) {
        matched.add(tag);
      }
    }
    if (matched.size === 0) {
      continue;
    }

    const spec: {
      tag: Tag[];
      color?: string;
      fontStyle?: string;
      fontWeight?: string;
    } = { tag: Array.from(matched) };

    if (entry.foreground) {
      spec.color = entry.foreground;
    }
    if (entry.font_style) {
      if (entry.font_style.includes("italic")) {
        spec.fontStyle = "italic";
      }
      if (entry.font_style.includes("bold")) {
        spec.fontWeight = "600";
      }
    }
    specs.push(spec);
  }

  return specs.length > 0 ? HighlightStyle.define(specs) : null;
}
