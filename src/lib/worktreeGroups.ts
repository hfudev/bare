import type { GitWorktree, GitWorktreeInfo, ProjectInfo } from "./bareApi";

export interface SidebarWorktreeEntry {
  worktree: GitWorktree;
  branchLabel: string;
  openProject: ProjectInfo | null;
  isActive: boolean;
}

export interface SidebarProjectGroup {
  key: string;
  repoRoot: string | null;
  name: string;
  rootPath: string;
  primaryProject: ProjectInfo;
  openProjects: ProjectInfo[];
  worktrees: SidebarWorktreeEntry[];
  activeWorktree: SidebarWorktreeEntry | null;
  isMultiWorktree: boolean;
  isActive: boolean;
  terminalCount: number;
}

export interface ActiveWorktreeContext {
  repoRoot: string;
  repoName: string;
  worktreeName: string;
  branchLabel: string;
}

/**
 * Normalizes a filesystem path for map lookups without trailing slash mismatches.
 */
export function normalizePath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed) {
    return path.startsWith("/") ? "/" : path;
  }
  return trimmed;
}

/**
 * Formats the branch or detached HEAD label shown beside a worktree name.
 */
export function formatWorktreeBranchLabel(worktree: GitWorktree): string {
  if (worktree.branch && worktree.branch.trim()) {
    return worktree.branch.trim();
  }
  if (worktree.head && worktree.head.trim()) {
    return `@${worktree.head.trim()}`;
  }
  if (worktree.is_detached) {
    return "detached";
  }
  return "";
}

/**
 * Returns non-bare, non-prunable worktrees whose directories exist on disk.
 */
export function selectableWorktrees(info: GitWorktreeInfo): GitWorktree[] {
  return info.worktrees.filter(
    (wt) => !wt.is_bare && !wt.is_prunable && wt.exists,
  );
}

/**
 * Builds an index mapping every selectable worktree path of multi-worktree repos to its repo info.
 */
function buildWorktreeLookup(
  worktreesByRepo: Readonly<Record<string, GitWorktreeInfo>>,
): Map<string, { info: GitWorktreeInfo; worktrees: GitWorktree[] }> {
  const byPath = new Map<
    string,
    { info: GitWorktreeInfo; worktrees: GitWorktree[] }
  >();
  for (const info of Object.values(worktreesByRepo)) {
    const valid = selectableWorktrees(info);
    if (valid.length <= 1) {
      continue;
    }
    for (const wt of valid) {
      byPath.set(normalizePath(wt.path), { info, worktrees: valid });
    }
  }
  return byPath;
}

/**
 * Groups open projects belonging to the same multi-worktree Git repository under one sidebar node.
 *
 * Non-git folders, single-worktree repos, and subdirectories stay flat with zero extra chrome.
 */
export function buildSidebarProjectGroups(
  projects: readonly ProjectInfo[],
  worktreesByRepo: Readonly<Record<string, GitWorktreeInfo>>,
  activeProjectId: string | null,
  lastActiveProjectByRepo: Readonly<Record<string, string>> = {},
): SidebarProjectGroup[] {
  const lookup = buildWorktreeLookup(worktreesByRepo);
  const groups: SidebarProjectGroup[] = [];
  const groupedIndex = new Map<string, number>();

  const projectByPath = new Map<string, ProjectInfo>();
  for (const project of projects) {
    projectByPath.set(normalizePath(project.root_path), project);
  }

  for (const project of projects) {
    const normRoot = normalizePath(project.root_path);
    const match = lookup.get(normRoot);
    if (!match) {
      const isActive = project.id === activeProjectId;
      groups.push({
        key: `project:${project.id}`,
        repoRoot: null,
        name: project.name,
        rootPath: project.root_path,
        primaryProject: project,
        openProjects: [project],
        worktrees: [],
        activeWorktree: null,
        isMultiWorktree: false,
        isActive,
        terminalCount: project.terminal_count,
      });
      continue;
    }

    const repoRoot = normalizePath(match.info.repo_root);
    if (groupedIndex.has(repoRoot)) {
      continue;
    }
    groupedIndex.set(repoRoot, groups.length);

    const entries: SidebarWorktreeEntry[] = match.worktrees.map((wt) => {
      const openProject = projectByPath.get(normalizePath(wt.path)) ?? null;
      return {
        worktree: wt,
        branchLabel: formatWorktreeBranchLabel(wt),
        openProject,
        isActive: openProject !== null && openProject.id === activeProjectId,
      };
    });

    const openProjects = entries
      .map((entry) => entry.openProject)
      .filter((item): item is ProjectInfo => item !== null);
    const activeEntry = entries.find((entry) => entry.isActive) ?? null;
    const rememberedId = lastActiveProjectByRepo[repoRoot];
    const rememberedProject = rememberedId
      ? openProjects.find((item) => item.id === rememberedId)
      : undefined;
    const primaryProject =
      activeEntry?.openProject ?? rememberedProject ?? openProjects[0] ?? project;
    const terminalCount = openProjects.reduce(
      (sum, item) => sum + item.terminal_count,
      0,
    );

    groups.push({
      key: `repo:${repoRoot}`,
      repoRoot,
      name: match.info.repo_name,
      rootPath: match.info.repo_root,
      primaryProject,
      openProjects,
      worktrees: entries,
      activeWorktree: activeEntry,
      isMultiWorktree: true,
      isActive: activeEntry !== null,
      terminalCount,
    });
  }

  return groups;
}

/**
 * Returns all open projects in visual sidebar order for `Mod+↑/↓` cycling.
 */
export function orderedOpenProjects(
  groups: readonly SidebarProjectGroup[],
): ProjectInfo[] {
  const out: ProjectInfo[] = [];
  for (const group of groups) {
    out.push(...group.openProjects);
  }
  return out;
}

/**
 * Picks the next project to activate after closing one or more projects.
 */
export function selectNextProjectAfterClose(
  closingProjectIds: readonly string[],
  projects: readonly ProjectInfo[],
  groups: readonly SidebarProjectGroup[],
  activeProjectId: string | null,
): ProjectInfo | null {
  const closing = new Set(closingProjectIds);
  if (activeProjectId && !closing.has(activeProjectId)) {
    return projects.find((project) => project.id === activeProjectId) ?? null;
  }

  if (activeProjectId) {
    const activeGroup = groups.find((group) =>
      group.openProjects.some((project) => project.id === activeProjectId),
    );
    if (activeGroup) {
      const sibling = activeGroup.openProjects.find(
        (project) => !closing.has(project.id),
      );
      if (sibling) {
        return sibling;
      }
    }
  }

  const ordered = orderedOpenProjects(groups);
  const currentIdx = activeProjectId
    ? ordered.findIndex((project) => project.id === activeProjectId)
    : -1;
  if (currentIdx >= 0) {
    for (let i = currentIdx + 1; i < ordered.length; i += 1) {
      if (!closing.has(ordered[i].id)) {
        return ordered[i];
      }
    }
    for (let i = currentIdx - 1; i >= 0; i -= 1) {
      if (!closing.has(ordered[i].id)) {
        return ordered[i];
      }
    }
  }

  return ordered.find((project) => !closing.has(project.id)) ?? null;
}

/**
 * Selects one probe path per known repo (preferring the active project) plus unmapped projects.
 */
export function selectRefreshProbePaths(
  projects: readonly ProjectInfo[],
  worktreesByRepo: Readonly<Record<string, GitWorktreeInfo>>,
  activeProjectId: string | null = null,
): string[] {
  const lookup = buildWorktreeLookup(worktreesByRepo);
  const seenRepos = new Set<string>();
  const probes: string[] = [];

  if (activeProjectId) {
    const active = projects.find((project) => project.id === activeProjectId);
    if (active) {
      const match = lookup.get(normalizePath(active.root_path));
      if (match) {
        seenRepos.add(normalizePath(match.info.repo_root));
      }
      probes.push(active.root_path);
    }
  }

  for (const project of projects) {
    if (activeProjectId && project.id === activeProjectId) {
      continue;
    }
    const match = lookup.get(normalizePath(project.root_path));
    if (match) {
      const repoRoot = normalizePath(match.info.repo_root);
      if (seenRepos.has(repoRoot)) {
        continue;
      }
      seenRepos.add(repoRoot);
    }
    probes.push(project.root_path);
  }

  return probes;
}

function sameWorktreeInfo(a: GitWorktreeInfo, b: GitWorktreeInfo): boolean {
  if (
    a.repo_root !== b.repo_root ||
    a.repo_name !== b.repo_name ||
    a.worktrees.length !== b.worktrees.length
  ) {
    return false;
  }
  for (let i = 0; i < a.worktrees.length; i += 1) {
    const wa = a.worktrees[i];
    const wb = b.worktrees[i];
    if (
      wa.path !== wb.path ||
      wa.name !== wb.name ||
      wa.branch !== wb.branch ||
      wa.head !== wb.head ||
      wa.is_main !== wb.is_main ||
      wa.is_bare !== wb.is_bare ||
      wa.is_detached !== wb.is_detached ||
      wa.is_prunable !== wb.is_prunable ||
      wa.exists !== wb.exists
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Merges probed worktree results into the cached map, pruning repos with no open projects.
 *
 * Returns `prev` verbatim when structurally unchanged to avoid unnecessary React re-renders.
 */
export function mergeWorktreeInfoMap(
  prev: Record<string, GitWorktreeInfo>,
  probedResults: ReadonlyArray<{
    probePath: string;
    info: GitWorktreeInfo | null;
  }>,
  currentProjects: readonly ProjectInfo[],
): Record<string, GitWorktreeInfo> {
  const openPaths = new Set(
    currentProjects.map((project) => normalizePath(project.root_path)),
  );
  const next: Record<string, GitWorktreeInfo> = { ...prev };

  const staleRepoByPath = new Map<string, string>();
  for (const [repoRoot, info] of Object.entries(prev)) {
    for (const wt of info.worktrees) {
      staleRepoByPath.set(normalizePath(wt.path), repoRoot);
    }
  }

  for (const { probePath, info } of probedResults) {
    const normProbe = normalizePath(probePath);
    if (info) {
      const repoRoot = normalizePath(info.repo_root);
      const oldRepoRoot = staleRepoByPath.get(normProbe);
      if (oldRepoRoot && oldRepoRoot !== repoRoot) {
        delete next[oldRepoRoot];
      }
      next[repoRoot] = {
        ...info,
        repo_root: repoRoot,
        worktrees: info.worktrees.map((wt) => ({
          ...wt,
          path: normalizePath(wt.path),
        })),
      };
    } else {
      const oldRepoRoot = staleRepoByPath.get(normProbe);
      if (oldRepoRoot) {
        delete next[oldRepoRoot];
      }
    }
  }

  for (const [repoRoot, info] of Object.entries(next)) {
    const hasOpenWorktree = selectableWorktrees(info).some((wt) =>
      openPaths.has(normalizePath(wt.path)),
    );
    if (!hasOpenWorktree) {
      delete next[repoRoot];
    }
  }

  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  if (prevKeys.length !== nextKeys.length) {
    return next;
  }
  for (const key of nextKeys) {
    const prevInfo = prev[key];
    if (!prevInfo || !sameWorktreeInfo(prevInfo, next[key])) {
      return next;
    }
  }
  return prev;
}

/**
 * Returns active worktree metadata when `activeProject` belongs to a multi-worktree repo.
 */
export function activeWorktreeContext(
  activeProject: ProjectInfo | null,
  worktreesByRepo: Readonly<Record<string, GitWorktreeInfo>>,
): ActiveWorktreeContext | null {
  if (!activeProject) {
    return null;
  }
  const lookup = buildWorktreeLookup(worktreesByRepo);
  const normRoot = normalizePath(activeProject.root_path);
  const match = lookup.get(normRoot);
  if (!match) {
    return null;
  }
  const entry = match.worktrees.find(
    (wt) => normalizePath(wt.path) === normRoot,
  );
  if (!entry) {
    return null;
  }
  return {
    repoRoot: normalizePath(match.info.repo_root),
    repoName: match.info.repo_name,
    worktreeName: entry.name,
    branchLabel: formatWorktreeBranchLabel(entry),
  };
}
