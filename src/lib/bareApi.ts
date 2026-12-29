import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export const TERMINAL_SNAPSHOT_EVENT = "bare://terminal-snapshot";
export const LSP_DIAGNOSTICS_EVENT = "bare://lsp-diagnostics";
export const OPEN_TARGET_EVENT = "bare://open-target";
export const MENU_ACTION_EVENT = "bare://menu-action";

export interface ServerStatus {
  version: string;
  pid: number;
  uptime_ms: number;
  socket_path: string;
  project_count: number;
  terminal_count: number;
}

export interface PingResponse {
  ok: boolean;
  latency_ms: number;
}

export interface ProjectInfo {
  id: string;
  name: string;
  root_path: string;
  active_terminal_id: string | null;
  terminal_count: number;
}

export interface TerminalInfo {
  id: string;
  project_id: string;
  title: string;
  cwd: string;
  cols: number;
  rows: number;
  alive: boolean;
  exit_code: number | null;
}

export type TerminalColor =
  | { kind: "default" }
  | { kind: "indexed"; index: number }
  | { kind: "rgb"; r: number; g: number; b: number };

export interface TerminalSpan {
  start_col: number;
  col_width: number;
  text: string;
  fg: TerminalColor;
  bg: TerminalColor;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
}

export interface TerminalLine {
  spans: TerminalSpan[];
  wrapped?: boolean;
}

export interface TerminalSnapshot {
  terminal_id: string;
  cols: number;
  rows: number;
  seq: number;
  cursor_row: number;
  cursor_col: number;
  cursor_visible: boolean;
  title: string;
  cwd: string;
  alive: boolean;
  exit_code: number | null;
  scrollback_len: number;
  scroll_offset: number;
  application_cursor?: boolean;
  bracketed_paste?: boolean;
  alternate_screen?: boolean;
  lines: TerminalLine[];
}

export function inTauriRuntime(): boolean {
  return isTauri();
}

export function isMacPlatform(): boolean {
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function subscribeTauriEvent<T>(
  eventName: string,
  handler: (payload: T) => void,
): Promise<() => void> {
  return listen<T>(eventName, (event) => handler(event.payload));
}

export function ensureServer(): Promise<ServerStatus> {
  return invoke<ServerStatus>("ensure_server");
}

export function pingServer(): Promise<PingResponse> {
  return invoke<PingResponse>("ping_server");
}

export function listProjects(): Promise<ProjectInfo[]> {
  return invoke<ProjectInfo[]>("list_projects");
}

export function openProject(rootPath: string): Promise<ProjectInfo> {
  return invoke<ProjectInfo>("open_project", { rootPath });
}

export function closeProject(
  projectId: string,
  killTerminals = true,
): Promise<void> {
  return invoke<void>("close_project", { projectId, killTerminals });
}

export function pickProjectFolder(): Promise<string | null> {
  return invoke<string | null>("pick_project_folder");
}

export function listTerminals(projectId: string): Promise<TerminalInfo[]> {
  return invoke<TerminalInfo[]>("list_terminals", { projectId });
}

export function createTerminal(
  projectId: string,
  cols: number,
  rows: number,
  cwd?: string,
): Promise<TerminalInfo> {
  return invoke<TerminalInfo>("create_terminal", {
    projectId,
    cols,
    rows,
    cwd: cwd ?? null,
  });
}

export function killTerminal(terminalId: string): Promise<void> {
  return invoke<void>("kill_terminal", { terminalId });
}

export function clearTerminal(terminalId: string): Promise<void> {
  return invoke<void>("clear_terminal", { terminalId });
}

export function setActiveTerminal(
  projectId: string,
  terminalId: string,
): Promise<void> {
  return invoke<void>("set_active_terminal", { projectId, terminalId });
}

export function sendTerminalInput(
  terminalId: string,
  data: string,
): Promise<void> {
  return invoke<void>("send_terminal_input", { terminalId, data });
}

export function resizeTerminal(
  terminalId: string,
  cols: number,
  rows: number,
): Promise<void> {
  return invoke<void>("resize_terminal", { terminalId, cols, rows });
}

export function subscribeTerminal(
  terminalId: string | null,
  scrollOffset = 0,
): Promise<void> {
  return invoke<void>("subscribe_terminal", { terminalId, scrollOffset });
}

export function listenTerminalSnapshots(
  handler: (snapshot: TerminalSnapshot) => void,
): Promise<() => void> {
  return subscribeTauriEvent(TERMINAL_SNAPSHOT_EVENT, handler);
}

export interface FileEntry {
  name: string;
  rel_path: string;
  abs_path: string;
  is_dir: boolean;
}

export interface ProjectFile {
  name: string;
  rel_path: string;
  abs_path: string;
}

export interface SearchMatch {
  rel_path: string;
  abs_path: string;
  line: number;
  col: number;
  line_text: string;
  match_start: number;
  match_len: number;
}

export interface SearchResponse {
  matches: SearchMatch[];
  truncated: boolean;
  files_searched: number;
}

export interface FileReadResult {
  path: string;
  content: string;
  mtime_ms: number | null;
  content_hash: string;
  byte_len: number;
}

export interface FileMeta {
  mtime_ms: number | null;
  content_hash: string;
  byte_len: number;
}

export type FileChangeStatus =
  | { kind: "unchanged" }
  | { kind: "missing" }
  | {
      kind: "changed";
      content: string;
      mtime_ms: number | null;
      content_hash: string;
      byte_len: number;
    };

export interface FormatterConfig {
  command: string;
  args: string[];
  timeoutMs: number;
}

export interface EditorSettings {
  formatOnSave: boolean;
  trimTrailingWhitespace: boolean;
  insertFinalNewline: boolean;
  fixOnSave?: boolean;
  theme?: string | null;
  formatters: Record<string, FormatterConfig>;
}

export interface FormatResult {
  version: number;
  content: string;
  changed: boolean;
  formatter_used: string | null;
  warning: string | null;
}

export function listDirectory(
  rootPath: string,
  relPath: string,
): Promise<FileEntry[]> {
  return invoke<FileEntry[]>("list_directory", { rootPath, relPath });
}

export function listProjectFiles(
  rootPath: string,
  limit?: number,
): Promise<ProjectFile[]> {
  return invoke<ProjectFile[]>("list_project_files", {
    rootPath,
    limit: limit ?? null,
  });
}

export function searchProjectText(
  rootPath: string,
  query: string,
  caseSensitive = false,
  maxResults?: number,
): Promise<SearchResponse> {
  return invoke<SearchResponse>("search_project_text", {
    rootPath,
    query,
    caseSensitive,
    maxResults: maxResults ?? null,
  });
}

export function readFileText(path: string): Promise<FileReadResult> {
  return invoke<FileReadResult>("read_file_text", { path });
}

export function writeFileText(
  path: string,
  content: string,
): Promise<FileMeta> {
  return invoke<FileMeta>("write_file_text", { path, content });
}

export function statFileChange(
  path: string,
  knownMtimeMs: number | null,
  knownHash: string | null,
): Promise<FileChangeStatus> {
  return invoke<FileChangeStatus>("stat_file_change", {
    path,
    knownMtimeMs,
    knownHash,
  });
}

export function getEditorSettings(): Promise<EditorSettings> {
  return invoke<EditorSettings>("get_editor_settings");
}

export function ensureSettingsFile(): Promise<string> {
  return invoke<string>("ensure_settings_file");
}

export function formatDocument(
  path: string,
  language: string,
  content: string,
  projectRoot: string | null,
  version: number,
): Promise<FormatResult> {
  return invoke<FormatResult>("format_document", {
    path,
    language,
    content,
    projectRoot,
    version,
  });
}

export interface ThemeTokenColor {
  scope: string[];
  foreground: string | null;
  font_style: string | null;
}

export interface ThemePlugin {
  id: string;
  name: string;
  appearance: "light" | "dark" | string;
  colors: Record<string, string>;
  token_colors: ThemeTokenColor[];
  source_path: string;
}

export interface LspPluginInfo {
  id: string;
  name: string;
  languages: string[];
  extensions: string[];
  command: string;
  args: string[];
  root_markers: string[];
  source_path: string;
}

export interface FormatterPluginInfo {
  id: string;
  languages: string[];
  extensions: string[];
  command: string;
  args: string[];
  fix_args: string[] | null;
  timeout_ms: number;
  source_path: string;
}

export interface GrammarRule {
  pattern: string;
  scope: string;
}

export interface GrammarPlugin {
  id: string;
  languages: string[];
  extensions: string[];
  scope_name: string;
  rules: GrammarRule[];
}

export interface PluginRegistrySnapshot {
  themes: ThemePlugin[];
  lsp_plugins: LspPluginInfo[];
  formatter_plugins: FormatterPluginInfo[];
  grammars: GrammarPlugin[];
  warnings: string[];
}

export interface LspDiagnostic {
  start_line: number;
  start_col: number;
  end_line: number;
  end_col: number;
  severity: number;
  message: string;
  source: string | null;
  code: string | null;
}

export interface LspDiagnosticsEvent {
  path: string;
  uri: string;
  diagnostics: LspDiagnostic[];
}

export interface LspHover {
  contents: string;
}

export interface LspCompletionItem {
  label: string;
  detail: string | null;
  documentation: string | null;
  insert_text: string | null;
  kind: number | null;
}

export interface LspLocation {
  path: string;
  line: number;
  col: number;
}

export function listPlugins(): Promise<PluginRegistrySnapshot> {
  return invoke<PluginRegistrySnapshot>("list_plugins");
}

export function reloadPlugins(): Promise<PluginRegistrySnapshot> {
  return invoke<PluginRegistrySnapshot>("reload_plugins");
}

export function setEditorTheme(theme: string | null): Promise<EditorSettings> {
  return invoke<EditorSettings>("set_editor_theme", { theme });
}

export function lspDidOpen(
  path: string,
  language: string,
  content: string,
  projectRoot: string | null,
): Promise<void> {
  return invoke<void>("lsp_did_open", { path, language, content, projectRoot });
}

export function lspDidChange(
  path: string,
  language: string,
  content: string,
  projectRoot: string | null,
): Promise<void> {
  return invoke<void>("lsp_did_change", { path, language, content, projectRoot });
}

export function lspDidSave(path: string, content: string): Promise<void> {
  return invoke<void>("lsp_did_save", { path, content });
}

export function lspDidClose(path: string): Promise<void> {
  return invoke<void>("lsp_did_close", { path });
}

export function lspHover(
  path: string,
  language: string,
  content: string,
  line: number,
  col: number,
  projectRoot: string | null,
): Promise<LspHover | null> {
  return invoke<LspHover | null>("lsp_hover", {
    path,
    language,
    content,
    line,
    col,
    projectRoot,
  });
}

export function lspCompletion(
  path: string,
  language: string,
  content: string,
  line: number,
  col: number,
  projectRoot: string | null,
): Promise<LspCompletionItem[]> {
  return invoke<LspCompletionItem[]>("lsp_completion", {
    path,
    language,
    content,
    line,
    col,
    projectRoot,
  });
}

export function lspGotoDefinition(
  path: string,
  language: string,
  content: string,
  line: number,
  col: number,
  projectRoot: string | null,
): Promise<LspLocation | null> {
  return invoke<LspLocation | null>("lsp_goto_definition", {
    path,
    language,
    content,
    line,
    col,
    projectRoot,
  });
}

export interface OpenTarget {
  project_root: string;
  file_path: string | null;
  line: number | null;
  col: number | null;
}

export function listenOpenTargets(
  handler: (target: OpenTarget) => void,
): Promise<() => void> {
  return subscribeTauriEvent(OPEN_TARGET_EVENT, handler);
}

export function listenMenuActions(
  handler: (action: string) => void,
): Promise<() => void> {
  return subscribeTauriEvent(MENU_ACTION_EVENT, handler);
}

export function listenLspDiagnostics(
  handler: (event: LspDiagnosticsEvent) => void,
): Promise<() => void> {
  return subscribeTauriEvent(LSP_DIAGNOSTICS_EVENT, handler);
}

export const PREVIEW_FILES: ProjectFile[] = [
  {
    name: "PRD.md",
    rel_path: "PRD.md",
    abs_path: "/Users/dev/code/bare/PRD.md",
  },
  {
    name: "App.tsx",
    rel_path: "src/App.tsx",
    abs_path: "/Users/dev/code/bare/src/App.tsx",
  },
];

export const PREVIEW_DOC = `// bare browser preview — open in Tauri for live filesystem I/O.
export function greet(name: string): string {
  return \`hello, \${name}\`;
}
`;

export function formatUptime(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

export function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed) {
    return path || "/";
  }
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

// Static sample data so `pnpm dev` in a regular browser still renders the workspace cleanly.
export const PREVIEW_PROJECTS: ProjectInfo[] = [
  {
    id: "preview-1",
    name: "bare",
    root_path: "/Users/dev/code/bare",
    active_terminal_id: "preview-t1",
    terminal_count: 1,
  },
];

export const PREVIEW_TERMINALS: TerminalInfo[] = [
  {
    id: "preview-t1",
    project_id: "preview-1",
    title: "zsh",
    cwd: "/Users/dev/code/bare",
    cols: 80,
    rows: 16,
    alive: true,
    exit_code: null,
  },
];

export function createPreviewSnapshot(): TerminalSnapshot {
  const makeLine = (
    text: string,
    fg: TerminalColor = { kind: "default" },
    bold = false,
  ): TerminalLine => ({
    spans: text
      ? [
          {
            start_col: 0,
            col_width: text.length,
            text,
            fg,
            bg: { kind: "default" },
            bold,
            italic: false,
            underline: false,
            inverse: false,
          },
        ]
      : [],
  });

  return {
    terminal_id: "preview-t1",
    cols: 80,
    rows: 16,
    seq: 1,
    cursor_row: 2,
    cursor_col: 2,
    cursor_visible: true,
    title: "zsh",
    cwd: "/Users/dev/code/bare",
    alive: true,
    exit_code: null,
    scrollback_len: 0,
    scroll_offset: 0,
    application_cursor: false,
    bracketed_paste: false,
    alternate_screen: false,
    lines: [
      makeLine("bare browser preview — run inside Tauri for live PTY sessions", {
        kind: "indexed",
        index: 8,
      }),
      makeLine("persistent daemon terminals stay alive across project switches", {
        kind: "indexed",
        index: 10,
      }, true),
      makeLine("$ "),
      ...Array.from({ length: 13 }, () => ({ spans: [] })),
    ],
  };
}
