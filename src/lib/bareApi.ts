import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

const TERMINAL_SNAPSHOT_EVENT = "bare://terminal-snapshot";
const OPEN_TARGET_EVENT = "bare://open-target";
const MENU_ACTION_EVENT = "bare://menu-action";
const LSP_DIAGNOSTICS_EVENT = "bare://lsp-diagnostics";

export interface ServerStatus {
  version: string;
  pid: number;
  uptime_ms: number;
  socket_path: string;
  project_count: number;
  terminal_count: number;
  protocol_version?: number;
  binary_fingerprint?: string | null;
  executable_path?: string | null;
  binary_mtime_ms?: number | null;
}

export interface ProjectInfo {
  id: string;
  name: string;
  root_path: string;
  active_terminal_id: string | null;
  terminal_count: number;
}

export interface GitWorktree {
  path: string;
  name: string;
  branch: string | null;
  head: string | null;
  is_main: boolean;
  is_bare: boolean;
  is_detached: boolean;
  is_prunable: boolean;
  exists: boolean;
}

export interface GitWorktreeInfo {
  repo_root: string;
  repo_name: string;
  worktrees: GitWorktree[];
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
  ignored?: boolean;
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
}

export interface FormatterConfig {
  command: string;
  args: string[];
  timeoutMs: number;
}

export interface EditorSettings {
  formatOnSave: boolean;
  trimTrailingWhitespace: boolean;
  insertFinalNewline: boolean;
  wordWrap?: boolean;
  lspDiagnostics?: boolean;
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

export function listGitWorktrees(
  projectRoot: string,
): Promise<GitWorktreeInfo | null> {
  return invoke<GitWorktreeInfo | null>("list_git_worktrees", { projectRoot });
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
  useRegex = false,
  includeGlob?: string,
  maxResults?: number,
): Promise<SearchResponse> {
  return invoke<SearchResponse>("search_project_text", {
    rootPath,
    query,
    caseSensitive,
    useRegex,
    includeGlob: includeGlob?.trim() ? includeGlob.trim() : null,
    maxResults: maxResults ?? null,
  });
}

export function readFileText(path: string): Promise<FileReadResult> {
  return invoke<FileReadResult>("read_file_text", { path });
}

export function writeFileText(
  path: string,
  content: string,
): Promise<void> {
  return invoke<void>("write_file_text", { path, content });
}

export function createFile(
  rootPath: string,
  relPath: string,
): Promise<FileEntry> {
  return invoke<FileEntry>("create_file", { rootPath, relPath });
}

export function createDirectory(
  rootPath: string,
  relPath: string,
): Promise<FileEntry> {
  return invoke<FileEntry>("create_directory", { rootPath, relPath });
}

export function renamePath(
  rootPath: string,
  oldRelPath: string,
  newRelPath: string,
): Promise<FileEntry> {
  return invoke<FileEntry>("rename_path", {
    rootPath,
    oldRelPath,
    newRelPath,
  });
}

export function deletePath(
  rootPath: string,
  relPath: string,
): Promise<void> {
  return invoke<void>("delete_path", { rootPath, relPath });
}

export function resolveExistingFile(
  rawPath: string,
  baseDir: string | null,
): Promise<string | null> {
  return invoke<string | null>("resolve_existing_file", { rawPath, baseDir });
}

export function openExternalUrl(url: string): Promise<void> {
  return invoke<void>("open_external_url", { url });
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
  timeout_ms: number;
  source_path: string;
}

export interface PluginRegistrySnapshot {
  themes: ThemePlugin[];
  lsp_plugins: LspPluginInfo[];
  formatter_plugins: FormatterPluginInfo[];
  warnings: string[];
}

export interface LspLocation {
  path: string;
  line: number;
  col: number;
}

export interface LspDiagnostic {
  start_line: number;
  start_col: number;
  end_line: number;
  end_col: number;
  severity: number;
  message: string;
}

export interface LspDiagnosticsPayload {
  path: string;
  diagnostics: LspDiagnostic[];
}

export function listenLspDiagnostics(
  handler: (payload: LspDiagnosticsPayload) => void,
): Promise<() => void> {
  return subscribeTauriEvent(LSP_DIAGNOSTICS_EVENT, handler);
}

export interface LspCallItem {
  name: string;
  detail: string | null;
  path: string;
  line: number;
  col: number;
}

export interface LspCallHierarchy {
  symbol: LspCallItem;
  callers: LspCallItem[];
  callees: LspCallItem[];
}

export interface CatalogItemStatus {
  id: string;
  name: string;
  kind: "language" | "theme" | string;
  description: string;
  installed: boolean;
  lsp_command: string | null;
  lsp_installed: boolean;
  formatter_command: string | null;
  formatter_installed: boolean;
}

export interface InstallResult {
  id: string;
  kind: string;
  manifest_path: string;
  messages: string[];
}

export function listPlugins(): Promise<PluginRegistrySnapshot> {
  return invoke<PluginRegistrySnapshot>("list_plugins");
}

export function reloadPlugins(): Promise<PluginRegistrySnapshot> {
  return invoke<PluginRegistrySnapshot>("reload_plugins");
}

export interface DoctorBinaryStatus {
  role: string;
  command: string;
  resolved_path: string | null;
  installed: boolean;
}

export interface DoctorPluginStatus {
  id: string;
  name: string;
  installed: boolean;
  ready: boolean;
  binaries: DoctorBinaryStatus[];
  messages: string[];
  error: string | null;
}

export interface DoctorReport {
  plugins: DoctorPluginStatus[];
  ready_count: number;
  missing_count: number;
}

export function listPluginCatalog(): Promise<CatalogItemStatus[]> {
  return invoke<CatalogItemStatus[]>("list_plugin_catalog");
}

export function doctorCheck(targets?: string[]): Promise<DoctorReport> {
  return invoke<DoctorReport>("doctor_check", {
    targets: targets ?? null,
  });
}

export function doctorFix(targets?: string[]): Promise<DoctorReport> {
  return invoke<DoctorReport>("doctor_fix", {
    targets: targets ?? null,
  });
}

export function installPlugin(target: string): Promise<InstallResult> {
  return invoke<InstallResult>("install_plugin", { target });
}

export function removePlugin(id: string): Promise<boolean> {
  return invoke<boolean>("remove_plugin", { id });
}

export function setEditorTheme(theme: string | null): Promise<EditorSettings> {
  return invoke<EditorSettings>("set_editor_theme", { theme });
}

export function setWordWrap(wordWrap: boolean): Promise<EditorSettings> {
  return invoke<EditorSettings>("set_word_wrap", { wordWrap });
}

export function lspDidOpen(
  path: string,
  language: string,
  content: string,
  projectRoot: string | null,
): Promise<void> {
  return invoke<void>("lsp_did_open", {
    doc: { path, language, content, projectRoot },
  });
}

export function lspDidChange(
  path: string,
  language: string,
  content: string,
  projectRoot: string | null,
): Promise<void> {
  return invoke<void>("lsp_did_change", {
    doc: { path, language, content, projectRoot },
  });
}

export function lspDidSave(path: string, content: string): Promise<void> {
  return invoke<void>("lsp_did_save", { path, content });
}

export function lspDidClose(path: string): Promise<void> {
  return invoke<void>("lsp_did_close", { path });
}

export function lspGotoDefinition(
  path: string,
  language: string,
  content: string,
  line: number,
  col: number,
  projectRoot: string | null,
): Promise<LspLocation[]> {
  return invoke<LspLocation[]>("lsp_goto_definition", {
    doc: { path, language, content, projectRoot },
    line,
    col,
  });
}

export function lspGotoImplementation(
  path: string,
  language: string,
  content: string,
  line: number,
  col: number,
  projectRoot: string | null,
): Promise<LspLocation[]> {
  return invoke<LspLocation[]>("lsp_goto_implementation", {
    doc: { path, language, content, projectRoot },
    line,
    col,
  });
}

export function lspFindReferences(
  path: string,
  language: string,
  content: string,
  line: number,
  col: number,
  projectRoot: string | null,
): Promise<LspLocation[]> {
  return invoke<LspLocation[]>("lsp_find_references", {
    doc: { path, language, content, projectRoot },
    line,
    col,
  });
}

export function lspCallHierarchy(
  path: string,
  language: string,
  content: string,
  line: number,
  col: number,
  projectRoot: string | null,
): Promise<LspCallHierarchy | null> {
  return invoke<LspCallHierarchy | null>("lsp_call_hierarchy", {
    doc: { path, language, content, projectRoot },
    line,
    col,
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

export function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed) {
    return path || "/";
  }
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function relativePathFrom(root: string | null, absPath: string): string {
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
