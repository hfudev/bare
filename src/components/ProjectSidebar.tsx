import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import { isMacPlatform, type ProjectInfo } from "../lib/bareApi";
import { COMMAND_EVENT, type PaneCommand } from "../lib/keymaps";
import { FileTree } from "./FileTree";
import { ProjectSearch } from "./ProjectSearch";

export type SidebarMode = "files" | "search";

interface ProjectSidebarProps {
  projects: ProjectInfo[];
  activeProjectId: string | null;
  activeProjectRoot: string | null;
  activeFilePath: string | null;
  sidebarMode: SidebarMode;
  searchFocusSeq: number;
  pathFormOpen: boolean;
  busy: boolean;
  onSelectProject: (projectId: string) => void;
  onOpenPicker: () => void;
  onTogglePathForm: (open: boolean) => void;
  onOpenPath: (path: string) => Promise<boolean>;
  onCloseProject: (projectId: string) => void;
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
  projects,
  activeProjectId,
  activeProjectRoot,
  activeFilePath,
  sidebarMode,
  searchFocusSeq,
  pathFormOpen,
  busy,
  onSelectProject,
  onOpenPicker,
  onTogglePathForm,
  onOpenPath,
  onCloseProject,
  onSidebarModeChange,
  onOpenFile,
  onPathRenamed,
  onPathDeleted,
  onOpenMatch,
}: ProjectSidebarProps) {
  const [pathDraft, setPathDraft] = useState("");
  const sidebarRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const sidebarModeRef = useRef(sidebarMode);
  sidebarModeRef.current = sidebarMode;
  const onSidebarModeChangeRef = useRef(onSidebarModeChange);
  onSidebarModeChangeRef.current = onSidebarModeChange;
  const inputId = useId();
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

        {projects.length === 0 ? (
          <div className="sidebar-empty">
            <p>No projects open.</p>
            <p className="sidebar-empty-hint">
              Click <strong>+ Open</strong> to add a project.
            </p>
          </div>
        ) : (
          <ul className="project-list">
            {projects.map((project, index) => {
              const isActive = project.id === activeProjectId;
              return (
                <li
                  key={project.id}
                  className={
                    isActive ? "project-item project-item--active" : "project-item"
                  }
                >
                  <button
                    type="button"
                    className="project-select"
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
