import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import { isMacPlatform, type ProjectInfo } from "../lib/bareApi";

interface ProjectSidebarProps {
  projects: ProjectInfo[];
  activeProjectId: string | null;
  pathFormOpen: boolean;
  isDesktop: boolean;
  busy: boolean;
  onSelectProject: (projectId: string) => void;
  onOpenPicker: () => void;
  onTogglePathForm: (open: boolean) => void;
  onOpenPath: (path: string) => Promise<void>;
  onCloseProject: (projectId: string) => void;
}

export function ProjectSidebar({
  projects,
  activeProjectId,
  pathFormOpen,
  isDesktop,
  busy,
  onSelectProject,
  onOpenPicker,
  onTogglePathForm,
  onOpenPath,
  onCloseProject,
}: ProjectSidebarProps) {
  const [pathDraft, setPathDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const modSymbol = isMacPlatform() ? "⌘" : "Ctrl+";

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
    void onOpenPath(trimmed).then(() => {
      setPathDraft("");
      onTogglePathForm(false);
    });
  };

  return (
    <aside className="sidebar" aria-label="Project Switcher">
      <div className="pane-header">
        <span className="pane-title">Projects</span>
        <div className="header-actions">
          <button
            type="button"
            className="mini-button"
            onClick={() => onTogglePathForm(!pathFormOpen)}
            title="Enter a project directory path directly"
            disabled={!isDesktop || busy}
          >
            Path
          </button>
          <button
            type="button"
            className="mini-button mini-button--accent"
            onClick={isDesktop ? onOpenPicker : () => onTogglePathForm(!pathFormOpen)}
            title={`Open project (${modSymbol}Shift+O)`}
            disabled={!isDesktop || busy}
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
              placeholder="/path/to/project"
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
            Click <strong>+ Open</strong> or press <code>{modSymbol}Shift+O</code>.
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
                  disabled={!isDesktop || busy}
                >
                  ×
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <p className="sidebar-note">
        One window, instant project switches ({modSymbol}1–9). Running shells
        stay alive inside <code>bare-server</code>.
      </p>
    </aside>
  );
}
