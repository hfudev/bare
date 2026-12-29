import { useEffect, useState } from "react";

import {
  isMacPlatform,
  type LspCallHierarchy,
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
  callHierarchy: LspCallHierarchy | null;
  jumpTarget: JumpTarget | null;
  notice: string | null;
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
  onCallHierarchy: (result: LspCallHierarchy | null, notice?: string) => void;
  onCloseCallHierarchy: () => void;
}

function relativeDisplay(root: string | null, absPath: string): string {
  if (!root) {
    return absPath;
  }
  const normalizedRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedAbs = absPath.replace(/\\/g, "/");
  if (normalizedAbs.startsWith(`${normalizedRoot}/`)) {
    return normalizedAbs.slice(normalizedRoot.length + 1);
  }
  return absPath;
}

export function EditorPanel({
  projectName,
  projectRoot,
  tabs,
  activePath,
  themes,
  selectedThemeId,
  activeTheme,
  callHierarchy,
  jumpTarget,
  notice,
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
  onCallHierarchy,
  onCloseCallHierarchy,
}: EditorPanelProps) {
  const modSymbol = isMacPlatform() ? "⌘" : "Ctrl+";
  const activeTab = tabs.find((tab) => tab.path === activePath) ?? null;
  const [hierarchyMode, setHierarchyMode] = useState<"callers" | "callees">(
    "callers",
  );

  // Default to whichever side has entries when a new call hierarchy opens.
  useEffect(() => {
    if (!callHierarchy) {
      return;
    }
    if (
      callHierarchy.callers.length === 0 &&
      callHierarchy.callees.length > 0
    ) {
      setHierarchyMode("callees");
    } else {
      setHierarchyMode("callers");
    }
  }, [callHierarchy]);

  // Allow Escape to dismiss the call hierarchy drawer cleanly.
  useEffect(() => {
    if (!callHierarchy) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onCloseCallHierarchy();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [callHierarchy, onCloseCallHierarchy]);

  const hierarchyItems = callHierarchy
    ? hierarchyMode === "callers"
      ? callHierarchy.callers
      : callHierarchy.callees
    : [];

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
              disabled={activeTab.saving}
              onClick={() => onSaveTab(activeTab.path)}
              title={`Save (${modSymbol}S)`}
            >
              {activeTab.saving ? "Saving…" : "Save"}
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
            onClick={onReloadPlugins}
            title="Reload declarative plugins from ~/.config/bare/plugins/"
          >
            ↻ Plugins
          </button>
          <button
            type="button"
            className="mini-button"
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
          activeTheme={activeTheme}
          jumpTarget={jumpTarget}
          onChange={onChangeContent}
          onSave={onSaveTab}
          onGotoLocation={onGotoLocation}
          onCallHierarchy={onCallHierarchy}
        />
      ) : (
        <div className="editor-empty">
          <div className="editor-card">
            <h1 className="brand-mark">{projectName ?? "bare"}</h1>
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
                <code>{modSymbol},</code> Settings
              </li>
              <li>
                <code>{modSymbol}1..9</code> Switch project ·{" "}
                <code>{modSymbol}Shift+1..9</code> Switch terminal
              </li>
              <li>
                <code>{modSymbol}F</code> / <code>{modSymbol}Alt+F</code> Find &amp;
                replace · <code>{modSymbol}Shift+F</code> Find in project
              </li>
              <li>
                <code>{modSymbol}P</code> Quick open ·{" "}
                <code>{modSymbol}S</code> Format &amp; save
              </li>
              <li>
                <code>F12</code> / <code>{modSymbol}Click</code> Definition ·{" "}
                <code>Shift+F12</code> Callers &amp; Callees
              </li>
            </ul>
          </div>
        </div>
      )}

      {callHierarchy ? (
        <section
          className="call-hierarchy"
          aria-label="Call hierarchy"
        >
          <div className="call-hierarchy-head">
            <div className="call-hierarchy-left">
              <span className="call-hierarchy-symbol">
                {callHierarchy.symbol.name}
              </span>
              <div className="call-hierarchy-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={hierarchyMode === "callers"}
                  className={
                    hierarchyMode === "callers"
                      ? "mini-button mini-button--accent"
                      : "mini-button"
                  }
                  onClick={() => setHierarchyMode("callers")}
                >
                  Callers ({callHierarchy.callers.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={hierarchyMode === "callees"}
                  className={
                    hierarchyMode === "callees"
                      ? "mini-button mini-button--accent"
                      : "mini-button"
                  }
                  onClick={() => setHierarchyMode("callees")}
                >
                  Callees ({callHierarchy.callees.length})
                </button>
              </div>
            </div>
            <button
              type="button"
              className="editor-tab-close"
              aria-label="Close call hierarchy"
              title="Close (Esc)"
              onClick={onCloseCallHierarchy}
            >
              ×
            </button>
          </div>
          <div className="call-hierarchy-list">
            {hierarchyItems.length === 0 ? (
              <div className="call-hierarchy-empty">
                No {hierarchyMode} found.
              </div>
            ) : (
              hierarchyItems.map((item, idx) => {
                const rel = relativeDisplay(projectRoot, item.path);
                return (
                  <button
                    key={`${item.path}:${item.line}:${item.col}:${idx}`}
                    type="button"
                    className="call-hierarchy-row"
                    onClick={() =>
                      onGotoLocation({
                        path: item.path,
                        line: item.line,
                        col: item.col,
                      })
                    }
                    title={`${item.path}:${item.line}:${item.col}`}
                  >
                    <span className="call-hierarchy-name">{item.name}</span>
                    {item.detail ? (
                      <span className="call-hierarchy-detail">
                        {item.detail}
                      </span>
                    ) : null}
                    <span className="call-hierarchy-loc">
                      {rel}:{item.line}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </section>
      ) : null}
    </main>
  );
}
