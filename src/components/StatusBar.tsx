import { formatUptime, type ServerStatus } from "../lib/bareApi";

export type ConnectionState =
  | "connecting"
  | "connected"
  | "disconnected"
  | "browser";

interface StatusBarProps {
  connection: ConnectionState;
  status: ServerStatus | null;
  pluginCounts?: { themes: number; lsps: number; formatters: number };
  lastPingMs: number | null;
  busy: boolean;
  error: string | null;
  onPing: () => void;
  onRefresh: () => void;
}

const CONNECTION_LABELS: Record<ConnectionState, string> = {
  connecting: "Connecting",
  connected: "Connected",
  disconnected: "Disconnected",
  browser: "Browser Preview",
};

export function StatusBar({
  connection,
  status,
  pluginCounts,
  lastPingMs,
  busy,
  error,
  onPing,
  onRefresh,
}: StatusBarProps) {
  const canInvoke = connection !== "browser";
  const hasPlugins =
    pluginCounts &&
    pluginCounts.themes + pluginCounts.lsps + pluginCounts.formatters > 0;

  return (
    <footer className="status-bar" aria-label="bare-server status">
      <div className="status-group">
        <span className={`status-indicator status-indicator--${connection}`}>
          <span className="status-dot" aria-hidden="true" />
          <span>{CONNECTION_LABELS[connection]}</span>
        </span>

        {status ? (
          <>
            <span className="status-sep" aria-hidden="true">
              /
            </span>
            <span className="status-metric">PID {status.pid}</span>
            <span className="status-sep" aria-hidden="true">
              /
            </span>
            <span className="status-metric">
              Up {formatUptime(status.uptime_ms)}
            </span>
            <span className="status-sep" aria-hidden="true">
              /
            </span>
            <span
              className="status-socket"
              title={`Socket: ${status.socket_path}`}
            >
              {status.socket_path}
            </span>
            <span className="status-sep" aria-hidden="true">
              /
            </span>
            <span className="status-metric">
              {status.project_count}p · {status.terminal_count}t
            </span>
          </>
        ) : error ? (
          <span className="status-error" title={error}>
            {error}
          </span>
        ) : null}

        {hasPlugins ? (
          <>
            <span className="status-sep" aria-hidden="true">
              /
            </span>
            <span
              className="status-metric"
              title="Loaded declarative plugins (Themes · LSPs · Formatters)"
            >
              plugins {pluginCounts.themes}T·{pluginCounts.lsps}L·
              {pluginCounts.formatters}F
            </span>
          </>
        ) : null}

        {lastPingMs !== null ? (
          <span className="status-ping">{lastPingMs.toFixed(1)} ms</span>
        ) : null}
      </div>

      <div className="status-actions">
        <button
          type="button"
          className="status-button"
          onClick={onPing}
          disabled={!canInvoke || busy}
        >
          Ping
        </button>
        <button
          type="button"
          className="status-button"
          onClick={onRefresh}
          disabled={!canInvoke || busy}
        >
          Refresh
        </button>
      </div>
    </footer>
  );
}
