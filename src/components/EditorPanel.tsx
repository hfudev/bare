import { isMacPlatform } from "../lib/bareApi";
import { CodeMirrorEditor, type JumpTarget } from "./CodeMirrorEditor";

export interface EditorTab {
  path: string;
  name: string;
  relPath: string;
  language: string;
  content: string;
  savedContent: string;
  version: number;
  diskMtimeMs: number | null;
  diskHash: string | null;
  externalConflict: boolean;
  missingOnDisk: boolean;
  dirty: boolean;
  saving: boolean;
}

interface EditorPanelProps {
  projectName: string | null;
  projectRoot: string | null;
  tabs: EditorTab[];
  activePath: string | null;
  jumpTarget: JumpTarget | null;
  notice: string | null;
  isDesktop: boolean;
  onSelectTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onChangeContent: (path: string, nextContent: string) => void;
  onSaveTab: (path: string) => void;
  onReloadTab: (path: string) => void;
  onKeepMine: (path: string) => void;
  onOpenQuickOpen: () => void;
  onOpenSettings: () => void;
}

export function EditorPanel({
  projectName,
  projectRoot,
  tabs,
  activePath,
  jumpTarget,
  notice,
  isDesktop,
  onSelectTab,
  onCloseTab,
  onChangeContent,
  onSaveTab,
  onReloadTab,
  onKeepMine,
  onOpenQuickOpen,
  onOpenSettings,
}: EditorPanelProps) {
  const modSymbol = isMacPlatform() ? "⌘" : "Ctrl+";
  const activeTab = tabs.find((tab) => tab.path === activePath) ?? null;

  return (
    <main className="editor-pane" aria-label="Editor">
      <div className="editor-tabbar">
        <div className="editor-tabs" role="tablist" aria-label="Open files">
          {tabs.map((tab) => {
            const isActive = tab.path === activePath;
            return (
              <div
                key={tab.path}
                className={
                  isActive ? "editor-tab editor-tab--active" : "editor-tab"
                }
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className="editor-tab-select"
                  onClick={() => onSelectTab(tab.path)}
                  title={tab.path}
                >
                  {tab.externalConflict ? (
                    <span
                      className="tab-dot tab-dot--conflict"
                      title="Changed on disk"
                    />
                  ) : tab.dirty ? (
                    <span
                      className="tab-dot tab-dot--dirty"
                      title="Unsaved changes"
                    />
                  ) : null}
                  <span>{tab.name}</span>
                </button>
                <button
                  type="button"
                  className="editor-tab-close"
                  aria-label={`Close ${tab.name}`}
                  title={`Close (${modSymbol}W)`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onCloseTab(tab.path);
                  }}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>

        <div className="editor-actions">
          {notice ? (
            <span className="editor-notice" title={notice}>
              {notice}
            </span>
          ) : null}
          {activeTab ? (
            <button
              type="button"
              className={
                activeTab.dirty
                  ? "mini-button mini-button--accent"
                  : "mini-button"
              }
              disabled={!isDesktop || activeTab.saving}
              onClick={() => onSaveTab(activeTab.path)}
              title={`Save (${modSymbol}S)`}
            >
              {activeTab.saving ? "Saving…" : `Save`}
            </button>
          ) : null}
          <button
            type="button"
            className="mini-button"
            disabled={!projectRoot}
            onClick={onOpenQuickOpen}
            title={`Quick open (${modSymbol}P)`}
          >
            {modSymbol}P
          </button>
          <button
            type="button"
            className="mini-button"
            disabled={!isDesktop}
            onClick={onOpenSettings}
            title="Open ~/.config/bare/settings.json"
          >
            Settings
          </button>
        </div>
      </div>

      {activeTab?.externalConflict ? (
        <div className="conflict-banner" role="alert">
          <span>
            {activeTab.missingOnDisk
              ? "This file was removed on disk."
              : "File changed on disk while you have unsaved edits."}
          </span>
          <div className="conflict-actions">
            {!activeTab.missingOnDisk ? (
              <button
                type="button"
                className="mini-button"
                onClick={() => onReloadTab(activeTab.path)}
              >
                Reload from disk
              </button>
            ) : null}
            <button
              type="button"
              className="mini-button mini-button--accent"
              onClick={() => onKeepMine(activeTab.path)}
            >
              Keep mine
            </button>
          </div>
        </div>
      ) : null}

      {activeTab ? (
        <CodeMirrorEditor
          tabId={activeTab.path}
          openTabIds={tabs.map((tab) => tab.path)}
          filePath={activeTab.path}
          language={activeTab.language}
          content={activeTab.content}
          jumpTarget={jumpTarget}
          onChange={onChangeContent}
          onSave={onSaveTab}
        />
      ) : (
        <div className="editor-empty">
          <div className="editor-card">
            <h1 className="brand-mark">
              {projectName ?? "bare"}
            </h1>
            {projectRoot ? (
              <p className="editor-path">{projectRoot}</p>
            ) : (
              <p className="lead-copy">
                Minimalist, macOS-first code editor with persistent daemon
                terminals and declarative-only plugins.
              </p>
            )}
            <ul className="milestone-list">
              <li>
                <code>{modSymbol}P</code> Quick open file
              </li>
              <li>
                <code>{modSymbol}Shift+F</code> Search across project
              </li>
              <li>
                <code>{modSymbol}S</code> Format &amp; save
              </li>
              <li>
                <code>{modSymbol}D</code> / <code>Alt+Click</code> Multi-cursor
              </li>
            </ul>
          </div>
        </div>
      )}
    </main>
  );
}
