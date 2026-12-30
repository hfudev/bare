import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";

import { basename, listProjectFiles, type ProjectFile } from "../lib/bareApi";

interface QuickOpenDialogProps {
  open: boolean;
  projectRoot: string | null;
  activeFilePath?: string | null;
  onClose: () => void;
  onSelectFile: (
    absPath: string,
    relPath: string,
    jump?: { line: number; col: number },
  ) => void;
  onJumpActiveLine?: (line: number, col: number) => void;
}

const MAX_DISPLAY_RESULTS = 50;

interface ParsedQuery {
  fileQuery: string;
  line: number | null;
  col: number | null;
  lineOnly: boolean;
}

function parseQuickOpenQuery(raw: string): ParsedQuery {
  const trimmed = raw.trim();
  const lineOnlyMatch = /^:(\d+)(?::(\d+))?$/.exec(trimmed);
  if (lineOnlyMatch) {
    return {
      fileQuery: "",
      line: Math.max(1, Number(lineOnlyMatch[1])),
      col: lineOnlyMatch[2] ? Math.max(1, Number(lineOnlyMatch[2])) : 1,
      lineOnly: true,
    };
  }
  const suffixMatch = /^(.*?):(\d+)(?::(\d+))?$/.exec(trimmed);
  if (suffixMatch && suffixMatch[1].length > 0) {
    return {
      fileQuery: suffixMatch[1],
      line: Math.max(1, Number(suffixMatch[2])),
      col: suffixMatch[3] ? Math.max(1, Number(suffixMatch[3])) : 1,
      lineOnly: false,
    };
  }
  return { fileQuery: trimmed, line: null, col: null, lineOnly: false };
}

function scoreFile(file: ProjectFile, rawQuery: string): number {
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return 1;
  }

  const name = file.name.toLowerCase();
  const rel = file.rel_path.toLowerCase();
  if (name === query) return 1000 - rel.length;
  if (name.startsWith(query)) return 800 - rel.length;
  if (name.includes(query)) return 600 - rel.length;
  if (rel.includes(query)) return 400 - rel.length;

  // Compact fuzzy subsequence score rewarding contiguous and boundary hits.
  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let i = 0; i < rel.length && qi < query.length; i += 1) {
    if (rel[i] === query[qi]) {
      streak += 1;
      const boundary = i === 0 || rel[i - 1] === "/" || rel[i - 1] === "_" || rel[i - 1] === "-";
      score += 10 + streak * 4 + (boundary ? 8 : 0);
      qi += 1;
    } else {
      streak = 0;
    }
  }
  return qi === query.length ? score - rel.length * 0.1 : -1;
}

export function QuickOpenDialog({
  open,
  projectRoot,
  activeFilePath,
  onClose,
  onSelectFile,
  onJumpActiveLine,
}: QuickOpenDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [files, setFiles] = useState<ProjectFile[]>([]);
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [loading, setLoading] = useState(false);

  // Sync the native <dialog> top-layer modal state with the React prop.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (open) {
      setQuery("");
      setSelectedIndex(0);
      if (!dialog.open) {
        dialog.showModal();
      }
      inputRef.current?.focus();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Safari/WKWebView fallback for `closedby="any"` light-dismiss.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || "closedBy" in HTMLDialogElement.prototype) {
      return;
    }
    const isOutside = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };
    let pressedOutside = false;
    const onDown = (event: PointerEvent) => {
      pressedOutside = isOutside(event);
    };
    const onUp = (event: PointerEvent) => {
      if (pressedOutside && isOutside(event)) {
        dialog.close();
      }
      pressedOutside = false;
    };
    dialog.addEventListener("pointerdown", onDown);
    dialog.addEventListener("pointerup", onUp);
    return () => {
      dialog.removeEventListener("pointerdown", onDown);
      dialog.removeEventListener("pointerup", onUp);
    };
  }, []);

  // Load `.gitignore`-aware project file index each time the palette opens.
  useEffect(() => {
    if (!open || !projectRoot) {
      return;
    }

    let cancelled = false;
    setLoading(true);
    listProjectFiles(projectRoot)
      .then((list) => {
        if (!cancelled) {
          setFiles(list);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFiles([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [open, projectRoot]);

  const parsed = useMemo(() => parseQuickOpenQuery(query), [query]);

  const results = useMemo(() => {
    if (parsed.lineOnly) {
      return [];
    }
    const scored = files
      .map((file) => ({ file, score: scoreFile(file, parsed.fileQuery) }))
      .filter((item) => item.score >= 0)
      .sort((a, b) => b.score - a.score || a.file.rel_path.localeCompare(b.file.rel_path));
    return scored.slice(0, MAX_DISPLAY_RESULTS).map((item) => item.file);
  }, [files, parsed.fileQuery, parsed.lineOnly]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(
      `[data-index="${selectedIndex}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  const pick = (file: ProjectFile) => {
    const jump =
      parsed.line !== null
        ? { line: parsed.line, col: parsed.col ?? 1 }
        : undefined;
    onSelectFile(file.abs_path, file.rel_path, jump);
    dialogRef.current?.close();
  };

  const pickActiveLine = () => {
    if (parsed.line !== null && activeFilePath && onJumpActiveLine) {
      onJumpActiveLine(parsed.line, parsed.col ?? 1);
      dialogRef.current?.close();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!parsed.lineOnly) {
        setSelectedIndex((prev) =>
          results.length === 0 ? 0 : (prev + 1) % results.length,
        );
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!parsed.lineOnly) {
        setSelectedIndex((prev) =>
          results.length === 0 ? 0 : (prev - 1 + results.length) % results.length,
        );
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (parsed.lineOnly) {
        pickActiveLine();
        return;
      }
      const target = results[selectedIndex];
      if (target) {
        pick(target);
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="quick-open-dialog"
      aria-label="Quick open file"
      onClose={onClose}
      {...({ closedby: "any" } as Record<string, string>)}
    >
      <div className="quick-open-inner">
        <div className="quick-open-head">
          <input
            ref={inputRef}
            type="text"
            className="quick-open-input"
            placeholder="Open file or :line…"
            aria-label="Filter files"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            autoFocus
          />
          <button
            type="button"
            className="mini-button"
            onClick={() => dialogRef.current?.close()}
          >
            Close
          </button>
        </div>

        <div ref={listRef} className="quick-open-list" role="listbox">
          {parsed.lineOnly ? (
            activeFilePath && parsed.line !== null ? (
              <button
                type="button"
                role="option"
                aria-selected
                data-index={0}
                className="quick-open-item quick-open-item--active"
                onClick={pickActiveLine}
              >
                <span className="quick-open-name">
                  Go to line {parsed.line}
                  {parsed.col && parsed.col > 1 ? `:${parsed.col}` : ""}
                </span>
                <span className="quick-open-path">
                  {basename(activeFilePath)}
                </span>
              </button>
            ) : (
              <div className="quick-open-empty">
                Open a file first to jump to a line.
              </div>
            )
          ) : loading ? (
            <div className="quick-open-empty">Indexing project files…</div>
          ) : results.length === 0 ? (
            <div className="quick-open-empty">No matching files.</div>
          ) : (
            results.map((file, idx) => (
              <button
                key={file.abs_path}
                type="button"
                role="option"
                aria-selected={idx === selectedIndex}
                data-index={idx}
                className={
                  idx === selectedIndex
                    ? "quick-open-item quick-open-item--active"
                    : "quick-open-item"
                }
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => pick(file)}
              >
                <span className="quick-open-name">{file.name}</span>
                <span className="quick-open-path">{file.rel_path}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </dialog>
  );
}
