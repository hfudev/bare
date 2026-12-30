import type { ProjectInfo, TerminalInfo, TerminalSnapshot } from "./bareApi";

export interface TerminalControllerApi {
  listTerminals: (projectId: string) => Promise<TerminalInfo[]>;
  createTerminal: (
    projectId: string,
    cols: number,
    rows: number,
    cwd?: string,
  ) => Promise<TerminalInfo>;
  killTerminal: (terminalId: string) => Promise<void>;
  setActiveTerminal: (projectId: string, terminalId: string) => Promise<void>;
  subscribeTerminal: (
    terminalId: string | null,
    scrollOffset: number,
  ) => Promise<void>;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface TerminalControllerState {
  activeProjectId: string | null;
  activeTerminalId: string | null;
  terminals: TerminalInfo[];
  snapshot: TerminalSnapshot | null;
  scrollOffset: number;
  loading: boolean;
}

export interface TerminalControllerCallbacks {
  onChange: (state: TerminalControllerState) => void;
  onProjectMetaMutated?: (
    projectId: string,
    terminalCount: number,
    activeTerminalId: string | null,
  ) => void;
}

export const INITIAL_TERMINAL_CONTROLLER_STATE: TerminalControllerState = {
  activeProjectId: null,
  activeTerminalId: null,
  terminals: [],
  snapshot: null,
  scrollOffset: 0,
  loading: false,
};

const DEFAULT_SIZE: TerminalSize = { cols: 80, rows: 24 };
const MAX_LIST_RETRIES = 4;

interface SubscriptionTarget {
  terminalId: string | null;
  scrollOffset: number;
}

/**
 * Authoritative client-side coordinator for project-scoped terminals, snapshots,
 * serialized `subscribeTerminal` calls, and deduplicated first-open default shells.
 *
 * All selection state is updated synchronously before awaiting IPC so incoming
 * snapshot events pushed immediately over a local socket are never dropped against
 * a stale React render ref.
 */
export class TerminalSessionController {
  private readonly api: TerminalControllerApi;
  private readonly onChange: (state: TerminalControllerState) => void;
  private readonly onProjectMetaMutated:
    | ((
        projectId: string,
        terminalCount: number,
        activeTerminalId: string | null,
      ) => void)
    | undefined;

  private activeProjectId: string | null = null;
  private activeTerminalId: string | null = null;
  private snapshot: TerminalSnapshot | null = null;
  private scrollOffset = 0;
  private loading = false;
  private selectionVersion = 0;
  private defaultSize: TerminalSize = { ...DEFAULT_SIZE };

  private readonly terminalsByProject = new Map<string, TerminalInfo[]>();
  private readonly activeTerminalByProject = new Map<string, string | null>();
  private readonly seenTerminalProjects = new Set<string>();
  private readonly explicitlyEmptiedProjects = new Set<string>();
  private readonly closedProjects = new Set<string>();
  private readonly autoCreateInFlight = new Map<
    string,
    Promise<TerminalInfo | null>
  >();
  private readonly mutationEpoch = new Map<string, number>();

  private snapshotListenerReady: Promise<void> = Promise.resolve();
  private subscribeInFlight = false;
  private hasDesiredSubscription = false;
  private desiredSubscription: SubscriptionTarget = {
    terminalId: null,
    scrollOffset: 0,
  };
  private subscribeWaiters: Array<() => void> = [];

  constructor(
    api: TerminalControllerApi,
    callbacks: TerminalControllerCallbacks,
  ) {
    this.api = api;
    this.onChange = callbacks.onChange;
    this.onProjectMetaMutated = callbacks.onProjectMetaMutated;
  }

  getState(): TerminalControllerState {
    const terminals = this.activeProjectId
      ? [...(this.terminalsByProject.get(this.activeProjectId) ?? [])]
      : [];
    return {
      activeProjectId: this.activeProjectId,
      activeTerminalId: this.activeTerminalId,
      terminals,
      snapshot: this.snapshot,
      scrollOffset: this.scrollOffset,
      loading: this.loading,
    };
  }

  setDefaultSize(size: TerminalSize): void {
    if (size.cols > 0 && size.rows > 0) {
      this.defaultSize = {
        cols: Math.round(size.cols),
        rows: Math.round(size.rows),
      };
    }
  }

  setSnapshotListenerReady(promise: Promise<void>): void {
    this.snapshotListenerReady = promise;
  }

  seedProjects(projects: readonly ProjectInfo[]): void {
    for (const project of projects) {
      this.closedProjects.delete(project.id);
      if (
        !this.activeTerminalByProject.has(project.id) &&
        project.active_terminal_id
      ) {
        this.activeTerminalByProject.set(project.id, project.active_terminal_id);
      }
      if (project.terminal_count > 0) {
        this.seenTerminalProjects.add(project.id);
        this.explicitlyEmptiedProjects.delete(project.id);
      }
    }
  }

  async activateProject(
    project: ProjectInfo | null,
    options?: { autoCreateDefault?: boolean },
  ): Promise<void> {
    const version = ++this.selectionVersion;
    if (!project) {
      this.activeProjectId = null;
      this.activeTerminalId = null;
      this.snapshot = null;
      this.scrollOffset = 0;
      this.loading = false;
      this.emitState();
      await this.enqueueSubscribe(null, 0);
      return;
    }

    this.closedProjects.delete(project.id);
    const switchingProject = this.activeProjectId !== project.id;
    this.activeProjectId = project.id;

    if (switchingProject) {
      this.activeTerminalId = null;
      this.snapshot = null;
      this.scrollOffset = 0;
      this.loading = true;
      this.emitState();
      void this.enqueueSubscribe(null, 0);
    } else if (this.activeTerminalId === null) {
      this.loading = true;
      this.emitState();
    }

    try {
      let list = await this.fetchAuthoritativeTerminals(project.id);
      if (
        this.selectionVersion !== version ||
        this.activeProjectId !== project.id
      ) {
        if (!this.closedProjects.has(project.id)) {
          this.terminalsByProject.set(project.id, list);
          if (list.length > 0) {
            this.seenTerminalProjects.add(project.id);
            this.explicitlyEmptiedProjects.delete(project.id);
          }
        }
        return;
      }

      if (list.length > 0) {
        this.seenTerminalProjects.add(project.id);
        this.explicitlyEmptiedProjects.delete(project.id);
        this.terminalsByProject.set(project.id, list);
      } else {
        const shouldAutoCreate =
          (options?.autoCreateDefault ?? true) &&
          !this.explicitlyEmptiedProjects.has(project.id) &&
          !this.seenTerminalProjects.has(project.id);

        if (shouldAutoCreate) {
          const created = await this.ensureDefaultTerminal(project);
          if (
            this.selectionVersion !== version ||
            this.activeProjectId !== project.id
          ) {
            return;
          }
          list = created
            ? (this.terminalsByProject.get(project.id) ?? [created])
            : [];
        } else {
          this.terminalsByProject.set(project.id, []);
          this.activeTerminalByProject.set(project.id, null);
          this.onProjectMetaMutated?.(project.id, 0, null);
        }
      }

      const remembered =
        this.activeTerminalByProject.get(project.id) ??
        project.active_terminal_id ??
        null;
      const preferred =
        (remembered && list.find((term) => term.id === remembered)?.id) ??
        list[0]?.id ??
        null;

      this.loading = false;
      await this.activateTerminalInternal(project.id, preferred, 0, version);
    } catch (err) {
      if (this.selectionVersion === version) {
        this.loading = false;
        this.emitState();
      }
      throw err;
    }
  }

  async selectTerminal(terminalId: string): Promise<void> {
    const projectId = this.activeProjectId;
    if (!projectId) {
      return;
    }
    const list = this.terminalsByProject.get(projectId) ?? [];
    if (!list.some((term) => term.id === terminalId)) {
      return;
    }
    const version = ++this.selectionVersion;
    await this.activateTerminalInternal(projectId, terminalId, 0, version);
  }

  async createTerminalForActiveProject(
    cwd?: string,
  ): Promise<TerminalInfo | null> {
    const projectId = this.activeProjectId;
    if (!projectId) {
      return null;
    }

    this.bumpEpoch(projectId);
    const created = await this.api.createTerminal(
      projectId,
      this.defaultSize.cols,
      this.defaultSize.rows,
      cwd,
    );

    if (this.closedProjects.has(projectId)) {
      void this.api.killTerminal(created.id).catch(() => {});
      return null;
    }

    this.seenTerminalProjects.add(projectId);
    this.explicitlyEmptiedProjects.delete(projectId);

    const existing = this.terminalsByProject.get(projectId) ?? [];
    const nextList = existing.some((term) => term.id === created.id)
      ? existing
      : [...existing, created];
    this.terminalsByProject.set(projectId, nextList);
    this.activeTerminalByProject.set(projectId, created.id);
    this.bumpEpoch(projectId);
    this.onProjectMetaMutated?.(projectId, nextList.length, created.id);

    if (this.activeProjectId === projectId) {
      const version = ++this.selectionVersion;
      await this.activateTerminalInternal(projectId, created.id, 0, version);
    }
    return created;
  }

  async killTerminal(terminalId: string): Promise<void> {
    const projectId = this.findTerminalProject(terminalId);
    if (!projectId) {
      return;
    }

    this.bumpEpoch(projectId);
    await this.api.killTerminal(terminalId);
    const remaining = await this.api.listTerminals(projectId);
    this.bumpEpoch(projectId);

    if (this.closedProjects.has(projectId)) {
      return;
    }

    this.terminalsByProject.set(projectId, remaining);
    if (remaining.length === 0) {
      this.explicitlyEmptiedProjects.add(projectId);
      this.seenTerminalProjects.add(projectId);
    }

    const prevRemembered = this.activeTerminalByProject.get(projectId) ?? null;
    const nextActive =
      prevRemembered &&
      prevRemembered !== terminalId &&
      remaining.some((term) => term.id === prevRemembered)
        ? prevRemembered
        : (remaining[0]?.id ?? null);
    this.activeTerminalByProject.set(projectId, nextActive);
    this.onProjectMetaMutated?.(projectId, remaining.length, nextActive);

    if (this.activeProjectId === projectId) {
      const activeRemoved =
        this.activeTerminalId === terminalId ||
        (this.activeTerminalId !== null &&
          !remaining.some((term) => term.id === this.activeTerminalId));
      if (activeRemoved) {
        const version = ++this.selectionVersion;
        await this.activateTerminalInternal(projectId, nextActive, 0, version);
      } else {
        this.emitState();
      }
    }
  }

  receiveSnapshot(next: TerminalSnapshot): boolean {
    const projectId = this.activeProjectId;
    if (!projectId || this.activeTerminalId !== next.terminal_id) {
      return false;
    }
    const list = this.terminalsByProject.get(projectId);
    if (!list || !list.some((term) => term.id === next.terminal_id)) {
      return false;
    }

    this.snapshot = next;
    const updatedList = list.map((term) =>
      term.id === next.terminal_id
        ? {
            ...term,
            title: next.title,
            cwd: next.cwd,
            cols: next.cols,
            rows: next.rows,
            alive: next.alive,
            exit_code: next.exit_code,
          }
        : term,
    );
    this.terminalsByProject.set(projectId, updatedList);
    this.emitState();
    return true;
  }

  setScrollOffset(offset: number): void {
    if (!this.activeTerminalId) {
      return;
    }
    this.scrollOffset = offset;
    this.emitState();
    void this.enqueueSubscribe(this.activeTerminalId, offset);
  }

  onProjectClosed(projectId: string): void {
    this.closedProjects.add(projectId);
    this.seenTerminalProjects.delete(projectId);
    this.explicitlyEmptiedProjects.delete(projectId);
    this.activeTerminalByProject.delete(projectId);
    this.terminalsByProject.delete(projectId);
    this.mutationEpoch.delete(projectId);
  }

  disconnect(): void {
    void this.enqueueSubscribe(null, 0);
  }

  private emitState(): void {
    this.onChange(this.getState());
  }

  private bumpEpoch(projectId: string): void {
    const current = this.mutationEpoch.get(projectId) ?? 0;
    this.mutationEpoch.set(projectId, current + 1);
  }

  private findTerminalProject(terminalId: string): string | null {
    for (const [projectId, list] of this.terminalsByProject.entries()) {
      if (list.some((term) => term.id === terminalId)) {
        return projectId;
      }
    }
    return this.activeProjectId;
  }

  private async fetchAuthoritativeTerminals(
    projectId: string,
  ): Promise<TerminalInfo[]> {
    let lastList: TerminalInfo[] = [];
    for (let attempt = 0; attempt < MAX_LIST_RETRIES; attempt += 1) {
      const inFlight = this.autoCreateInFlight.get(projectId);
      if (inFlight) {
        try {
          await inFlight;
        } catch {
          // Let listTerminals observe server state and callers surface spawn errors.
        }
      }
      const epochBefore = this.mutationEpoch.get(projectId) ?? 0;
      const list = await this.api.listTerminals(projectId);
      lastList = list;
      const epochAfter = this.mutationEpoch.get(projectId) ?? 0;
      if (
        epochBefore === epochAfter &&
        !this.autoCreateInFlight.has(projectId)
      ) {
        return list;
      }
    }
    return lastList;
  }

  private ensureDefaultTerminal(
    project: ProjectInfo,
  ): Promise<TerminalInfo | null> {
    const existing = this.autoCreateInFlight.get(project.id);
    if (existing) {
      return existing;
    }

    this.bumpEpoch(project.id);
    const promise = this.api
      .createTerminal(
        project.id,
        this.defaultSize.cols,
        this.defaultSize.rows,
        project.root_path,
      )
      .then((created) => {
        if (this.closedProjects.has(project.id)) {
          void this.api.killTerminal(created.id).catch(() => {});
          return null;
        }
        this.seenTerminalProjects.add(project.id);
        this.explicitlyEmptiedProjects.delete(project.id);
        const list = this.terminalsByProject.get(project.id) ?? [];
        const nextList = list.some((term) => term.id === created.id)
          ? list
          : [...list, created];
        this.terminalsByProject.set(project.id, nextList);
        this.activeTerminalByProject.set(project.id, created.id);
        this.bumpEpoch(project.id);
        this.onProjectMetaMutated?.(project.id, nextList.length, created.id);
        return created;
      })
      .finally(() => {
        this.autoCreateInFlight.delete(project.id);
      });

    this.autoCreateInFlight.set(project.id, promise);
    return promise;
  }

  private async activateTerminalInternal(
    projectId: string | null,
    terminalId: string | null,
    scrollOffset: number,
    version: number,
  ): Promise<void> {
    if (this.selectionVersion !== version) {
      return;
    }

    this.activeTerminalId = terminalId;
    this.scrollOffset = scrollOffset;
    if (!terminalId || this.snapshot?.terminal_id !== terminalId) {
      this.snapshot = null;
    }

    if (projectId) {
      const list = this.terminalsByProject.get(projectId) ?? [];
      this.activeTerminalByProject.set(projectId, terminalId);
      this.onProjectMetaMutated?.(projectId, list.length, terminalId);
    }

    this.emitState();

    if (projectId && terminalId) {
      void this.api.setActiveTerminal(projectId, terminalId).catch(() => {});
    }

    await this.enqueueSubscribe(terminalId, scrollOffset);
  }

  private enqueueSubscribe(
    terminalId: string | null,
    scrollOffset: number,
  ): Promise<void> {
    this.desiredSubscription = { terminalId, scrollOffset };
    this.hasDesiredSubscription = true;

    const done = new Promise<void>((resolve) => {
      this.subscribeWaiters.push(resolve);
    });

    if (!this.subscribeInFlight) {
      this.subscribeInFlight = true;
      void this.drainSubscriptions();
    }

    return done;
  }

  private async drainSubscriptions(): Promise<void> {
    try {
      while (this.hasDesiredSubscription) {
        const next = this.desiredSubscription;
        this.hasDesiredSubscription = false;
        await this.snapshotListenerReady;
        if (this.hasDesiredSubscription) {
          continue;
        }
        try {
          await this.api.subscribeTerminal(next.terminalId, next.scrollOffset);
        } catch {
          // Swallow transient errors so subsequent subscriptions still drain.
        }
      }
    } finally {
      this.subscribeInFlight = false;
      const waiters = this.subscribeWaiters;
      this.subscribeWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
      if (this.hasDesiredSubscription) {
        this.subscribeInFlight = true;
        void this.drainSubscriptions();
      }
    }
  }
}
