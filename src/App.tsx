import { useCallback, useEffect, useState } from "react";

import { type ConnectionState, StatusBar } from "./components/StatusBar";
import {
  type ServerStatus,
  ensureServer,
  fetchServerStatus,
  inTauriRuntime,
  pingServer,
} from "./lib/ipc";

const PLACEHOLDER_PROJECTS = [
  { name: "bare", detail: "Active workspace · Step 1" },
  { name: "docs", detail: "Switches without killing shells" },
];

export function App() {
  const isDesktop = inTauriRuntime();
  const [connection, setConnection] = useState<ConnectionState>(
    isDesktop ? "connecting" : "browser",
  );
  const [status, setStatus] = useState<ServerStatus | null>(null);
  const [lastPingMs, setLastPingMs] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = useCallback(async (mode: "ensure" | "refresh") => {
    setBusy(true);
    setError(null);
    try {
      const next =
        mode === "ensure" ? await ensureServer() : await fetchServerStatus();
      setStatus(next);
      setConnection("connected");
    } catch (err) {
      setConnection("disconnected");
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const handlePing = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await pingServer();
      setLastPingMs(result.latency_ms);
      const next = await fetchServerStatus();
      setStatus(next);
      setConnection("connected");
    } catch (err) {
      setConnection("disconnected");
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!isDesktop) {
      return;
    }
    void connect("ensure");
  }, [connect, isDesktop]);

  return (
    <div className="app-shell">
      {!isDesktop ? (
        <div className="preview-banner" role="note">
          Opened outside Tauri — live <code>bare-server</code> IPC controls run
          in the desktop shell.
        </div>
      ) : null}

      <div className="workspace-grid">
        <aside className="sidebar" aria-label="Project Switcher">
          <div className="pane-header">
            <span className="pane-title">Projects</span>
            <span className="pane-badge">Step 1</span>
          </div>
          <ul className="project-list">
            {PLACEHOLDER_PROJECTS.map((project, index) => (
              <li
                key={project.name}
                className={
                  index === 0 ? "project-item project-item--active" : "project-item"
                }
              >
                <span className="project-name">{project.name}</span>
                <span className="project-detail">{project.detail}</span>
              </li>
            ))}
          </ul>
          <p className="sidebar-note">
            One window, instant project switches. Running terminals stay alive
            inside <code>bare-server</code>.
          </p>
        </aside>

        <div className="main-column">
          <main className="editor-pane" aria-label="Editor">
            <div className="pane-header">
              <span className="pane-title">Editor</span>
              <span className="pane-badge">Step 2</span>
            </div>
            <div className="editor-empty">
              <div className="editor-card">
                <h1 className="brand-mark">bare</h1>
                <p className="lead-copy">
                  Minimalist, macOS-first code editor with persistent daemon
                  terminals and declarative-only plugins.
                </p>
                <ul className="milestone-list">
                  <li>Zero AI, zero telemetry, zero scripting plugin host</li>
                  <li>CodeMirror 6 editor with tabs and multi-cursor</li>
                  <li>
                    <code>Mod+P</code> quick open and <code>.gitignore</code>-aware
                    search
                  </li>
                  <li>External CLI format-on-save with LSP fallback</li>
                </ul>
              </div>
            </div>
          </main>

          <section className="terminal-pane" aria-label="Terminal">
            <div className="pane-header">
              <span className="pane-title">
                Terminal · persistent via bare-server
              </span>
              <span className="pane-badge">Step 1</span>
            </div>
            <div className="terminal-body">
              <p className="terminal-line">
                <span className="terminal-prompt">$</span> Waiting for Step 1:{" "}
                <code>portable-pty</code> + VT grid/scrollback + Canvas renderer
              </p>
              <p className="terminal-hint">
                Closing and reopening this window will reconnect to{" "}
                <code>bare-server</code> and restore active terminal screens
                intact.
              </p>
            </div>
          </section>
        </div>
      </div>

      <StatusBar
        connection={connection}
        status={status}
        lastPingMs={lastPingMs}
        busy={busy}
        error={error}
        onPing={() => void handlePing()}
        onRefresh={() => void connect("refresh")}
      />
    </div>
  );
}
