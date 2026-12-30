import { type MutableRefObject, useEffect, useRef, useState } from "react";

import {
  basename,
  isMacPlatform,
  type LspCallHierarchy,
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
  dirty: boolean;
  saving: boolean;
}

export type LspPanelState =
  | { kind: "call-hierarchy"; data: LspCallHierarchy }
  | {
      kind: "locations";
      title: string;
      symbol: string;
      locations: LspLocation[];
    };

interface EditorPanelProps {
  projectName: string | null;
  projectRoot: string | null;
  tabs: EditorTab[];
  activePath: string | null;
  themes: ThemePlugin[];
  selectedThemeId: string | null;
  activeTheme: ThemePlugin | null;
  wordWrap: boolean;
  onToggleWordWrap: () => void;
  diagnostics: LspDiagnostic[];
  lspPanel: LspPanelState | null;
  jumpTarget: JumpTarget | null;
  currentCursorRef: MutableRefObject<LspLocation | null>;
  notice: string | null;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  terminalOpen: boolean;
  onToggleTerminal: () => void;
  onSelectTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onCloseOtherTabs: (path: string) => void;
  onCloseSavedTabs: () => void;
  onChangeContent: (path: string, nextContent: string) => void;
  onSaveTab: (path: string) => void;
  onSelectTheme: (themeId: string | null) => void;
  onOpenPlugins: () => void;
  onGotoLocation: (location: LspLocation) => void;
  onShowLocations: (
    title: string,
    symbol: string,
    locations: LspLocation[],
    emptyNotice: string,
  ) => void;
  onCallHierarchy: (result: LspCallHierarchy | null, notice?: string) => void;
  onCloseLspPanel: () => void;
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
  wordWrap,
  onToggleWordWrap,
  diagnostics,
  lspPanel,
  jumpTarget,
  currentCursorRef,
  notice,
  sidebarOpen,
  onToggleSidebar,
  terminalOpen,
  onToggleTerminal,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseSavedTabs,
  onChangeContent,
  onSaveTab,
  onSelectTheme,
  onOpenPlugins,
  onGotoLocation,
  onShowLocations,
  onCallHierarchy,
  onCloseLspPanel,
}: EditorPanelProps) {
  const modSymbol = isMacPlatform() ? "⌘" : "Ctrl+";
  const activeTab = tabs.find((tab) => tab.path === activePath) ?? null;
  const [hierarchyMode, setHierarchyMode] = useState<"callers" | "callees">(
    "callers",
  );
  const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({
    line: 1,
    col: 1,
  });
  const [tabMenu, setTabMenu] = useState<{
    x: number;
    y: number;
    tab: EditorTab;
  } | null>(null);
  const tabMenuRef = useRef<HTMLDivElement>(null);
  const callHierarchy =
    lspPanel?.kind === "call-hierarchy" ? lspPanel.data : null;

  useEffect(() => {
    if (!tabMenu) {
      return;
    }
    const close = () => setTabMenu(null);
    const onPointerDown = (event: PointerEvent) => {
      if (
        tabMenuRef.current &&
        event.target instanceof Node &&
        tabMenuRef.current.contains(event.target)
      ) {
        return;
      }
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", close);
    };
  }, [tabMenu]);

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

  // Allow Escape to dismiss the bottom LSP drawer cleanly.
  useEffect(() => {
    if (!lspPanel) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onCloseLspPanel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lspPanel, onCloseLspPanel]);

  const hierarchyItems = callHierarchy
    ? hierarchyMode === "callers"
      ? callHierarchy.callers
      : callHierarchy.callees
    : [];

  return (
    <main className="editor-pane" aria-label="Editor">
      <div className="editor-tabbar">
        <div className="editor-tabs" role="tablist" aria-label="Open files">
          <button
            type="button"
            className={
              sidebarOpen ? "mini-button mini-button--accent" : "mini-button"
            }
            aria-pressed={sidebarOpen}
            onClick={onToggleSidebar}
            title="Toggle sidebar"
          >
            Sidebar
          </button>
          {tabs.map((tab) => {
            const isActive = tab.path === activePath;
            return (
              <div
                key={tab.path}
                className={
                  isActive ? "editor-tab editor-tab--active" : "editor-tab"
                }
                onContextMenu={(event) => {
                  event.preventDefault();
                  const x = Math.max(
                    8,
                    Math.min(event.clientX, window.innerWidth - 208),
                  );
                  const y = Math.max(
                    8,
                    Math.min(event.clientY, window.innerHeight - 160),
                  );
                  setTabMenu({ x, y, tab });
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className="editor-tab-select"
                  onClick={() => onSelectTab(tab.path)}
                  title={tab.path}
                >
                  {tab.dirty ? (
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
            <span
              className="pane-badge"
              title={`Line ${cursorPos.line}, Column ${cursorPos.col} (${activeTab.language})`}
            >
              Ln {cursorPos.line}, Col {cursorPos.col} · {activeTab.language}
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
          <button
            type="button"
            className={
              terminalOpen ? "mini-button mini-button--accent" : "mini-button"
            }
            aria-pressed={terminalOpen}
            onClick={onToggleTerminal}
            title={
              isMacPlatform()
                ? "Toggle terminal (⌃⇧~)"
                : "Toggle terminal (Ctrl+Shift+~)"
            }
          >
            Terminal
          </button>
          <button
            type="button"
            className="mini-button"
            onClick={onOpenPlugins}
            title="Install, download, or reload declarative plugins"
          >
            Plugins
          </button>
        </div>
      </div>

      {activeTab ? (
        <CodeMirrorEditor
          tabId={activeTab.path}
          openTabIds={tabs.map((tab) => tab.path)}
          filePath={activeTab.path}
          language={activeTab.language}
          content={activeTab.content}
          projectRoot={projectRoot}
          activeTheme={activeTheme}
          wordWrap={wordWrap}
          diagnostics={diagnostics}
          jumpTarget={jumpTarget}
          currentCursorRef={currentCursorRef}
          onCursorPosChange={setCursorPos}
          onToggleWordWrap={onToggleWordWrap}
          onChange={onChangeContent}
          onSave={onSaveTab}
          onGotoLocation={onGotoLocation}
          onShowLocations={onShowLocations}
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
                <code>{modSymbol}1..9</code> / <code>{modSymbol}↑↓</code> Switch
                project · <code>{modSymbol}Shift+1..9</code> Switch terminal
              </li>
              <li>
                <code>Ctrl+Shift+~</code> Toggle terminal ·{" "}
                <code>{modSymbol}T</code> New terminal (when focused)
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
                <code>{modSymbol}Alt+←/→</code> Switch tab ·{" "}
                <code>{modSymbol}Shift+T</code> Reopen closed tab
              </li>
              <li>
                <code>{modSymbol}B</code> / <code>{modSymbol}Click</code>{" "}
                Definition · <code>{modSymbol}Shift+B</code> Implementation
              </li>
              <li>
                <code>{modSymbol}[</code> / <code>{modSymbol}]</code> Back /
                Forward · Right-click for References &amp; Call Hierarchy
              </li>
            </ul>
          </div>
        </div>
      )}

      {lspPanel?.kind === "call-hierarchy" && callHierarchy ? (
        <section className="call-hierarchy" aria-label="Call hierarchy">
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
              onClick={onCloseLspPanel}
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
      ) : lspPanel?.kind === "locations" ? (
        <section className="call-hierarchy" aria-label={lspPanel.title}>
          <div className="call-hierarchy-head">
            <div className="call-hierarchy-left">
              <span className="call-hierarchy-symbol">
                {lspPanel.title} · {lspPanel.symbol} ({lspPanel.locations.length})
              </span>
            </div>
            <button
              type="button"
              className="editor-tab-close"
              aria-label={`Close ${lspPanel.title}`}
              title="Close (Esc)"
              onClick={onCloseLspPanel}
            >
              ×
            </button>
          </div>
          <div className="call-hierarchy-list">
            {lspPanel.locations.length === 0 ? (
              <div className="call-hierarchy-empty">No locations found.</div>
            ) : (
              lspPanel.locations.map((item, idx) => {
                const rel = relativeDisplay(projectRoot, item.path);
                return (
                  <button
                    key={`${item.path}:${item.line}:${item.col}:${idx}`}
                    type="button"
                    className="call-hierarchy-row"
                    onClick={() => onGotoLocation(item)}
                    title={`${item.path}:${item.line}:${item.col}`}
                  >
                    <span className="call-hierarchy-name">
                      {basename(item.path)}
                    </span>
                    <span className="call-hierarchy-loc">
                      {rel}:{item.line}:{item.col}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </section>
      ) : null}

      {tabMenu ? (
        <div
          ref={tabMenuRef}
          className="editor-context-menu"
          role="menu"
          style={{ left: `${tabMenu.x}px`, top: `${tabMenu.y}px` }}
        >
          <button
            type="button"
            role="menuitem"
            className="editor-context-item"
            onClick={() => {
              const targetPath = tabMenu.tab.path;
              setTabMenu(null);
              onCloseTab(targetPath);
            }}
          >
            <span>Close</span>
            <span className="editor-context-shortcut">{modSymbol}W</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="editor-context-item"
            disabled={tabs.length <= 1}
            onClick={() => {
              const targetPath = tabMenu.tab.path;
              setTabMenu(null);
              onCloseOtherTabs(targetPath);
            }}
          >
            <span>Close Others</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="editor-context-item"
            disabled={!tabs.some((tab) => !tab.dirty)}
            onClick={() => {
              setTabMenu(null);
              onCloseSavedTabs();
            }}
          >
            <span>Close Saved</span>
          </button>
          <div className="editor-context-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="editor-context-item"
            onClick={() => {
              const rel = tabMenu.tab.relPath;
              setTabMenu(null);
              if (navigator.clipboard?.writeText) {
                void navigator.clipboard.writeText(rel).catch(() => {});
              }
            }}
          >
            <span>Copy Relative Path</span>
          </button>
        </div>
      ) : null}
    </main>
  );
}
