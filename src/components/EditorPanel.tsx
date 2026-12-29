import {
  type GrammarPlugin,
  isMacPlatform,
  type LspDiagnostic,
  type LspLocation,
  type ThemePlugin,
} from "../lib/bareApi";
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
  themes: ThemePlugin[];
  selectedThemeId: string | null;
  activeTheme: ThemePlugin | null;
  grammarPlugin: GrammarPlugin | null;
  diagnostics: LspDiagnostic[];
  focusTrigger?: number;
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
  onSelectTheme: (themeId: string | null) => void;
  onReloadPlugins: () => void;
  onGotoLocation: (location: LspLocation) => void;
}

export function EditorPanel({
  projectName,
  projectRoot,
  tabs,
  activePath,
  themes,
  selectedThemeId,
  activeTheme,
  grammarPlugin,
  diagnostics,
  focusTrigger = 0,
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
  onSelectTheme,
  onReloadPlugins,
  onGotoLocation,
}: EditorPanelProps) {
  const modSymbol = isMacPlatform() ? "⌘" : "Ctrl+";
  const activeTab = tabs.find((tab) => tab.path === activePath) ?? null;
  const errorCount = diagnostics.filter((d) => d.severity === 1).length;
  const warnCount = diagnostics.filter((d) => d.severity === 2).length;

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
          {activeTab && (errorCount > 0 || warnCount > 0) ? (
            <span
              className="diag-badge"
              title={`${errorCount} error(s), ${warnCount} warning(s)`}
            >
              {errorCount > 0 ? (
                <span className="diag-err">{errorCount}E</span>
              ) : null}
              {warnCount > 0 ? (
                <span className="diag-warn">{warnCount}W</span>
              ) : null}
            </span>
          ) : null}
          {themes.length > 0 ? (
            <select
              className="theme-select"
              aria-label="Color theme"
              value={selectedThemeId ?? ""}
              onChange={(event) =>
                onSelectTheme(event.target.value || null)
              }
            >
              <option value="">System</option>
              {themes.map((theme) => (
                <option key={theme.id} value={theme.id}>
                  {theme.name}
                </option>
              ))}
            </select>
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
            onClick={onReloadPlugins}
            title="Reload declarative plugins from ~/.config/bare/plugins/"
          >
            ↻ Plugins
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
          projectRoot={projectRoot}
          isDesktop={isDesktop}
          activeTheme={activeTheme}
          grammarPlugin={grammarPlugin}
          diagnostics={diagnostics}
          focusTrigger={focusTrigger}
          jumpTarget={jumpTarget}
          onChange={onChangeContent}
          onSave={onSaveTab}
          onGotoLocation={onGotoLocation}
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
                <code>{modSymbol}S</code> Format &amp; save (user &gt; plugin &gt; LSP)
              </li>
              <li>
                <code>F12</code> / <code>{modSymbol}Click</code> Go to definition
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
