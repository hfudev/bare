import { useCallback, useEffect, useState } from "react";

import {
  type FileEntry,
  listDirectory,
  PREVIEW_FILES,
} from "../lib/bareApi";

interface FileTreeProps {
  projectRoot: string | null;
  activeFilePath: string | null;
  isDesktop: boolean;
  onOpenFile: (absPath: string, relPath: string) => void;
}

function previewRootEntries(): FileEntry[] {
  return PREVIEW_FILES.map((file) => ({
    name: file.rel_path,
    rel_path: file.rel_path,
    abs_path: file.abs_path,
    is_dir: false,
  }));
}

export function FileTree({
  projectRoot,
  activeFilePath,
  isDesktop,
  onOpenFile,
}: FileTreeProps) {
  const [childrenByDir, setChildrenByDir] = useState<Record<string, FileEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadDir = useCallback(
    async (root: string, relPath: string) => {
      const entries = await listDirectory(root, relPath);
      setChildrenByDir((prev) => ({ ...prev, [relPath]: entries }));
    },
    [],
  );

  // Reset tree state and load the root folder whenever the active project changes.
  useEffect(() => {
    setExpanded({});
    setError(null);
    if (!projectRoot) {
      setChildrenByDir({});
      return;
    }
    if (!isDesktop) {
      setChildrenByDir({ "": previewRootEntries() });
      return;
    }

    let cancelled = false;
    setLoading(true);
    listDirectory(projectRoot, "")
      .then((entries) => {
        if (!cancelled) {
          setChildrenByDir({ "": entries });
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setChildrenByDir({});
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
  }, [isDesktop, projectRoot]);

  const handleRefresh = useCallback(async () => {
    if (!projectRoot || !isDesktop) {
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
          next[dir] = await listDirectory(projectRoot, dir);
        }),
      );
      setChildrenByDir(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [expanded, isDesktop, projectRoot]);

  const toggleFolder = useCallback(
    (entry: FileEntry) => {
      if (!projectRoot) {
        return;
      }
      const nextOpen = !expanded[entry.rel_path];
      setExpanded((prev) => ({ ...prev, [entry.rel_path]: nextOpen }));
      if (nextOpen && isDesktop && !childrenByDir[entry.rel_path]) {
        void loadDir(projectRoot, entry.rel_path).catch((err) => {
          setError(err instanceof Error ? err.message : String(err));
        });
      }
    },
    [childrenByDir, expanded, isDesktop, loadDir, projectRoot],
  );

  const renderNodes = (relDir: string, depth: number) => {
    const nodes = childrenByDir[relDir] ?? [];
    if (nodes.length === 0) {
      return null;
    }

    return nodes.map((entry) => {
      const isExpanded = Boolean(expanded[entry.rel_path]);
      const isActive = !entry.is_dir && entry.abs_path === activeFilePath;
      return (
        <div key={entry.rel_path}>
          <button
            type="button"
            className={
              isActive ? "tree-row tree-row--active" : "tree-row"
            }
            style={{ paddingInlineStart: `${10 + depth * 14}px` }}
            onClick={() => {
              if (entry.is_dir) {
                toggleFolder(entry);
              } else {
                onOpenFile(entry.abs_path, entry.rel_path);
              }
            }}
            title={entry.rel_path}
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
          {entry.is_dir && isExpanded ? renderNodes(entry.rel_path, depth + 1) : null}
        </div>
      );
    });
  };

  if (!projectRoot) {
    return (
      <div className="explorer-empty">
        Open a project to browse files.
      </div>
    );
  }

  return (
    <div className="file-tree-wrap">
      <div className="explorer-toolbar">
        <span className="explorer-meta">
          {loading ? "Loading…" : ".gitignore aware"}
        </span>
        <button
          type="button"
          className="mini-button"
          onClick={() => void handleRefresh()}
          disabled={!isDesktop || loading}
          title="Refresh file tree"
        >
          Refresh
        </button>
      </div>
      {error ? <p className="explorer-error">{error}</p> : null}
      <div className="file-tree" role="tree" aria-label="Project files">
        {renderNodes("", 0)}
      </div>
    </div>
  );
}
