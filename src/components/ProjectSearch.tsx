import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";

import {
  errorMessage,
  type SearchMatch,
  type SearchResponse,
  searchProjectText,
} from "../lib/bareApi";
import { dispatchGlobalCommand } from "../lib/keymaps";

interface ProjectSearchProps {
  projectRoot: string | null;
  focusSeq: number;
  onOpenMatch: (
    absPath: string,
    relPath: string,
    line: number,
    col: number,
  ) => void;
}

function renderHighlightedLine(match: SearchMatch) {
  const { line_text, match_start, match_len } = match;
  if (match_len <= 0 || match_start >= line_text.length) {
    return line_text;
  }
  const before = line_text.slice(0, match_start);
  const hit = line_text.slice(match_start, match_start + match_len);
  const after = line_text.slice(match_start + match_len);
  return (
    <>
      {before}
      <mark className="search-hit">{hit}</mark>
      {after}
    </>
  );
}

export function ProjectSearch({
  projectRoot,
  focusSeq,
  onOpenMatch,
}: ProjectSearchProps) {
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [includeGlob, setIncludeGlob] = useState("");
  const [response, setResponse] = useState<SearchResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusSeq]);

  useEffect(() => {
    setResponse(null);
    setError(null);
  }, [projectRoot]);

  useEffect(() => {
    if (!projectRoot || !query.trim()) {
      setResponse(null);
      setSearching(false);
      setError(null);
      return;
    }

    const reqId = ++requestSeqRef.current;
    const timer = window.setTimeout(() => {
      setSearching(true);
      setError(null);
      searchProjectText(projectRoot, query, caseSensitive, useRegex, includeGlob)
        .then((res) => {
          if (requestSeqRef.current === reqId) {
            setResponse(res);
          }
        })
        .catch((err) => {
          if (requestSeqRef.current === reqId) {
            setError(errorMessage(err));
          }
        })
        .finally(() => {
          if (requestSeqRef.current === reqId) {
            setSearching(false);
          }
        });
    }, 150);

    return () => {
      window.clearTimeout(timer);
    };
  }, [caseSensitive, includeGlob, projectRoot, query, useRegex]);

  const grouped = useMemo(() => {
    const map = new Map<string, SearchMatch[]>();
    for (const item of response?.matches ?? []) {
      const list = map.get(item.rel_path);
      if (list) {
        list.push(item);
      } else {
        map.set(item.rel_path, [item]);
      }
    }
    return Array.from(map.entries());
  }, [response]);

  const handleEscapeToEditor = (event: KeyboardEvent<HTMLInputElement>) => {
    if (
      event.key === "Escape" &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      event.stopPropagation();
      dispatchGlobalCommand("focus-editor");
    }
  };

  if (!projectRoot) {
    return (
      <div className="explorer-empty">Open a project to search text.</div>
    );
  }

  return (
    <div className="search-panel">
      <div className="search-controls">
        <input
          ref={inputRef}
          type="search"
          className="search-input"
          aria-label="Search across project"
          placeholder="Search files…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={handleEscapeToEditor}
        />
        <button
          type="button"
          className={
            caseSensitive
              ? "mini-button mini-button--accent"
              : "mini-button"
          }
          onClick={() => setCaseSensitive((prev) => !prev)}
          title="Match case"
          aria-pressed={caseSensitive}
        >
          Aa
        </button>
        <button
          type="button"
          className={
            useRegex ? "mini-button mini-button--accent" : "mini-button"
          }
          onClick={() => setUseRegex((prev) => !prev)}
          title="Use regular expression"
          aria-pressed={useRegex}
        >
          .*
        </button>
      </div>
      <div className="search-filter-row">
        <input
          type="text"
          className="search-input"
          aria-label="Filter files to include"
          placeholder="Files to include (e.g. *.ts, src/, !*.test.ts)"
          value={includeGlob}
          onChange={(event) => setIncludeGlob(event.target.value)}
          onKeyDown={handleEscapeToEditor}
        />
      </div>

      {error ? <p className="explorer-error">{error}</p> : null}

      {response ? (
        <div className="explorer-toolbar">
          <span className="explorer-meta">
            {searching
              ? "Searching…"
              : `${response.matches.length}${response.truncated ? "+" : ""} matches · ${response.files_searched} files`}
          </span>
        </div>
      ) : searching ? (
        <div className="explorer-toolbar">
          <span className="explorer-meta">Searching…</span>
        </div>
      ) : null}

      <div className="search-results">
        {grouped.map(([relPath, items]) => (
          <div key={relPath} className="search-group">
            <div className="search-file-heading" title={relPath}>
              <span>{relPath}</span>
              <span className="search-file-count">{items.length}</span>
            </div>
            {items.map((item) => (
              <button
                key={`${item.rel_path}:${item.line}:${item.col}`}
                type="button"
                className="search-match-row"
                onClick={() =>
                  onOpenMatch(item.abs_path, item.rel_path, item.line, item.col)
                }
                title={`${item.rel_path}:${item.line}`}
              >
                <span className="search-line-num">{item.line}</span>
                <span className="search-line-text">
                  {renderHighlightedLine(item)}
                </span>
              </button>
            ))}
          </div>
        ))}

        {!searching && query.trim() && response && response.matches.length === 0 ? (
          <div className="explorer-empty">No matches found.</div>
        ) : null}
      </div>
    </div>
  );
}
