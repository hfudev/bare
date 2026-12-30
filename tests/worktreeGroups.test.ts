import assert from "node:assert/strict";
import test from "node:test";

import type {
  GitWorktree,
  GitWorktreeInfo,
  ProjectInfo,
} from "../src/lib/bareApi.ts";
import {
  activeWorktreeContext,
  buildSidebarProjectGroups,
  formatWorktreeBranchLabel,
  mergeWorktreeInfoMap,
  orderedOpenProjects,
  selectNextProjectAfterClose,
  selectRefreshProbePaths,
} from "../src/lib/worktreeGroups.ts";

function makeProject(
  id: string,
  name: string,
  root_path: string,
  terminal_count = 0,
): ProjectInfo {
  return {
    id,
    name,
    root_path,
    active_terminal_id: terminal_count > 0 ? `${id}-t1` : null,
    terminal_count,
  };
}

function makeWorktree(overrides: Partial<GitWorktree> & { path: string; name: string }): GitWorktree {
  return {
    branch: "main",
    head: "abc1234",
    is_main: false,
    is_bare: false,
    is_detached: false,
    is_prunable: false,
    exists: true,
    ...overrides,
  };
}

function makeRepoInfo(
  repo_root: string,
  repo_name: string,
  worktrees: GitWorktree[],
): GitWorktreeInfo {
  return { repo_root, repo_name, worktrees };
}

test("formats branch, detached SHA, and fallback labels", () => {
  assert.equal(
    formatWorktreeBranchLabel(
      makeWorktree({ path: "/r", name: "r", branch: "feat/menu" }),
    ),
    "feat/menu",
  );
  assert.equal(
    formatWorktreeBranchLabel(
      makeWorktree({
        path: "/r",
        name: "r",
        branch: null,
        head: "deadbee",
        is_detached: true,
      }),
    ),
    "@deadbee",
  );
  assert.equal(
    formatWorktreeBranchLabel(
      makeWorktree({
        path: "/r",
        name: "r",
        branch: null,
        head: null,
        is_detached: true,
      }),
    ),
    "detached",
  );
  assert.equal(
    formatWorktreeBranchLabel(
      makeWorktree({
        path: "/r",
        name: "r",
        branch: null,
        head: null,
        is_detached: false,
      }),
    ),
    "",
  );
});

test("groups linked worktrees under one repo node while keeping single/non-git/subdirs flat", () => {
  const repoMain = makeWorktree({
    path: "/code/bare",
    name: "bare",
    branch: "main",
    is_main: true,
  });
  const repoFeat = makeWorktree({
    path: "/wt/jellyfish",
    name: "jellyfish",
    branch: "hfudev/feat-bare-worktree-menu",
  });
  const repoDetached = makeWorktree({
    path: "/wt/skipjack",
    name: "skipjack",
    branch: null,
    head: "229e9ee",
    is_detached: true,
  });
  const bareMissing = makeWorktree({
    path: "/wt/missing",
    name: "missing",
    branch: "old",
    exists: false,
  });
  const barePrunable = makeWorktree({
    path: "/wt/prunable",
    name: "prunable",
    branch: "stale",
    is_prunable: true,
  });

  const singleRepo = makeRepoInfo("/code/solo", "solo", [
    makeWorktree({
      path: "/code/solo",
      name: "solo",
      branch: "main",
      is_main: true,
    }),
  ]);
  const bareOnlyRepo = makeRepoInfo("/code/hub.git", "hub", [
    makeWorktree({
      path: "/code/hub.git",
      name: "hub.git",
      branch: null,
      head: null,
      is_main: true,
      is_bare: true,
    }),
    makeWorktree({
      path: "/code/hub-main",
      name: "hub-main",
      branch: "main",
    }),
  ]);

  const worktreesByRepo: Record<string, GitWorktreeInfo> = {
    "/code/bare": makeRepoInfo("/code/bare", "bare", [
      repoMain,
      repoFeat,
      repoDetached,
      bareMissing,
      barePrunable,
    ]),
    "/code/solo": singleRepo,
    "/code/hub.git": bareOnlyRepo,
  };

  // Linked worktree appears first in projects; repo group stays in that slot with zero duplicates.
  const projects = [
    makeProject("pFeat", "jellyfish", "/wt/jellyfish", 2),
    makeProject("pPlain", "notes", "/docs/notes", 1),
    makeProject("pMain", "bare", "/code/bare", 1),
    makeProject("pSub", "src-tauri", "/code/bare/src-tauri", 0),
    makeProject("pSolo", "solo", "/code/solo", 3),
    makeProject("pHub", "hub-main", "/code/hub-main", 1),
  ];

  const groups = buildSidebarProjectGroups(
    projects,
    worktreesByRepo,
    "pFeat",
    {},
  );
  assert.equal(groups.length, 5);

  assert.equal(groups[0].isMultiWorktree, true);
  assert.equal(groups[0].name, "bare");
  assert.equal(groups[0].repoRoot, "/code/bare");
  assert.equal(groups[0].isActive, true);
  assert.equal(groups[0].primaryProject.id, "pFeat");
  assert.equal(groups[0].terminalCount, 3);
  assert.deepEqual(
    groups[0].worktrees.map((entry) => entry.worktree.name),
    ["bare", "jellyfish", "skipjack"],
  );
  assert.deepEqual(
    groups[0].openProjects.map((project) => project.id),
    ["pMain", "pFeat"],
  );
  assert.equal(groups[0].activeWorktree?.worktree.name, "jellyfish");

  assert.equal(groups[1].isMultiWorktree, false);
  assert.equal(groups[1].name, "notes");

  // Subdirectory inside a worktree must not collapse into the repo group.
  assert.equal(groups[2].isMultiWorktree, false);
  assert.equal(groups[2].name, "src-tauri");

  assert.equal(groups[3].isMultiWorktree, false);
  assert.equal(groups[3].name, "solo");

  // Bare repo with only one selectable worktree stays flat.
  assert.equal(groups[4].isMultiWorktree, false);
  assert.equal(groups[4].name, "hub-main");

  assert.deepEqual(
    orderedOpenProjects(groups).map((project) => project.id),
    ["pMain", "pFeat", "pPlain", "pSub", "pSolo", "pHub"],
  );
});

test("primaryProject prefers active, then remembered last active, then first open worktree", () => {
  const worktreesByRepo = {
    "/code/bare": makeRepoInfo("/code/bare", "bare", [
      makeWorktree({
        path: "/code/bare",
        name: "bare",
        branch: "main",
        is_main: true,
      }),
      makeWorktree({
        path: "/wt/a",
        name: "a",
        branch: "feat/a",
      }),
      makeWorktree({
        path: "/wt/b",
        name: "b",
        branch: "feat/b",
      }),
    ]),
  };
  const projects = [
    makeProject("pMain", "bare", "/code/bare"),
    makeProject("pA", "a", "/wt/a"),
    makeProject("pOther", "other", "/other"),
  ];

  const withRemembered = buildSidebarProjectGroups(
    projects,
    worktreesByRepo,
    "pOther",
    { "/code/bare": "pA" },
  );
  assert.equal(withRemembered[0].primaryProject.id, "pA");

  const withActive = buildSidebarProjectGroups(
    projects,
    worktreesByRepo,
    "pMain",
    { "/code/bare": "pA" },
  );
  assert.equal(withActive[0].primaryProject.id, "pMain");

  const withoutRemembered = buildSidebarProjectGroups(
    projects,
    worktreesByRepo,
    "pOther",
    {},
  );
  assert.equal(withoutRemembered[0].primaryProject.id, "pMain");
});

test("selectNextProjectAfterClose handles sibling worktree, full group, and inactive closes", () => {
  const worktreesByRepo = {
    "/code/bare": makeRepoInfo("/code/bare", "bare", [
      makeWorktree({
        path: "/code/bare",
        name: "bare",
        branch: "main",
        is_main: true,
      }),
      makeWorktree({
        path: "/wt/a",
        name: "a",
        branch: "feat/a",
      }),
    ]),
  };
  const projects = [
    makeProject("pMain", "bare", "/code/bare"),
    makeProject("pA", "a", "/wt/a"),
    makeProject("pOther", "other", "/other"),
  ];
  const groups = buildSidebarProjectGroups(projects, worktreesByRepo, "pA");

  // Closing active worktree switches to open sibling in same repo group.
  assert.equal(
    selectNextProjectAfterClose(["pA"], projects, groups, "pA")?.id,
    "pMain",
  );
  // Closing entire repo group jumps to next remaining project.
  assert.equal(
    selectNextProjectAfterClose(["pMain", "pA"], projects, groups, "pA")?.id,
    "pOther",
  );
  // Closing an inactive project keeps active project.
  assert.equal(
    selectNextProjectAfterClose(["pOther"], projects, groups, "pA")?.id,
    "pA",
  );
  // Closing everything returns null.
  assert.equal(
    selectNextProjectAfterClose(["pMain", "pA", "pOther"], projects, groups, "pA"),
    null,
  );
});

test("deduplicates refresh probes and preserves referential equality when unchanged", () => {
  const info = makeRepoInfo("/code/bare", "bare", [
    makeWorktree({
      path: "/code/bare",
      name: "bare",
      branch: "main",
      is_main: true,
    }),
    makeWorktree({
      path: "/wt/a",
      name: "a",
      branch: "feat/a",
    }),
  ]);
  const prev: Record<string, GitWorktreeInfo> = { "/code/bare": info };
  const projects = [
    makeProject("pMain", "bare", "/code/bare"),
    makeProject("pA", "a", "/wt/a"),
    makeProject("pNotes", "notes", "/notes"),
  ];

  // Prefers active worktree as the single probe for its repo.
  assert.deepEqual(selectRefreshProbePaths(projects, prev, "pA"), [
    "/wt/a",
    "/notes",
  ]);

  // Identical payload returns the exact same object reference.
  const unchanged = mergeWorktreeInfoMap(
    prev,
    [
      { probePath: "/wt/a", info: structuredClone(info) },
      { probePath: "/notes", info: null },
    ],
    projects,
  );
  assert.equal(unchanged, prev);

  // Removing all open projects of a repo prunes it.
  const pruned = mergeWorktreeInfoMap(prev, [], [makeProject("pNotes", "notes", "/notes")]);
  assert.deepEqual(pruned, {});

  // Returning null for a previously known repo removes it.
  const dropped = mergeWorktreeInfoMap(
    prev,
    [{ probePath: "/wt/a", info: null }],
    projects,
  );
  assert.deepEqual(dropped, {});

  // Active worktree context reports branch label only for multi-worktree repos.
  assert.deepEqual(activeWorktreeContext(projects[1], prev), {
    repoRoot: "/code/bare",
    repoName: "bare",
    worktreeName: "a",
    branchLabel: "feat/a",
  });
  assert.equal(activeWorktreeContext(projects[2], prev), null);
});
