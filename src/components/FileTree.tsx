import {
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  basename,
  createDirectory,
  createFile,
  deletePath,
  errorMessage,
  type FileEntry,
  listDirectory,
  renamePath,
} from "../lib/bareApi";
import { copyToClipboard, useDismissMenu } from "../lib/hooks";

interface FileTreeProps {
  projectRoot: string | null;
  activeBranchLabel?: string | null;
  activeFilePath: string | null;
  onOpenFile: (absPath: string, relPath: string) => void;
  onPathRenamed?: (
    oldAbsPath: string,
    newAbsPath: string,
    newRelPath: string,
    isDir: boolean,
  ) => void;
  onPathDeleted?: (absPath: string, isDir: boolean) => void;
}

interface CachedTreeState {
  childrenByDir: Record<string, FileEntry[]>;
  expanded: Record<string, boolean>;
  focusedPath: string | null;
}

const MAX_TREE_CACHE = 30;

interface TreeContextMenu {
  x: number;
  y: number;
  entry: FileEntry | null;
}

interface TreeInlineAction {
  kind: "new-file" | "new-folder" | "rename";
  parentRel: string;
  target?: FileEntry;
}

interface VisibleNode {
  entry: FileEntry;
  depth: number;
  isIgnored: boolean;
  parentRel: string;
}

function parentDirOf(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx < 0 ? "" : relPath.slice(0, idx);
}

export function FileTree({
  projectRoot,
  activeBranchLabel = null,
  activeFilePath,
  onOpenFile,
  onPathRenamed,
  onPathDeleted,
}: FileTreeProps) {
  const treeRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const cacheRef = useRef<Map<string, CachedTreeState>>(new Map());
  const cacheRootRef = useRef<string | null>(null);
  const [childrenByDir, setChildrenByDir] = useState<Record<string, FileEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<TreeContextMenu | null>(null);
  const [inlineAction, setInlineAction] = useState<TreeInlineAction | null>(null);
  const [inlineDraft, setInlineDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const loadDir = useCallback(
    async (root: string, relPath: string) => {
      const entries = await listDirectory(root, relPath);
      setChildrenByDir((prev) => ({ ...prev, [relPath]: entries }));
    },
    [],
  );

  // Restore cached tree state immediately on worktree switch and refresh open folders in background.
  useLayoutEffect(() => {
    cacheRootRef.current = projectRoot;
    setContextMenu(null);
    setInlineAction(null);
    setError(null);
    if (!projectRoot) {
      setChildrenByDir({});
      setExpanded({});
      setFocusedPath(null);
      setLoading(false);
      return;
    }

    const cached = cacheRef.current.get(projectRoot);
    if (cached) {
      // Bump LRU position on hit.
      cacheRef.current.delete(projectRoot);
      cacheRef.current.set(projectRoot, cached);
      setChildrenByDir(cached.childrenByDir);
      setExpanded(cached.expanded);
      setFocusedPath(cached.focusedPath);
      setLoading(false);
    } else {
      setChildrenByDir({});
      setExpanded({});
      setFocusedPath(null);
      setLoading(true);
    }

    let cancelled = false;
    const dirsToRefresh = cached
      ? ["", ...Object.keys(cached.expanded).filter((dir) => cached.expanded[dir])]
      : [""];

    void Promise.all(
      dirsToRefresh.map(async (dir) => {
        const entries = await listDirectory(projectRoot, dir);
        return [dir, entries] as const;
      }),
    )
      .then((results) => {
        if (cancelled) {
          return;
        }
        const refreshed: Record<string, FileEntry[]> = {};
        for (const [dir, entries] of results) {
          refreshed[dir] = entries;
        }
        setChildrenByDir((prev) => (cached ? { ...prev, ...refreshed } : refreshed));
      })
      .catch((err) => {
        if (!cancelled) {
          if (cached) {
            // Re-fetch individual directories so one removed subfolder doesn't blank the cache.
            void Promise.allSettled(
              dirsToRefresh.map(async (dir) => {
                const entries = await listDirectory(projectRoot, dir);
                return [dir, entries] as const;
              }),
            ).then((settled) => {
              if (cancelled) {
                return;
              }
              const refreshed: Record<string, FileEntry[]> = {};
              for (const result of settled) {
                if (result.status === "fulfilled") {
                  refreshed[result.value[0]] = result.value[1];
                }
              }
              if (Object.keys(refreshed).length > 0) {
                setChildrenByDir(refreshed);
              }
            });
          } else {
            setError(errorMessage(err));
            setChildrenByDir({});
          }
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
  }, [projectRoot]);

  // Persist per-root tree state only when it belongs to the currently active root.
  useEffect(() => {
    if (!projectRoot || cacheRootRef.current !== projectRoot) {
      return;
    }
    const cache = cacheRef.current;
    cache.delete(projectRoot);
    cache.set(projectRoot, { childrenByDir, expanded, focusedPath });
    if (cache.size > MAX_TREE_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) {
        cache.delete(oldest);
      }
    }
  }, [childrenByDir, expanded, focusedPath, projectRoot]);

  useEffect(() => {
    if (inlineAction) {
      window.requestAnimationFrame(() => {
        inlineInputRef.current?.focus();
        inlineInputRef.current?.select();
      });
    }
  }, [inlineAction]);

  useDismissMenu(Boolean(contextMenu), menuRef, () => setContextMenu(null), true);

  const handleRefresh = useCallback(async () => {
    if (!projectRoot) {
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const openDirs = [
        "",
        ...Object.keys(expanded).filter((dir) => expanded[dir]),
      ];
      const next: Record<string, FileEntry[]> = {};
      await Promise.all(
        openDirs.map(async (dir) => {
          try {
            next[dir] = await listDirectory(projectRoot, dir);
          } catch {
            // Skip directories removed outside the editor.
          }
        }),
      );
      setChildrenByDir(next);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [expanded, projectRoot]);

  const toggleFolder = useCallback(
    (entry: FileEntry) => {
      if (!projectRoot) {
        return;
      }
      const nextOpen = !expanded[entry.rel_path];
      setExpanded((prev) => ({ ...prev, [entry.rel_path]: nextOpen }));
      if (nextOpen && !childrenByDir[entry.rel_path]) {
        void loadDir(projectRoot, entry.rel_path).catch((err) => {
          setError(errorMessage(err));
        });
      }
    },
    [childrenByDir, expanded, loadDir, projectRoot],
  );

  const visibleNodes = useMemo<VisibleNode[]>(() => {
    const out: VisibleNode[] = [];
    const walk = (relDir: string, depth: number, parentIgnored: boolean) => {
      const nodes = childrenByDir[relDir] ?? [];
      for (const entry of nodes) {
        const isIgnored = Boolean(entry.ignored || parentIgnored);
        out.push({ entry, depth, isIgnored, parentRel: relDir });
        if (entry.is_dir && expanded[entry.rel_path]) {
          walk(entry.rel_path, depth + 1, isIgnored);
        }
      }
    };
    walk("", 0, false);
    return out;
  }, [childrenByDir, expanded]);

  useEffect(() => {
    if (!focusedPath) {
      return;
    }
    const el = treeRef.current?.querySelector<HTMLElement>(
      `[data-rel-path="${CSS.escape(focusedPath)}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [focusedPath]);

  const openContextMenu = (
    event: MouseEvent<HTMLElement>,
    entry: FileEntry | null,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const menuWidth = 196;
    const menuHeight = entry ? 176 : 78;
    const x = Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8));
    const y = Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8));
    if (entry) {
      setFocusedPath(entry.rel_path);
    }
    setContextMenu({ x, y, entry });
  };

  const startInlineAction = (
    kind: TreeInlineAction["kind"],
    target: FileEntry | null,
  ) => {
    setContextMenu(null);
    setError(null);
    if (kind === "rename" && target) {
      setInlineAction({
        kind,
        parentRel: parentDirOf(target.rel_path),
        target,
      });
      setInlineDraft(target.name);
      return;
    }
    const parentRel = target
      ? target.is_dir
        ? target.rel_path
        : parentDirOf(target.rel_path)
      : "";
    setInlineAction({ kind, parentRel, target: target ?? undefined });
    setInlineDraft("");
  };

  const expandAncestors = useCallback(
    async (root: string, relPath: string) => {
      const parts = relPath.split("/").filter(Boolean);
      const ancestors: string[] = [""];
      let cursor = "";
      for (let i = 0; i < parts.length - 1; i += 1) {
        cursor = cursor ? `${cursor}/${parts[i]}` : parts[i];
        ancestors.push(cursor);
      }
      setExpanded((prev) => {
        const next = { ...prev };
        for (const dir of ancestors) {
          if (dir) {
            next[dir] = true;
          }
        }
        return next;
      });
      await Promise.all(ancestors.map((dir) => loadDir(root, dir)));
    },
    [loadDir],
  );

  const handleInlineSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!projectRoot || !inlineAction || submitting) {
      return;
    }
    const name = inlineDraft.trim().replace(/^\/+/, "");
    if (!name) {
      return;
    }
    const targetRel = inlineAction.parentRel
      ? `${inlineAction.parentRel}/${name}`
      : name;

    setSubmitting(true);
    setError(null);
    try {
      if (inlineAction.kind === "new-file") {
        const created = await createFile(projectRoot, targetRel);
        await expandAncestors(projectRoot, created.rel_path);
        setFocusedPath(created.rel_path);
        onOpenFile(created.abs_path, created.rel_path);
      } else if (inlineAction.kind === "new-folder") {
        const created = await createDirectory(projectRoot, targetRel);
        await expandAncestors(projectRoot, created.rel_path);
        setExpanded((prev) => ({ ...prev, [created.rel_path]: true }));
        setFocusedPath(created.rel_path);
        await loadDir(projectRoot, created.rel_path);
        window.requestAnimationFrame(() =>
          treeRef.current?.focus({ preventScroll: true }),
        );
      } else if (inlineAction.kind === "rename" && inlineAction.target) {
        const oldEntry = inlineAction.target;
        const renamed = await renamePath(projectRoot, oldEntry.rel_path, targetRel);
        if (oldEntry.is_dir) {
          setExpanded((prev) => {
            const next: Record<string, boolean> = {};
            for (const [k, v] of Object.entries(prev)) {
              if (k === oldEntry.rel_path) {
                next[renamed.rel_path] = v;
              } else if (k.startsWith(`${oldEntry.rel_path}/`)) {
                next[`${renamed.rel_path}${k.slice(oldEntry.rel_path.length)}`] = v;
              } else {
                next[k] = v;
              }
            }
            return next;
          });
        }
        await expandAncestors(projectRoot, renamed.rel_path);
        await loadDir(projectRoot, inlineAction.parentRel);
        setFocusedPath(renamed.rel_path);
        onPathRenamed?.(
          oldEntry.abs_path,
          renamed.abs_path,
          renamed.rel_path,
          oldEntry.is_dir,
        );
        window.requestAnimationFrame(() =>
          treeRef.current?.focus({ preventScroll: true }),
        );
      }
      setInlineAction(null);
      setInlineDraft("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteEntry = async (entry: FileEntry) => {
    setContextMenu(null);
    if (!projectRoot) {
      return;
    }
    const kindLabel = entry.is_dir ? "folder" : "file";
    const confirmed = window.confirm(
      `Delete ${kindLabel} "${entry.rel_path}"? This cannot be undone.`,
    );
    if (!confirmed) {
      return;
    }
    setError(null);
    try {
      await deletePath(projectRoot, entry.rel_path);
      if (entry.is_dir) {
        setExpanded((prev) => {
          const next = { ...prev };
          for (const key of Object.keys(next)) {
            if (key === entry.rel_path || key.startsWith(`${entry.rel_path}/`)) {
              delete next[key];
            }
          }
          return next;
        });
      }
      await loadDir(projectRoot, parentDirOf(entry.rel_path));
      if (focusedPath === entry.rel_path) {
        setFocusedPath(null);
      }
      onPathDeleted?.(entry.abs_path, entry.is_dir);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handleTreeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement
    ) {
      return;
    }
    if (visibleNodes.length === 0) {
      return;
    }

    const currentIndex = visibleNodes.findIndex(
      (node) => node.entry.rel_path === focusedPath,
    );
    const current = currentIndex >= 0 ? visibleNodes[currentIndex] : null;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      const nextIdx =
        currentIndex < 0 ? 0 : Math.min(visibleNodes.length - 1, currentIndex + 1);
      setFocusedPath(visibleNodes[nextIdx].entry.rel_path);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const nextIdx =
        currentIndex < 0 ? visibleNodes.length - 1 : Math.max(0, currentIndex - 1);
      setFocusedPath(visibleNodes[nextIdx].entry.rel_path);
    } else if (event.key === "ArrowRight" && current) {
      if (current.entry.is_dir) {
        event.preventDefault();
        if (!expanded[current.entry.rel_path]) {
          toggleFolder(current.entry);
        } else if (
          currentIndex + 1 < visibleNodes.length &&
          visibleNodes[currentIndex + 1].parentRel === current.entry.rel_path
        ) {
          setFocusedPath(visibleNodes[currentIndex + 1].entry.rel_path);
        }
      }
    } else if (event.key === "ArrowLeft" && current) {
      event.preventDefault();
      if (current.entry.is_dir && expanded[current.entry.rel_path]) {
        toggleFolder(current.entry);
      } else if (current.parentRel) {
        setFocusedPath(current.parentRel);
      }
    } else if (event.key === "Enter" && current) {
      event.preventDefault();
      if (current.entry.is_dir) {
        toggleFolder(current.entry);
      } else {
        onOpenFile(current.entry.abs_path, current.entry.rel_path);
      }
    }
  };

  if (!projectRoot) {
    return (
      <div className="explorer-empty">
        Open a project to browse files.
      </div>
    );
  }

  const inlineLabel =
    inlineAction?.kind === "new-file"
      ? inlineAction.parentRel
        ? `New file in ${inlineAction.parentRel}/`
        : "New file"
      : inlineAction?.kind === "new-folder"
        ? inlineAction.parentRel
          ? `New folder in ${inlineAction.parentRel}/`
          : "New folder"
        : inlineAction?.target
          ? `Rename ${inlineAction.target.name}`
          : "";

  return (
    <div className="file-tree-wrap">
      <div className="explorer-toolbar">
        <span className="explorer-meta" title={projectRoot}>
          {loading
            ? "Loading…"
            : activeBranchLabel
              ? `${basename(projectRoot)} · ${activeBranchLabel}`
              : basename(projectRoot)}
        </span>
        <div className="header-actions">
          <button
            type="button"
            className="mini-button"
            onClick={() => startInlineAction("new-file", null)}
            title="New file"
          >
            +F
          </button>
          <button
            type="button"
            className="mini-button"
            onClick={() => startInlineAction("new-folder", null)}
            title="New folder"
          >
            +D
          </button>
          <button
            type="button"
            className="mini-button"
            onClick={() => void handleRefresh()}
            disabled={loading}
            title="Refresh file tree"
          >
            ↻
          </button>
        </div>
      </div>

      {inlineAction ? (
        <form className="tree-inline-form" onSubmit={(e) => void handleInlineSubmit(e)}>
          <span className="open-path-label">{inlineLabel}</span>
          <div className="open-path-row">
            <input
              ref={inlineInputRef}
              type="text"
              className="open-path-input"
              value={inlineDraft}
              placeholder={
                inlineAction.kind === "new-folder" ? "folder-name" : "file.ts"
              }
              disabled={submitting}
              onChange={(event) => setInlineDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setInlineAction(null);
                  window.requestAnimationFrame(() =>
                    treeRef.current?.focus({ preventScroll: true }),
                  );
                  return;
                }
                if (
                  event.key === "Enter" &&
                  (event.nativeEvent.isComposing || event.keyCode === 229)
                ) {
                  event.preventDefault();
                }
              }}
            />
            <button
              type="submit"
              className="mini-button mini-button--accent"
              disabled={!inlineDraft.trim() || submitting}
            >
              OK
            </button>
          </div>
        </form>
      ) : null}

      {error ? <p className="explorer-error">{error}</p> : null}

      <div
        ref={treeRef}
        className="file-tree"
        role="tree"
        tabIndex={0}
        aria-label="Project files"
        onKeyDown={handleTreeKeyDown}
        onContextMenu={(event) => openContextMenu(event, null)}
      >
        {visibleNodes.map(({ entry, depth, isIgnored }) => {
          const isExpanded = Boolean(expanded[entry.rel_path]);
          const isActive = !entry.is_dir && entry.abs_path === activeFilePath;
          const isFocused = entry.rel_path === focusedPath;
          const rowClasses = ["tree-row"];
          if (isActive) rowClasses.push("tree-row--active");
          if (isFocused) rowClasses.push("tree-row--focused");
          if (isIgnored) rowClasses.push("tree-row--ignored");
          return (
            <button
              key={entry.rel_path}
              type="button"
              role="treeitem"
              aria-expanded={entry.is_dir ? isExpanded : undefined}
              data-rel-path={entry.rel_path}
              className={rowClasses.join(" ")}
              style={{ paddingInlineStart: `${10 + depth * 14}px` }}
              onClick={() => {
                setFocusedPath(entry.rel_path);
                treeRef.current?.focus({ preventScroll: true });
                if (entry.is_dir) {
                  toggleFolder(entry);
                } else {
                  onOpenFile(entry.abs_path, entry.rel_path);
                }
              }}
              onContextMenu={(event) => openContextMenu(event, entry)}
              title={isIgnored ? `${entry.rel_path} (ignored)` : entry.rel_path}
            >
              <span className="tree-chevron" aria-hidden="true">
                {entry.is_dir ? (isExpanded ? "▾" : "▸") : ""}
              </span>
              <span
                className={entry.is_dir ? "tree-name tree-name--dir" : "tree-name"}
              >
                {entry.name}
              </span>
            </button>
          );
        })}
      </div>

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
            onClick={() => startInlineAction("new-file", contextMenu.entry)}
          >
            <span>New File…</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="editor-context-item"
            onClick={() => startInlineAction("new-folder", contextMenu.entry)}
          >
            <span>New Folder…</span>
          </button>
          {contextMenu.entry ? (
            <>
              <div className="editor-context-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="editor-context-item"
                onClick={() => startInlineAction("rename", contextMenu.entry)}
              >
                <span>Rename…</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="editor-context-item"
                onClick={() => void handleDeleteEntry(contextMenu.entry!)}
              >
                <span>Delete…</span>
              </button>
              <div className="editor-context-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="editor-context-item"
                onClick={() => {
                  const rel = contextMenu.entry!.rel_path;
                  setContextMenu(null);
                  copyToClipboard(rel);
                }}
              >
                <span>Copy Relative Path</span>
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
