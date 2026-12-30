import assert from "node:assert/strict";
import test from "node:test";

import type { ProjectInfo, TerminalInfo, TerminalSnapshot } from "../src/lib/bareApi.ts";
import {
  TerminalSessionController,
  type TerminalControllerApi,
  type TerminalControllerState,
} from "../src/lib/terminalController.ts";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeProject(
  id: string,
  name: string,
  root_path: string,
  active_terminal_id: string | null = null,
  terminal_count = 0,
): ProjectInfo {
  return { id, name, root_path, active_terminal_id, terminal_count };
}

function makeTerminal(
  id: string,
  project_id: string,
  cwd: string,
  title = "",
): TerminalInfo {
  return {
    id,
    project_id,
    title,
    cwd,
    cols: 80,
    rows: 24,
    alive: true,
    exit_code: null,
  };
}

function makeSnapshot(
  terminal_id: string,
  cwd: string,
  text: string,
  seq = 1,
): TerminalSnapshot {
  return {
    terminal_id,
    cols: 80,
    rows: 24,
    seq,
    cursor_row: 0,
    cursor_col: text.length,
    cursor_visible: true,
    title: "",
    cwd,
    alive: true,
    exit_code: null,
    scrollback_len: 0,
    scroll_offset: 0,
    lines: [
      {
        spans: [
          {
            start_col: 0,
            col_width: text.length,
            text,
            fg: { kind: "default" },
            bg: { kind: "default" },
            bold: false,
            italic: false,
            underline: false,
            inverse: false,
          },
        ],
      },
    ],
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function createFakeServer(initialProjects: readonly ProjectInfo[] = []) {
  const terminals = new Map<string, TerminalInfo[]>();
  const activeByProject = new Map<string, string | null>();
  const createCalls: Array<{
    projectId: string;
    cols: number;
    rows: number;
    cwd?: string;
  }> = [];
  const subscribeCalls: Array<{
    terminalId: string | null;
    scrollOffset: number;
  }> = [];
  const setActiveCalls: Array<{ projectId: string; terminalId: string }> = [];
  let nextTermSeq = 1;

  for (const project of initialProjects) {
    terminals.set(project.id, []);
    activeByProject.set(project.id, project.active_terminal_id);
  }

  let controllerRef: TerminalSessionController | null = null;
  let pushImmediateSnapshot = false;

  const seedTerminals = (projectId: string, list: TerminalInfo[]) => {
    terminals.set(projectId, [...list]);
  };

  const api: TerminalControllerApi = {
    async listTerminals(projectId) {
      return [...(terminals.get(projectId) ?? [])];
    },
    async createTerminal(projectId, cols, rows, cwd) {
      createCalls.push({ projectId, cols, rows, cwd });
      const id = `t${nextTermSeq++}`;
      const info = makeTerminal(id, projectId, cwd ?? `/fallback/${projectId}`);
      const list = [...(terminals.get(projectId) ?? []), info];
      terminals.set(projectId, list);
      activeByProject.set(projectId, id);
      return info;
    },
    async killTerminal(terminalId) {
      for (const [projectId, list] of terminals.entries()) {
        const next = list.filter((t) => t.id !== terminalId);
        if (next.length !== list.length) {
          terminals.set(projectId, next);
          if (activeByProject.get(projectId) === terminalId) {
            activeByProject.set(projectId, next[0]?.id ?? null);
          }
          break;
        }
      }
    },
    async setActiveTerminal(projectId, terminalId) {
      setActiveCalls.push({ projectId, terminalId });
      activeByProject.set(projectId, terminalId);
    },
    async subscribeTerminal(terminalId, scrollOffset) {
      subscribeCalls.push({ terminalId, scrollOffset });
      if (pushImmediateSnapshot && terminalId && controllerRef) {
        for (const list of terminals.values()) {
          const meta = list.find((t) => t.id === terminalId);
          if (meta) {
            controllerRef.receiveSnapshot(
              makeSnapshot(terminalId, meta.cwd, `screen:${meta.cwd}`),
            );
            break;
          }
        }
      }
    },
  };

  const states: TerminalControllerState[] = [];
  const metaUpdates: Array<{
    projectId: string;
    terminalCount: number;
    activeTerminalId: string | null;
  }> = [];

  const controller = new TerminalSessionController(api, {
    onChange: (state) => {
      states.push(state);
    },
    onProjectMetaMutated: (projectId, terminalCount, activeTerminalId) => {
      metaUpdates.push({ projectId, terminalCount, activeTerminalId });
    },
  });
  controllerRef = controller;
  controller.seedProjects(initialProjects);

  return {
    controller,
    api,
    states,
    metaUpdates,
    createCalls,
    subscribeCalls,
    setActiveCalls,
    terminals,
    activeByProject,
    seedTerminals,
    setPushImmediateSnapshot: (enabled: boolean) => {
      pushImmediateSnapshot = enabled;
    },
  };
}

test("accepts immediate snapshot pushed synchronously inside subscribeTerminal", async () => {
  const projA = makeProject("pA", "vm-updater", "/Users/dev/esp/vm-updater", "t1", 1);
  const projB = makeProject("pB", "ci-telemetry", "/Users/dev/esp/ci-telemetry", "t2", 1);
  const server = createFakeServer([projA, projB]);
  server.seedTerminals("pA", [makeTerminal("t1", "pA", projA.root_path)]);
  server.seedTerminals("pB", [makeTerminal("t2", "pB", projB.root_path)]);
  server.setPushImmediateSnapshot(true);

  await server.controller.activateProject(projA);
  assert.equal(server.controller.getState().activeTerminalId, "t1");
  assert.equal(server.controller.getState().snapshot?.cwd, projA.root_path);

  await server.controller.activateProject(projB);
  const state = server.controller.getState();
  assert.equal(state.activeProjectId, "pB");
  assert.equal(state.activeTerminalId, "t2");
  assert.equal(state.terminals.length, 1);
  assert.equal(state.terminals[0].id, "t2");
  assert.equal(state.snapshot?.terminal_id, "t2");
  assert.equal(state.snapshot?.cwd, projB.root_path);
});

test("clears previous snapshot immediately on switch and rejects stale snapshots", async () => {
  const projA = makeProject("pA", "vm-updater", "/Users/dev/esp/vm-updater", "t1", 1);
  const projB = makeProject("pB", "ci-telemetry", "/Users/dev/esp/ci-telemetry", "t2", 1);
  const pendingListB = deferred<TerminalInfo[]>();

  const base = createFakeServer([projA, projB]);
  base.seedTerminals("pA", [makeTerminal("t1", "pA", projA.root_path)]);
  const states: TerminalControllerState[] = [];
  const controller = new TerminalSessionController(
    {
      ...base.api,
      listTerminals: (projectId) =>
        projectId === "pB"
          ? pendingListB.promise
          : base.api.listTerminals(projectId),
    },
    { onChange: (state) => states.push(state) },
  );
  controller.seedProjects([projA, projB]);

  await controller.activateProject(projA);
  assert.equal(
    controller.receiveSnapshot(makeSnapshot("t1", projA.root_path, "vm-updater")),
    true,
  );
  assert.equal(controller.getState().snapshot?.terminal_id, "t1");

  const switchPromise = controller.activateProject(projB);
  const duringSwitch = controller.getState();
  assert.equal(duringSwitch.activeProjectId, "pB");
  assert.equal(duringSwitch.activeTerminalId, null);
  assert.equal(duringSwitch.snapshot, null);
  assert.equal(duringSwitch.loading, true);
  assert.equal(duringSwitch.terminals.length, 0);

  // Stale snapshot from Project A arriving while Project B listTerminals is pending is dropped.
  assert.equal(
    controller.receiveSnapshot(makeSnapshot("t1", projA.root_path, "stale-a")),
    false,
  );
  assert.equal(controller.getState().snapshot, null);

  pendingListB.resolve([makeTerminal("t2", "pB", projB.root_path)]);
  await switchPromise;

  assert.equal(controller.getState().activeTerminalId, "t2");
  assert.equal(controller.getState().loading, false);
  // Stale snapshot from Project A after Project B attaches is still dropped.
  assert.equal(
    controller.receiveSnapshot(makeSnapshot("t1", projA.root_path, "late-a")),
    false,
  );
  assert.equal(controller.getState().snapshot, null);
  assert.equal(
    controller.receiveSnapshot(makeSnapshot("t2", projB.root_path, "live-b")),
    true,
  );
  assert.equal(controller.getState().snapshot?.terminal_id, "t2");
});

test("remembers selected terminal tab independently per project across switches", async () => {
  const projA = makeProject("pA", "alpha", "/repo/alpha", "a1", 2);
  const projB = makeProject("pB", "beta", "/repo/beta", "b1", 2);
  const server = createFakeServer([projA, projB]);
  server.seedTerminals("pA", [
    makeTerminal("a1", "pA", projA.root_path),
    makeTerminal("a2", "pA", projA.root_path),
  ]);
  server.seedTerminals("pB", [
    makeTerminal("b1", "pB", projB.root_path),
    makeTerminal("b2", "pB", projB.root_path),
  ]);

  await server.controller.activateProject(projA);
  await server.controller.selectTerminal("a2");
  assert.equal(server.controller.getState().activeTerminalId, "a2");

  await server.controller.activateProject(projB);
  assert.equal(server.controller.getState().activeTerminalId, "b1");
  await server.controller.selectTerminal("b2");
  assert.equal(server.controller.getState().activeTerminalId, "b2");

  // Switching back with stale project metadata still restores the remembered tab.
  await server.controller.activateProject(projA);
  assert.equal(server.controller.getState().activeTerminalId, "a2");
  await server.controller.activateProject(projB);
  assert.equal(server.controller.getState().activeTerminalId, "b2");

  assert.deepEqual(server.setActiveCalls, [
    { projectId: "pA", terminalId: "a1" },
    { projectId: "pA", terminalId: "a2" },
    { projectId: "pB", terminalId: "b1" },
    { projectId: "pB", terminalId: "b2" },
    { projectId: "pA", terminalId: "a2" },
    { projectId: "pB", terminalId: "b2" },
  ]);
});

test("auto-opens one default shell rooted at project path on first open", async () => {
  const projA = makeProject("pA", "alpha", "/repo/alpha");
  const projB = makeProject("pB", "beta", "/repo/beta");
  const server = createFakeServer([projA, projB]);
  server.setPushImmediateSnapshot(true);

  await server.controller.activateProject(projA);
  assert.equal(server.createCalls.length, 1);
  assert.deepEqual(server.createCalls[0], {
    projectId: "pA",
    cols: 80,
    rows: 24,
    cwd: "/repo/alpha",
  });
  assert.equal(server.controller.getState().activeTerminalId, "t1");
  assert.equal(server.controller.getState().snapshot?.cwd, "/repo/alpha");

  await server.controller.activateProject(projB);
  assert.equal(server.createCalls.length, 2);
  assert.deepEqual(server.createCalls[1], {
    projectId: "pB",
    cols: 80,
    rows: 24,
    cwd: "/repo/beta",
  });
  assert.equal(server.controller.getState().activeTerminalId, "t2");
  assert.equal(server.controller.getState().snapshot?.cwd, "/repo/beta");

  // Switching back reuses existing shell instead of creating a duplicate.
  await server.controller.activateProject(projA);
  assert.equal(server.createCalls.length, 2);
  assert.equal(server.controller.getState().activeTerminalId, "t1");
});

test("deduplicates auto-creation under StrictMode double-invoke", async () => {
  const projA = makeProject("pA", "alpha", "/repo/alpha");
  const list1 = deferred<TerminalInfo[]>();
  const create1 = deferred<TerminalInfo>();
  let listCount = 0;
  const createdTerms: TerminalInfo[] = [];
  const createCalls: string[] = [];

  const controller = new TerminalSessionController(
    {
      async listTerminals() {
        listCount += 1;
        if (listCount === 1) {
          return list1.promise;
        }
        return [...createdTerms];
      },
      async createTerminal(projectId, _cols, _rows, cwd) {
        createCalls.push(`${projectId}:${cwd ?? ""}`);
        return create1.promise;
      },
      async killTerminal() {},
      async setActiveTerminal() {},
      async subscribeTerminal() {},
    },
    { onChange: () => {} },
  );
  controller.seedProjects([projA]);

  // First effect observes an empty project and begins spawning the default shell.
  const call1 = controller.activateProject(projA);
  list1.resolve([]);
  await flushMicrotasks();
  assert.equal(createCalls.length, 1);

  // Second StrictMode effect runs while createTerminal is still in flight; it must wait and reuse.
  const call2 = controller.activateProject(projA);
  await flushMicrotasks();
  assert.equal(createCalls.length, 1);

  const shell = makeTerminal("t1", "pA", projA.root_path);
  createdTerms.push(shell);
  create1.resolve(shell);

  await Promise.all([call1, call2]);
  assert.equal(createCalls.length, 1);
  assert.equal(controller.getState().activeProjectId, "pA");
  assert.equal(controller.getState().activeTerminalId, "t1");
  assert.equal(controller.getState().terminals.length, 1);

  // Also cover both StrictMode calls starting before either listTerminals resolves.
  const projB = makeProject("pB", "beta", "/repo/beta");
  const bList1 = deferred<TerminalInfo[]>();
  const bList2 = deferred<TerminalInfo[]>();
  const bCreate = deferred<TerminalInfo>();
  let bListCount = 0;
  const bCreated: TerminalInfo[] = [];
  const bCreateCalls: string[] = [];

  const controller2 = new TerminalSessionController(
    {
      async listTerminals() {
        bListCount += 1;
        if (bListCount === 1) {
          return bList1.promise;
        }
        if (bListCount === 2) {
          return bList2.promise;
        }
        return [...bCreated];
      },
      async createTerminal(projectId, _cols, _rows, cwd) {
        bCreateCalls.push(`${projectId}:${cwd ?? ""}`);
        return bCreate.promise;
      },
      async killTerminal() {},
      async setActiveTerminal() {},
      async subscribeTerminal() {},
    },
    { onChange: () => {} },
  );
  controller2.seedProjects([projB]);

  const bCall1 = controller2.activateProject(projB);
  const bCall2 = controller2.activateProject(projB);
  bList1.resolve([]);
  bList2.resolve([]);
  await flushMicrotasks();
  assert.equal(bCreateCalls.length, 1);

  const bShell = makeTerminal("tb1", "pB", projB.root_path);
  bCreated.push(bShell);
  bCreate.resolve(bShell);
  await Promise.all([bCall1, bCall2]);

  assert.equal(bCreateCalls.length, 1);
  assert.equal(controller2.getState().activeProjectId, "pB");
  assert.equal(controller2.getState().activeTerminalId, "tb1");
  assert.equal(controller2.getState().terminals.length, 1);
});

test("handles rapid project switches while default shell creation is in flight", async () => {
  const projA = makeProject("pA", "alpha", "/repo/alpha");
  const projB = makeProject("pB", "beta", "/repo/beta");
  const createA = deferred<TerminalInfo>();
  const createB = deferred<TerminalInfo>();
  const serverTerms = new Map<string, TerminalInfo[]>();
  const createCalls: string[] = [];

  const controller = new TerminalSessionController(
    {
      async listTerminals(projectId) {
        return [...(serverTerms.get(projectId) ?? [])];
      },
      async createTerminal(projectId, _cols, _rows, cwd) {
        createCalls.push(projectId);
        const target = projectId === "pA" ? createA : createB;
        const term = await target.promise;
        serverTerms.set(projectId, [...(serverTerms.get(projectId) ?? []), term]);
        return { ...term, cwd: cwd ?? term.cwd };
      },
      async killTerminal() {},
      async setActiveTerminal() {},
      async subscribeTerminal() {},
    },
    { onChange: () => {} },
  );
  controller.seedProjects([projA, projB]);

  const p1 = controller.activateProject(projA);
  await flushMicrotasks();
  const p2 = controller.activateProject(projB);
  await flushMicrotasks();

  // Even when Project A's shell finishes spawning last, Project B stays active.
  createB.resolve(makeTerminal("tb1", "pB", projB.root_path));
  await p2;
  createA.resolve(makeTerminal("ta1", "pA", projA.root_path));
  await p1;

  assert.equal(controller.getState().activeProjectId, "pB");
  assert.equal(controller.getState().activeTerminalId, "tb1");
  assert.deepEqual(createCalls, ["pA", "pB"]);

  // Switching back to Project A while another switch starts reuses in-flight spawn with no duplicate.
  const projC = makeProject("pC", "gamma", "/repo/gamma");
  const createC = deferred<TerminalInfo>();
  let cCalls = 0;
  const controller2 = new TerminalSessionController(
    {
      async listTerminals(projectId) {
        return [...(serverTerms.get(projectId) ?? [])];
      },
      async createTerminal(projectId) {
        if (projectId === "pC") {
          cCalls += 1;
          const term = await createC.promise;
          serverTerms.set("pC", [term]);
          return term;
        }
        throw new Error(`unexpected create for ${projectId}`);
      },
      async killTerminal() {},
      async setActiveTerminal() {},
      async subscribeTerminal() {},
    },
    { onChange: () => {} },
  );
  controller2.seedProjects([projB, projC]);

  const c1 = controller2.activateProject(projC);
  await flushMicrotasks();
  const bBack = controller2.activateProject(projB);
  await flushMicrotasks();
  const c2 = controller2.activateProject(projC);
  await flushMicrotasks();

  createC.resolve(makeTerminal("tc1", "pC", projC.root_path));
  await Promise.all([c1, bBack, c2]);

  assert.equal(cCalls, 1);
  assert.equal(controller2.getState().activeProjectId, "pC");
  assert.equal(controller2.getState().activeTerminalId, "tc1");
});

test("does not respawn after explicit close of last terminal, allows + New, and resets on project close", async () => {
  const projA = makeProject("pA", "alpha", "/repo/alpha");
  const projB = makeProject("pB", "beta", "/repo/beta");
  const server = createFakeServer([projA, projB]);

  await server.controller.activateProject(projA);
  assert.equal(server.createCalls.length, 1);
  assert.equal(server.controller.getState().activeTerminalId, "t1");

  // Explicitly closing the last terminal leaves the project empty without respawning.
  await server.controller.killTerminal("t1");
  assert.equal(server.createCalls.length, 1);
  assert.equal(server.controller.getState().terminals.length, 0);
  assert.equal(server.controller.getState().activeTerminalId, null);

  // Switching away and back still respects the explicit close.
  await server.controller.activateProject(projB);
  assert.equal(server.createCalls.length, 2);
  await server.controller.activateProject(projA);
  assert.equal(server.createCalls.length, 2);
  assert.equal(server.controller.getState().terminals.length, 0);
  assert.equal(server.controller.getState().activeTerminalId, null);

  // Manual + New works cleanly.
  const manual = await server.controller.createTerminalForActiveProject(
    projA.root_path,
  );
  assert.ok(manual);
  assert.equal(server.createCalls.length, 3);
  assert.equal(server.controller.getState().activeTerminalId, manual.id);

  // Closing the project and reopening it treats it as a fresh open and auto-creates a shell.
  await server.controller.killTerminal(manual.id);
  assert.equal(server.controller.getState().terminals.length, 0);
  server.controller.onProjectClosed("pA");
  await server.controller.activateProject(projA);
  assert.equal(server.createCalls.length, 4);
  assert.equal(server.controller.getState().terminals.length, 1);
});

test("closing a non-active tab and background mutations do not clobber active project", async () => {
  const projA = makeProject("pA", "alpha", "/repo/alpha", "a1", 2);
  const projB = makeProject("pB", "beta", "/repo/beta", "b1", 1);
  const server = createFakeServer([projA, projB]);
  server.seedTerminals("pA", [
    makeTerminal("a1", "pA", projA.root_path),
    makeTerminal("a2", "pA", projA.root_path),
  ]);
  server.seedTerminals("pB", [makeTerminal("b1", "pB", projB.root_path)]);

  await server.controller.activateProject(projA);
  server.controller.receiveSnapshot(
    makeSnapshot("a1", projA.root_path, "keep-a1"),
  );

  // Closing non-active tab a2 keeps a1 and its snapshot intact.
  await server.controller.killTerminal("a2");
  assert.equal(server.controller.getState().activeTerminalId, "a1");
  assert.equal(server.controller.getState().snapshot?.terminal_id, "a1");
  assert.deepEqual(
    server.controller.getState().terminals.map((t) => t.id),
    ["a1"],
  );

  // Background create for Project A finishing after switching to Project B does not hijack B.
  const delayedCreate = deferred<TerminalInfo>();
  const delayedKill = deferred<void>();
  const controller = new TerminalSessionController(
    {
      async listTerminals(projectId) {
        return [...(server.terminals.get(projectId) ?? [])];
      },
      async createTerminal(projectId, _cols, _rows, cwd) {
        const term = await delayedCreate.promise;
        server.terminals.set(projectId, [
          ...(server.terminals.get(projectId) ?? []),
          { ...term, cwd: cwd ?? term.cwd },
        ]);
        return term;
      },
      async killTerminal() {
        await delayedKill.promise;
      },
      async setActiveTerminal() {},
      async subscribeTerminal() {},
    },
    { onChange: () => {} },
  );
  controller.seedProjects([projA, projB]);

  await controller.activateProject(projA);
  const bgCreate = controller.createTerminalForActiveProject(projA.root_path);
  const bgKill = controller.killTerminal("a1");
  await controller.activateProject(projB);

  delayedCreate.resolve(makeTerminal("a3", "pA", projA.root_path));
  delayedKill.resolve();
  await Promise.all([bgCreate, bgKill]);

  assert.equal(controller.getState().activeProjectId, "pB");
  assert.equal(controller.getState().activeTerminalId, "b1");
});

test("serializes subscriptions, waits for listener readiness, and drops superseded disconnect", async () => {
  const projA = makeProject("pA", "alpha", "/repo/alpha", "t1", 1);
  const ready = deferred<void>();
  const server = createFakeServer([projA]);
  server.seedTerminals("pA", [makeTerminal("t1", "pA", projA.root_path)]);
  server.controller.setSnapshotListenerReady(ready.promise);

  server.controller.disconnect();
  const activation = server.controller.activateProject(projA);
  await flushMicrotasks();
  assert.equal(server.subscribeCalls.length, 0);

  ready.resolve();
  await activation;
  assert.deepEqual(server.subscribeCalls, [
    { terminalId: "t1", scrollOffset: 0 },
  ]);
});
