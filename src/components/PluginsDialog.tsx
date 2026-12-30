import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import {
  type CatalogItemStatus,
  doctorCheck,
  doctorFix,
  type DoctorReport,
  errorMessage,
  installPlugin,
  listPluginCatalog,
  removePlugin,
} from "../lib/bareApi";

interface PluginsDialogProps {
  open: boolean;
  onClose: () => void;
  onChanged: () => Promise<void>;
}

function binaryBadge(item: CatalogItemStatus): string | null {
  const parts: string[] = [];
  if (item.lsp_command) {
    parts.push(
      item.lsp_installed ? `${item.lsp_command} ready` : `${item.lsp_command} (download)`,
    );
  }
  if (item.formatter_command) {
    parts.push(
      item.formatter_installed
        ? `${item.formatter_command} ready`
        : `${item.formatter_command} (download)`,
    );
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function PluginsDialog({
  open,
  onClose,
  onChanged,
}: PluginsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [items, setItems] = useState<CatalogItemStatus[]>([]);
  const [doctorReport, setDoctorReport] = useState<DoctorReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [urlDraft, setUrlDraft] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [list, report] = await Promise.all([
        listPluginCatalog(),
        doctorCheck(),
      ]);
      setItems(list);
      setDoctorReport(report);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (open) {
      setMessage(null);
      setError(null);
      if (!dialog.open) {
        dialog.showModal();
      }
      void loadCatalog();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [loadCatalog, open]);

  // Safari/WKWebView fallback for `closedby="any"` light-dismiss.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || "closedBy" in HTMLDialogElement.prototype) {
      return;
    }
    const isOutside = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };
    let pressedOutside = false;
    const onDown = (event: PointerEvent) => {
      pressedOutside = isOutside(event);
    };
    const onUp = (event: PointerEvent) => {
      if (pressedOutside && isOutside(event)) {
        dialog.close();
      }
      pressedOutside = false;
    };
    dialog.addEventListener("pointerdown", onDown);
    dialog.addEventListener("pointerup", onUp);
    return () => {
      dialog.removeEventListener("pointerdown", onDown);
      dialog.removeEventListener("pointerup", onUp);
    };
  }, []);

  const handleInstall = async (target: string, busyKey: string) => {
    setBusyId(busyKey);
    setError(null);
    setMessage(null);
    try {
      const res = await installPlugin(target);
      const summary =
        res.messages.length > 0
          ? `${res.id}: ${res.messages.join(" · ")}`
          : `Installed ${res.id}`;
      setMessage(summary);
      await Promise.all([loadCatalog(), onChanged()]);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRemove = async (id: string) => {
    setBusyId(id);
    setError(null);
    setMessage(null);
    try {
      await removePlugin(id);
      setMessage(`Removed ${id}`);
      await Promise.all([loadCatalog(), onChanged()]);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDoctor = async (targets?: string[]) => {
    const key = targets && targets.length === 1 ? targets[0] : "__doctor__";
    setBusyId(key);
    setError(null);
    setMessage(null);
    try {
      const report = await doctorFix(targets);
      const errors = report.plugins
        .filter((p) => p.error)
        .map((p) => `${p.id}: ${p.error}`);
      const msgs = report.plugins.flatMap((p) =>
        p.messages.map((m) => `${p.id}: ${m}`),
      );
      if (errors.length > 0) {
        setError(errors.join(" · "));
      }
      if (msgs.length > 0) {
        setMessage(msgs.join(" · "));
      } else if (report.missing_count === 0) {
        setMessage("All installed language binaries are ready");
      }
      await Promise.all([loadCatalog(), onChanged()]);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleUrlSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const url = urlDraft.trim();
    if (!url) {
      return;
    }
    void handleInstall(url, "__url__").then(() => {
      setUrlDraft("");
    });
  };

  const languages = items.filter((item) => item.kind === "language");
  const themes = items.filter((item) => item.kind === "theme");

  const renderRow = (item: CatalogItemStatus) => {
    const isBusy = busyId === item.id;
    const badge = binaryBadge(item);
    const hasMissingBinary =
      item.kind === "language" &&
      ((Boolean(item.lsp_command) && !item.lsp_installed) ||
        (Boolean(item.formatter_command) && !item.formatter_installed));
    return (
      <div key={item.id} className="plugin-row">
        <div className="plugin-info">
          <div className="plugin-title-row">
            <span className="plugin-name">{item.name}</span>
            {badge ? <span className="plugin-badge">{badge}</span> : null}
          </div>
          <span className="plugin-desc">{item.description}</span>
        </div>
        <div className="plugin-actions header-actions">
          {item.installed ? (
            <>
              {hasMissingBinary ? (
                <button
                  type="button"
                  className="mini-button mini-button--accent"
                  disabled={busyId !== null}
                  onClick={() => void handleDoctor([item.id])}
                >
                  {isBusy ? "Downloading…" : "Download"}
                </button>
              ) : null}
              <button
                type="button"
                className="mini-button"
                disabled={busyId !== null}
                onClick={() => void handleRemove(item.id)}
              >
                {isBusy ? "Working…" : "Remove"}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="mini-button mini-button--accent"
              disabled={busyId !== null}
              onClick={() => void handleInstall(item.id, item.id)}
            >
              {isBusy ? "Installing…" : "Install"}
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <dialog
      ref={dialogRef}
      className="plugins-dialog"
      aria-label="Plugins"
      onClose={onClose}
      {...({ closedby: "any" } as Record<string, string>)}
    >
      <div className="quick-open-inner">
        <div className="plugins-head">
          <span className="plugins-title">Plugins</span>
          <div className="header-actions">
            <button
              type="button"
              className={
                (doctorReport?.missing_count ?? 0) > 0
                  ? "mini-button mini-button--accent"
                  : "mini-button"
              }
              disabled={busyId !== null || loading}
              onClick={() => {
                if ((doctorReport?.missing_count ?? 0) > 0) {
                  void handleDoctor();
                } else {
                  void loadCatalog();
                }
              }}
              title="Check and download missing LSP/formatter binaries"
            >
              {busyId === "__doctor__"
                ? "Downloading…"
                : (doctorReport?.missing_count ?? 0) > 0
                  ? `Doctor · Download Missing (${doctorReport?.missing_count})`
                  : "Doctor ✓"}
            </button>
            <button
              type="button"
              className="mini-button"
              disabled={busyId !== null || loading}
              onClick={() => {
                void Promise.all([loadCatalog(), onChanged()]);
              }}
            >
              ↻ Reload
            </button>
            <button
              type="button"
              className="mini-button"
              onClick={() => dialogRef.current?.close()}
            >
              Close
            </button>
          </div>
        </div>

        <form className="plugins-url-form" onSubmit={handleUrlSubmit}>
          <input
            type="url"
            className="quick-open-input"
            placeholder="https://.../plugin.toml or theme.json"
            aria-label="Download plugin from URL"
            value={urlDraft}
            onChange={(event) => setUrlDraft(event.target.value)}
            disabled={busyId !== null}
          />
          <button
            type="submit"
            className="mini-button mini-button--accent"
            disabled={!urlDraft.trim() || busyId !== null}
          >
            {busyId === "__url__" ? "Downloading…" : "Download"}
          </button>
        </form>

        {error ? <div className="plugins-status plugins-status--err">{error}</div> : null}
        {message ? <div className="plugins-status">{message}</div> : null}

        <div className="plugins-body">
          {loading && items.length === 0 ? (
            <div className="quick-open-empty">Loading catalog…</div>
          ) : (
            <>
              <div className="plugins-section-title">Languages (LSP &amp; Formatter)</div>
              {languages.map(renderRow)}
              <div className="plugins-section-title">Themes</div>
              {themes.map(renderRow)}
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}
