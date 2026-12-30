import { cpp } from "@codemirror/lang-cpp";
import { css } from "@codemirror/lang-css";
import { go } from "@codemirror/lang-go";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { yamlFrontmatter, yamlLanguage } from "@codemirror/lang-yaml";
import { LanguageSupport, StreamLanguage } from "@codemirror/language";
import {
  csharp,
  java,
  kotlin,
  objectiveC,
  scala,
} from "@codemirror/legacy-modes/mode/clike";
import { cmake } from "@codemirror/legacy-modes/mode/cmake";
import { diff } from "@codemirror/legacy-modes/mode/diff";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { haskell } from "@codemirror/legacy-modes/mode/haskell";
import { jinja2 } from "@codemirror/legacy-modes/mode/jinja2";
import { lua } from "@codemirror/legacy-modes/mode/lua";
import { nginx } from "@codemirror/legacy-modes/mode/nginx";
import { perl } from "@codemirror/legacy-modes/mode/perl";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { protobuf } from "@codemirror/legacy-modes/mode/protobuf";
import { r } from "@codemirror/legacy-modes/mode/r";
import { ruby } from "@codemirror/legacy-modes/mode/ruby";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { standardSQL } from "@codemirror/legacy-modes/mode/sql";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { verilog } from "@codemirror/legacy-modes/mode/verilog";
import { vhdl } from "@codemirror/legacy-modes/mode/vhdl";
import { xml } from "@codemirror/legacy-modes/mode/xml";
import type { Extension } from "@codemirror/state";
import { styleTags, tags } from "@lezer/highlight";

const enhancedYamlLanguage = yamlLanguage.configure({
  props: [
    styleTags({
      Literal: tags.string,
      BlockLiteralContent: tags.string,
      "Key/Literal Key/QuotedLiteral": tags.definition(tags.propertyName),
    }),
  ],
});

function basenameOf(path: string): string {
  return path.split(/[\\/]/).pop() ?? "";
}

function extensionOf(path: string): string {
  const base = basenameOf(path);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) {
    return "";
  }
  return base.slice(dot + 1).toLowerCase();
}

export function detectLanguageId(path: string): string {
  const base = basenameOf(path).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) {
    return "dockerfile";
  }
  if (base === "cmakelists.txt") {
    return "cmake";
  }
  if (base === "makefile" || base === "gnumakefile" || base === "justfile") {
    return "shell";
  }
  if (
    base === ".bashrc" ||
    base === ".bash_profile" ||
    base === ".zshrc" ||
    base === ".zprofile" ||
    base === ".zshenv" ||
    base === ".profile"
  ) {
    return "shell";
  }
  if (
    base === "gemfile" ||
    base === "rakefile" ||
    base === "vagrantfile" ||
    base === "podfile"
  ) {
    return "ruby";
  }
  if (base === "nginx.conf") {
    return "nginx";
  }
  if (
    base === ".env" ||
    base.startsWith(".env.") ||
    base === ".editorconfig" ||
    base === ".gitignore" ||
    base === ".dockerignore" ||
    base === ".npmrc" ||
    base === ".gitconfig"
  ) {
    return "properties";
  }

  const ext = extensionOf(path);
  switch (ext) {
    case "go":
      return "go";
    case "rs":
      return "rust";
    case "c":
    case "h":
      return "c";
    case "cpp":
    case "cc":
    case "cxx":
    case "hpp":
    case "hh":
    case "hxx":
      return "cpp";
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
    case "less":
      return "css";
    case "html":
    case "htm":
      return "html";
    case "md":
    case "markdown":
    case "mdx":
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
    case "mk":
      return "shell";
    case "ini":
    case "cfg":
    case "conf":
    case "env":
    case "properties":
      return "properties";
    case "xml":
    case "svg":
    case "plist":
    case "xhtml":
    case "xsd":
    case "xsl":
    case "xaml":
      return "xml";
    case "sql":
      return "sql";
    case "proto":
      return "protobuf";
    case "diff":
    case "patch":
      return "diff";
    case "cmake":
      return "cmake";
    case "nginx":
      return "nginx";
    case "lua":
      return "lua";
    case "rb":
    case "gemspec":
    case "rake":
      return "ruby";
    case "swift":
      return "swift";
    case "java":
      return "java";
    case "kt":
    case "kts":
      return "kotlin";
    case "cs":
      return "csharp";
    case "m":
    case "mm":
      return "objc";
    case "scala":
    case "sc":
      return "scala";
    case "ps1":
    case "psm1":
    case "psd1":
      return "powershell";
    case "j2":
    case "jinja":
    case "jinja2":
      return "jinja2";
    case "pl":
    case "pm":
      return "perl";
    case "r":
      return "r";
    case "hs":
      return "haskell";
    case "v":
    case "sv":
    case "svh":
      return "verilog";
    case "vhd":
    case "vhdl":
      return "vhdl";
    default:
      return "plaintext";
  }
}

export function languageExtensionFor(
  languageId: string,
  path: string,
): Extension {
  const ext = extensionOf(path);
  switch (languageId) {
    case "go":
      return go();
    case "rust":
      return rust();
    case "c":
    case "cpp":
      return cpp();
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
      return yamlFrontmatter({ content: markdown() });
    case "yaml":
      return new LanguageSupport(enhancedYamlLanguage);
    case "toml":
      return StreamLanguage.define(toml);
    case "shell":
      return StreamLanguage.define(shell);
    case "dockerfile":
      return StreamLanguage.define(dockerFile);
    case "properties":
      return StreamLanguage.define(properties);
    case "xml":
      return StreamLanguage.define(xml);
    case "sql":
      return StreamLanguage.define(standardSQL);
    case "protobuf":
      return StreamLanguage.define(protobuf);
    case "diff":
      return StreamLanguage.define(diff);
    case "cmake":
      return StreamLanguage.define(cmake);
    case "nginx":
      return StreamLanguage.define(nginx);
    case "lua":
      return StreamLanguage.define(lua);
    case "ruby":
      return StreamLanguage.define(ruby);
    case "swift":
      return StreamLanguage.define(swift);
    case "java":
      return StreamLanguage.define(java);
    case "kotlin":
      return StreamLanguage.define(kotlin);
    case "csharp":
      return StreamLanguage.define(csharp);
    case "objc":
      return StreamLanguage.define(objectiveC);
    case "scala":
      return StreamLanguage.define(scala);
    case "powershell":
      return StreamLanguage.define(powerShell);
    case "jinja2":
      return StreamLanguage.define(jinja2);
    case "perl":
      return StreamLanguage.define(perl);
    case "r":
      return StreamLanguage.define(r);
    case "haskell":
      return StreamLanguage.define(haskell);
    case "verilog":
      return StreamLanguage.define(verilog);
    case "vhdl":
      return StreamLanguage.define(vhdl);
    default:
      return [];
  }
}
