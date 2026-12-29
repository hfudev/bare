import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { yaml } from "@codemirror/lang-yaml";
import type { Extension } from "@codemirror/state";

import type { GrammarPlugin } from "./bareApi";
import { buildGrammarExtension } from "./grammars";

function extensionOf(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) {
    return "";
  }
  return base.slice(dot + 1).toLowerCase();
}

export function detectLanguageId(path: string): string {
  const ext = extensionOf(path);
  switch (ext) {
    case "rs":
      return "rust";
    case "ts":
    case "tsx":
    case "mts":
    case "cts":
      return "typescript";
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return "javascript";
    case "py":
    case "pyi":
      return "python";
    case "json":
    case "jsonc":
      return "json";
    case "css":
    case "scss":
      return "css";
    case "html":
    case "htm":
      return "html";
    case "md":
    case "markdown":
      return "markdown";
    case "yml":
    case "yaml":
      return "yaml";
    case "toml":
      return "toml";
    case "sh":
    case "zsh":
    case "bash":
    case "fish":
      return "shell";
    default:
      return "plaintext";
  }
}

export function languageExtensionFor(
  languageId: string,
  path: string,
  grammarPlugin: GrammarPlugin | null = null,
): Extension {
  const ext = extensionOf(path);
  switch (languageId) {
    case "rust":
      return rust();
    case "typescript":
      return javascript({ typescript: true, jsx: ext === "tsx" });
    case "javascript":
      return javascript({ typescript: false, jsx: ext === "jsx" });
    case "python":
      return python();
    case "json":
      return json();
    case "css":
      return css();
    case "html":
      return html();
    case "markdown":
      return markdown();
    case "yaml":
      return yaml();
    default:
      return buildGrammarExtension(grammarPlugin);
  }
}
