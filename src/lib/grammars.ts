import { StreamLanguage } from "@codemirror/language";
import type { Extension } from "@codemirror/state";

import type { GrammarPlugin } from "./bareApi";

function scopeToTokenName(scope: string): string | null {
  const s = scope.toLowerCase();
  if (s.startsWith("comment")) return "comment";
  if (s.startsWith("keyword") || s.startsWith("storage")) return "keyword";
  if (s.startsWith("string")) return "string";
  if (s.startsWith("constant.numeric")) return "number";
  if (s.startsWith("constant.language")) return "atom";
  if (s.startsWith("entity.name.function") || s.startsWith("support.function")) {
    return "variableName";
  }
  if (s.startsWith("entity.name.type") || s.startsWith("support.type")) {
    return "typeName";
  }
  return null;
}

/**
 * Compiles declarative TextMate `.tmLanguage.json` regex rules into a safe CodeMirror
 * `StreamLanguage` fallback highlighter. Unsupported Oniguruma patterns are skipped cleanly.
 */
export function buildGrammarExtension(grammar: GrammarPlugin | null): Extension {
  if (!grammar || grammar.rules.length === 0) {
    return [];
  }

  const compiled: Array<{ regex: RegExp; token: string }> = [];
  for (const rule of grammar.rules) {
    const token = scopeToTokenName(rule.scope);
    if (!token) {
      continue;
    }
    try {
      const source = rule.pattern.startsWith("^")
        ? rule.pattern
        : `^(?:${rule.pattern})`;
      compiled.push({ regex: new RegExp(source), token });
    } catch {
      // Skip Oniguruma-only syntax cleanly so third-party grammars never crash the editor.
    }
  }

  if (compiled.length === 0) {
    return [];
  }

  return StreamLanguage.define({
    token(stream) {
      if (stream.eatSpace()) {
        return null;
      }
      for (const { regex, token } of compiled) {
        if (stream.match(regex)) {
          return token;
        }
      }
      stream.next();
      return null;
    },
  });
}

export function findMatchingGrammar(
  grammars: GrammarPlugin[],
  languageId: string,
  filePath: string,
): GrammarPlugin | null {
  const lang = languageId.trim().toLowerCase();
  const base = filePath.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";

  return (
    grammars.find(
      (g) =>
        (lang && g.languages.includes(lang)) ||
        (ext && g.extensions.includes(ext)),
    ) ?? null
  );
}
