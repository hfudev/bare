import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import { isMacPlatform } from "../lib/bareApi";
import { COMMAND_EVENT, type PaneCommand } from "../lib/keymaps";
import type { SidebarProjectGroup } from "../lib/worktreeGroups";
import { FileTree } from "./FileTree";
import { ProjectSearch } from "./ProjectSearch";

export type SidebarMode = "files" | "search";

interface ProjectSidebarProps {
  projectGroups: SidebarProjectGroup[];
  activeProjectRoot: string | null;
  activeWorktreeBranch: string | null;
  activeFilePath: string | null;
  sidebarMode: SidebarMode;
  searchFocusSeq: number;
  pathFormOpen: boolean;
  busy: boolean;
  onSelectProject: (projectId: string) => void;
  onSelectWorktree: (worktreePath: string) => void;
  onRefreshRepoWorktrees: (repoRoot: string) => void;
  onOpenPicker: () => void;
  onTogglePathForm: (open: boolean) => void;
  onOpenPath: (path: string) => Promise<boolean>;
  onCloseProject: (projectId: string) => void;
  onCloseGroup: (group: SidebarProjectGroup) => void;
  onSidebarModeChange: (mode: SidebarMode) => void;
  onOpenFile: (absPath: string, relPath: string) => void;
  onPathRenamed?: (
    oldAbsPath: string,
    newAbsPath: string,
    newRelPath: string,
    isDir: boolean,
  ) => void;
  onPathDeleted?: (absPath: string, isDir: boolean) => void;
  onOpenMatch: (
    absPath: string,
    relPath: string,
    line: number,
    col: number,
  ) => void;
}

export function ProjectSidebar({
  projectGroups,
  activeProjectRoot,
  activeWorktreeBranch,
  activeFilePath,
  sidebarMode,
  searchFocusSeq,
  pathFormOpen,
  busy,
  onSelectProject,
  onSelectWorktree,
  onRefreshRepoWorktrees,
  onOpenPicker,
  onTogglePathForm,
  onOpenPath,
  onCloseProject,
  onCloseGroup,
  onSidebarModeChange,
  onOpenFile,
  onPathRenamed,
  onPathDeleted,
  onOpenMatch,
}: ProjectSidebarProps) {
  const [pathDraft, setPathDraft] = useState("");
  const [expandedByRepo, setExpandedByRepo] = useState<Record<string, boolean>>(
    {},
  );
  const sidebarRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const sidebarModeRef = useRef(sidebarMode);
  sidebarModeRef.current = sidebarMode;
  const onSidebarModeChangeRef = useRef(onSidebarModeChange);
  onSidebarModeChangeRef.current = onSidebarModeChange;
  const inputId = useId();
  const listIdPrefix = useId();
  const modSymbol = isMacPlatform() ? "⌘" : "Ctrl+";

  useEffect(() => {
    const sidebar = sidebarRef.current;
    if (!sidebar) {
      return;
    }
    const onLocalCommand = (event: Event) => {
      const command = (event as CustomEvent<PaneCommand>).detail;
      if (command === "prev-tab" || command === "next-tab") {
        event.preventDefault();
        const nextMode: SidebarMode =
          sidebarModeRef.current === "files" ? "search" : "files";
        onSidebarModeChangeRef.current(nextMode);
      }
    };
    sidebar.addEventListener(COMMAND_EVENT, onLocalCommand);
    return () => {
      sidebar.removeEventListener(COMMAND_EVENT, onLocalCommand);
    };
  }, []);

  useEffect(() => {
    if (pathFormOpen) {
      inputRef.current?.focus();
    }
  }, [pathFormOpen]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = pathDraft.trim();
    if (!trimmed) {
      return;
    }
    void onOpenPath(trimmed).then((ok) => {
      if (ok) {
        setPathDraft("");
        onTogglePathForm(false);
      }
    });
  };

  const toggleRepoExpanded = (repoRoot: string, currentlyExpanded: boolean) => {
    const next = !currentlyExpanded;
    setExpandedByRepo((prev) => ({ ...prev, [repoRoot]: next }));
    if (next) {
      onRefreshRepoWorktrees(repoRoot);
    }
  };

  return (
    <aside
      ref={sidebarRef}
      tabIndex={-1}
      className="sidebar"
      aria-label="Workspace Sidebar"
    >
      <div className="project-section">
        <div className="pane-header">
          <span className="pane-title">Projects</span>
          <div className="header-actions">
            <button
              type="button"
              className="mini-button"
              onClick={() => onTogglePathForm(!pathFormOpen)}
              title="Enter a project directory path directly"
              disabled={busy}
            >
              Path
            </button>
            <button
              type="button"
              className="mini-button mini-button--accent"
              onClick={onOpenPicker}
              title="Open project folder"
              disabled={busy}
            >
              + Open
            </button>
          </div>
        </div>

        {pathFormOpen ? (
          <form className="open-path-form" onSubmit={handleSubmit}>
            <label htmlFor={inputId} className="open-path-label">
              Project path
            </label>
            <div className="open-path-row">
              <input
                ref={inputRef}
                id={inputId}
                type="text"
                className="open-path-input"
                placeholder="~/path/to/project"
                value={pathDraft}
                onChange={(event) => setPathDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    onTogglePathForm(false);
                    return;
                  }
                  // Guard IME confirmation Enter (including Safari/WKWebView keyCode 229).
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
                disabled={!pathDraft.trim() || busy}
              >
                Open
              </button>
            </div>
          </form>
        ) : null}

        {projectGroups.length === 0 ? (
          <div className="sidebar-empty">
            <p>No projects open.</p>
            <p className="sidebar-empty-hint">
              Click <strong>+ Open</strong> to add a project.
            </p>
          </div>
        ) : (
          <ul className="project-list" role="list">
            {projectGroups.map((group, index) => {
              if (!group.isMultiWorktree || !group.repoRoot) {
                const project = group.primaryProject;
                return (
                  <li
                    key={group.key}
                    className={
                      group.isActive
                        ? "project-item project-item--active"
                        : "project-item"
                    }
                  >
                    <button
                      type="button"
                      className="project-select"
                      aria-current={group.isActive ? "true" : undefined}
                      onClick={() => onSelectProject(project.id)}
                      title={project.root_path}
                    >
                      <span className="project-row-top">
                        <span className="project-name">{project.name}</span>
                        <span className="project-badges">
                          <span
                            className="project-term-count"
                            title={`${project.terminal_count} terminal(s)`}
                          >
                            {project.terminal_count}
                          </span>
                          {index < 9 ? (
                            <span className="project-shortcut">
                              {modSymbol}
                              {index + 1}
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <span className="project-detail">{project.root_path}</span>
                    </button>
                    <button
                      type="button"
                      className="project-close"
                      aria-label={`Close ${project.name}`}
                      title={`Close ${project.name}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        onCloseProject(project.id);
                      }}
                      disabled={busy}
                    >
                      ×
                    </button>
                  </li>
                );
              }

              const repoRoot = group.repoRoot;
              const isExpanded = expandedByRepo[repoRoot] ?? group.isActive;
              const listId = `${listIdPrefix}-wt-${index}`;
              const activeWt = group.activeWorktree;
              const detailText = activeWt
                ? activeWt.branchLabel
                  ? `${activeWt.worktree.name} · ${activeWt.branchLabel}`
                  : activeWt.worktree.name
                : group.rootPath;

              return (
                <li key={group.key} className="project-group">
                  <div
                    className={
                      group.isActive
                        ? "project-item project-item--active"
                        : "project-item"
                    }
                  >
                    <button
                      type="button"
                      className="project-disclosure"
                      aria-expanded={isExpanded}
                      aria-controls={listId}
                      aria-label={`${isExpanded ? "Collapse" : "Expand"} ${group.name} worktrees`}
                      title={`${isExpanded ? "Collapse" : "Expand"} worktrees`}
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleRepoExpanded(repoRoot, isExpanded);
                      }}
                    >
                      <span aria-hidden="true">{isExpanded ? "▾" : "▸"}</span>
                    </button>
                    <button
                      type="button"
                      className="project-select project-select--grouped"
                      aria-current={group.isActive ? "true" : undefined}
                      onClick={() => {
                        if (group.isActive) {
                          toggleRepoExpanded(repoRoot, isExpanded);
                        } else {
                          onSelectProject(group.primaryProject.id);
                        }
                      }}
                      title={group.rootPath}
                    >
                      <span className="project-row-top">
                        <span className="project-name">{group.name}</span>
                        <span className="project-badges">
                          <span
                            className="project-wt-count"
                            title={`${group.worktrees.length} worktrees`}
                          >
                            {group.worktrees.length}wt
                          </span>
                          <span
                            className="project-term-count"
                            title={`${group.terminalCount} terminal(s)`}
                          >
                            {group.terminalCount}
                          </span>
                          {index < 9 ? (
                            <span className="project-shortcut">
                              {modSymbol}
                              {index + 1}
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <span className="project-detail">{detailText}</span>
                    </button>
                    <button
                      type="button"
                      className="project-close"
                      aria-label={`Close ${group.name} repository`}
                      title={`Close ${group.name} (${group.openProjects.length} open worktree(s))`}
                      onClick={(event) => {
                        event.stopPropagation();
                        onCloseGroup(group);
                      }}
                      disabled={busy}
                    >
                      ×
                    </button>
                  </div>

                  {isExpanded ? (
                    <ul id={listId} className="worktree-list" role="list">
                      {group.worktrees.map((entry) => {
                        const openProj = entry.openProject;
                        const canCloseSession =
                          openProj !== null && group.openProjects.length > 1;
                        const dotClass = entry.isActive
                          ? "worktree-dot worktree-dot--active"
                          : openProj !== null
                            ? "worktree-dot worktree-dot--open"
                            : "worktree-dot";
                        const tooltip = entry.branchLabel
                          ? `${entry.worktree.path} (${entry.branchLabel})`
                          : entry.worktree.path;

                        return (
                          <li
                            key={entry.worktree.path}
                            className={
                              entry.isActive
                                ? "worktree-item worktree-item--active"
                                : "worktree-item"
                            }
                          >
                            <button
                              type="button"
                              className="worktree-select"
                              aria-current={entry.isActive ? "true" : undefined}
                              title={tooltip}
                              onClick={() => onSelectWorktree(entry.worktree.path)}
                            >
                              <span className={dotClass} aria-hidden="true" />
                              <span className="worktree-name">
                                {entry.worktree.name}
                              </span>
                              {entry.branchLabel ? (
                                <span className="worktree-branch">
                                  {entry.branchLabel}
                                </span>
                              ) : null}
                              {openProj && openProj.terminal_count > 0 ? (
                                <span
                                  className="worktree-term-count"
                                  title={`${openProj.terminal_count} terminal(s)`}
                                >
                                  {openProj.terminal_count}
                                </span>
                              ) : null}
                            </button>
                            {canCloseSession ? (
                              <button
                                type="button"
                                className="worktree-close"
                                aria-label={`Close ${entry.worktree.name} session`}
                                title="Close worktree session (keeps files on disk)"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  onCloseProject(openProj.id);
                                }}
                                disabled={busy}
                              >
                                ×
                              </button>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="explorer-section">
        <div className="explorer-tabs" role="tablist" aria-label="Explorer">
          <button
            type="button"
            role="tab"
            aria-selected={sidebarMode === "files"}
            className={
              sidebarMode === "files"
                ? "explorer-tab explorer-tab--active"
                : "explorer-tab"
            }
            onClick={() => onSidebarModeChange("files")}
          >
            Files
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarMode === "search"}
            className={
              sidebarMode === "search"
                ? "explorer-tab explorer-tab--active"
                : "explorer-tab"
            }
            onClick={() => onSidebarModeChange("search")}
            title={`Search (${modSymbol}Shift+F)`}
          >
            Search
          </button>
        </div>

        <div className="explorer-body">
          {sidebarMode === "files" ? (
            <FileTree
              projectRoot={activeProjectRoot}
              activeBranchLabel={activeWorktreeBranch}
              activeFilePath={activeFilePath}
              onOpenFile={onOpenFile}
              onPathRenamed={onPathRenamed}
              onPathDeleted={onPathDeleted}
            />
          ) : (
            <ProjectSearch
              projectRoot={activeProjectRoot}
              focusSeq={searchFocusSeq}
              onOpenMatch={onOpenMatch}
            />
          )}
        </div>
      </div>
    </aside>
  );
}
