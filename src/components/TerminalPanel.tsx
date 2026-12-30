import { useEffect, useRef } from "react";

import {
  basename,
  isMacPlatform,
  type TerminalInfo,
  type TerminalSnapshot,
} from "../lib/bareApi";
import {
  COMMAND_EVENT,
  dispatchGlobalCommand,
  type PaneCommand,
} from "../lib/keymaps";
import { TerminalView } from "./TerminalView";

interface TerminalPanelProps {
  projectName: string | null;
  terminals: TerminalInfo[];
  activeTerminalId: string | null;
  snapshot: TerminalSnapshot | null;
  scrollOffset: number;
  loading?: boolean;
  fontSize?: number;
  themeAppearance?: string | null;
  onSelectTerminal: (terminalId: string) => void;
  onCreateTerminal: () => void;
  onKillTerminal: (terminalId: string) => void;
  onRestartTerminal?: (terminalId: string, cwd: string) => void;
  onClearTerminal?: () => void;
  onOpenFileLink?: (
    rawPath: string,
    line: number | null,
    col: number | null,
    cwd: string,
  ) => void;
  onInput: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  onScrollChange: (offset: number) => void;
}

export function TerminalPanel({
  projectName,
  terminals,
  activeTerminalId,
  snapshot,
  scrollOffset,
  loading = false,
  fontSize,
  themeAppearance = null,
  onSelectTerminal,
  onCreateTerminal,
  onKillTerminal,
  onRestartTerminal,
  onClearTerminal,
  onOpenFileLink,
  onInput,
  onResize,
  onScrollChange,
}: TerminalPanelProps) {
  const panelRef = useRef<HTMLElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const onCreateTerminalRef = useRef(onCreateTerminal);
  onCreateTerminalRef.current = onCreateTerminal;
  const onSelectTerminalRef = useRef(onSelectTerminal);
  onSelectTerminalRef.current = onSelectTerminal;
  const onKillTerminalRef = useRef(onKillTerminal);
  onKillTerminalRef.current = onKillTerminal;
  const terminalsRef = useRef(terminals);
  terminalsRef.current = terminals;
  const activeTerminalIdRef = useRef(activeTerminalId);
  activeTerminalIdRef.current = activeTerminalId;
  const hasProjectRef = useRef(Boolean(projectName));
  hasProjectRef.current = Boolean(projectName);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) {
      return;
    }

    const onLocalCommand = (event: Event) => {
      const command = (event as CustomEvent<PaneCommand>).detail;
      if (command === "new-terminal") {
        event.preventDefault();
        if (hasProjectRef.current) {
          onCreateTerminalRef.current();
        }
        return;
      }
      if (command === "close-terminal") {
        event.preventDefault();
        const activeId = activeTerminalIdRef.current;
        if (activeId) {
          onKillTerminalRef.current(activeId);
        }
        return;
      }
      if (command === "prev-tab" || command === "next-tab") {
        event.preventDefault();
        const list = terminalsRef.current;
        if (list.length <= 1) {
          return;
        }
        const currentIdx = list.findIndex(
          (item) => item.id === activeTerminalIdRef.current,
        );
        const delta = command === "prev-tab" ? -1 : 1;
        const nextIdx =
          currentIdx < 0 ? 0 : (currentIdx + delta + list.length) % list.length;
        onSelectTerminalRef.current(list[nextIdx].id);
        dispatchGlobalCommand("focus-terminal");
      }
    };

    panel.addEventListener(COMMAND_EVENT, onLocalCommand);
    return () => {
      panel.removeEventListener(COMMAND_EVENT, onLocalCommand);
    };
  }, []);

  useEffect(() => {
    tabsRef.current
      ?.querySelector<HTMLElement>(".terminal-tab--active")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTerminalId]);

  const activeMeta = terminals.find((t) => t.id === activeTerminalId) ?? null;
  const activeSnapshot =
    snapshot && activeTerminalId && snapshot.terminal_id === activeTerminalId
      ? snapshot
      : null;
  const alive = activeSnapshot?.alive ?? activeMeta?.alive ?? false;
  const exitCode = activeSnapshot?.exit_code ?? activeMeta?.exit_code ?? null;
  const cwd = activeSnapshot?.cwd || activeMeta?.cwd || "";
  const modSymbol = isMacPlatform() ? "⌘" : "Ctrl+";

  return (
    <section ref={panelRef} className="terminal-pane" tabIndex={-1} aria-label="Terminal">
      <div className="terminal-tabbar">
        <div ref={tabsRef} className="terminal-tabs" role="tablist" aria-label="Terminals">
          {terminals.map((term, index) => {
            const isActive = term.id === activeTerminalId;
            const label =
              term.title.trim() ||
              (term.cwd ? basename(term.cwd) : `term ${index + 1}`);
            const shortcut =
              index < 9 ? ` (${modSymbol}⇧${index + 1})` : "";
            return (
              <div
                key={term.id}
                className={
                  isActive
                    ? "terminal-tab terminal-tab--active"
                    : "terminal-tab"
                }
                onMouseDown={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                  }
                }}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    onKillTerminal(term.id);
                  }
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className="terminal-tab-select"
                  onClick={() => {
                    onSelectTerminal(term.id);
                    dispatchGlobalCommand("focus-terminal");
                  }}
                  title={`${term.cwd || label}${shortcut}`}
                >
                  <span
                    className={
                      term.alive
                        ? "term-dot term-dot--alive"
                        : "term-dot term-dot--exited"
                    }
                    aria-hidden="true"
                  />
                  <span>{label}</span>
                </button>
                <button
                  type="button"
                  className="terminal-tab-close"
                  aria-label={`Kill terminal ${label}`}
                  title="Kill terminal"
                  onClick={(event) => {
                    event.stopPropagation();
                    onKillTerminal(term.id);
                  }}
                >
                  ×
                </button>
              </div>
            );
          })}

          <button
            type="button"
            className="mini-button"
            onClick={() => onCreateTerminal()}
            disabled={!projectName}
            title={`New terminal (${modSymbol}T)`}
          >
            + New
          </button>
        </div>

        <div className="terminal-meta">
          {scrollOffset > 0 ? (
            <button
              type="button"
              className="scrollback-pill"
              onClick={() => onScrollChange(0)}
              title="Jump to live bottom"
            >
              ↑ {scrollOffset} {scrollOffset === 1 ? "line" : "lines"}
            </button>
          ) : null}
          {cwd ? (
            <span className="terminal-cwd" title={cwd}>
              {cwd}
            </span>
          ) : null}
          {activeMeta ? (
            <>
              {!alive && onRestartTerminal ? (
                <button
                  type="button"
                  className="mini-button mini-button--accent"
                  onClick={() => onRestartTerminal(activeMeta.id, cwd)}
                  title="Start a new shell in this directory and close the exited tab"
                >
                  Restart
                </button>
              ) : null}
              <span
                className={
                  alive
                    ? "pane-badge terminal-state--alive"
                    : "pane-badge terminal-state--exited"
                }
              >
                {alive
                  ? "Running"
                  : exitCode !== null
                    ? `Exited (${exitCode})`
                    : "Exited"}
              </span>
            </>
          ) : null}
        </div>
      </div>

      {!projectName ? (
        <div className="terminal-empty">
          Open a project on the left to start a persistent shell inside{" "}
          <code>bare-server</code>.
        </div>
      ) : terminals.length === 0 ? (
        loading ? (
          <div className="terminal-empty">Starting shell…</div>
        ) : (
          <div className="terminal-empty">
            No active terminals in <strong>{projectName}</strong>. Click{" "}
            <strong>+ New</strong> to spawn one.
          </div>
        )
      ) : (
        <TerminalView
          terminalId={activeTerminalId}
          snapshot={activeSnapshot}
          scrollOffset={scrollOffset}
          fontSize={fontSize}
          themeAppearance={themeAppearance}
          disabled={!activeTerminalId}
          onInput={onInput}
          onResize={onResize}
          onScrollChange={onScrollChange}
          onClear={onClearTerminal}
          onOpenFileLink={onOpenFileLink}
        />
      )}
    </section>
  );
}
