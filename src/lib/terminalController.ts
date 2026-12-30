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

interface ProjectTerminalRecord {
  terminals: TerminalInfo[];
  activeTerminalId: string | null;
  /** True once any terminal has been observed, created, or explicitly emptied. */
  initialized: boolean;
  epoch: number;
  autoCreateInFlight: Promise<TerminalInfo | null> | null;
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

  private readonly projects = new Map<string, ProjectTerminalRecord>();
  private readonly closedProjects = new Set<string>();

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

  private getOrCreateRecord(projectId: string): ProjectTerminalRecord {
    let record = this.projects.get(projectId);
    if (!record) {
      record = {
        terminals: [],
        activeTerminalId: null,
        initialized: false,
        epoch: 0,
        autoCreateInFlight: null,
      };
      this.projects.set(projectId, record);
    }
    return record;
  }

  getState(): TerminalControllerState {
    const terminals = this.activeProjectId
      ? [...(this.projects.get(this.activeProjectId)?.terminals ?? [])]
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
      const record = this.getOrCreateRecord(project.id);
      if (record.activeTerminalId === null && project.active_terminal_id) {
        record.activeTerminalId = project.active_terminal_id;
      }
      if (project.terminal_count > 0) {
        record.initialized = true;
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
          const record = this.getOrCreateRecord(project.id);
          record.terminals = list;
          if (list.length > 0) {
            record.initialized = true;
          }
        }
        return;
      }

      const record = this.getOrCreateRecord(project.id);
      if (list.length > 0) {
        record.initialized = true;
        record.terminals = list;
      } else {
        const shouldAutoCreate =
          (options?.autoCreateDefault ?? true) && !record.initialized;

        if (shouldAutoCreate) {
          const created = await this.ensureDefaultTerminal(project);
          if (
            this.selectionVersion !== version ||
            this.activeProjectId !== project.id
          ) {
            return;
          }
          list = created
            ? (this.projects.get(project.id)?.terminals ?? [created])
            : [];
        } else {
          record.terminals = [];
          record.activeTerminalId = null;
          this.onProjectMetaMutated?.(project.id, 0, null);
        }
      }

      const remembered =
        this.projects.get(project.id)?.activeTerminalId ??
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
    const list = this.projects.get(projectId)?.terminals ?? [];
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

    const created = await this.spawnAndRecordTerminal(projectId, cwd);
    if (created && this.activeProjectId === projectId) {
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

    const record = this.getOrCreateRecord(projectId);
    record.epoch += 1;
    await this.api.killTerminal(terminalId);
    const remaining = await this.api.listTerminals(projectId);
    record.epoch += 1;

    if (this.closedProjects.has(projectId)) {
      return;
    }

    record.terminals = remaining;
    if (remaining.length === 0) {
      record.initialized = true;
    }

    const prevRemembered = record.activeTerminalId;
    const nextActive =
      prevRemembered &&
      prevRemembered !== terminalId &&
      remaining.some((term) => term.id === prevRemembered)
        ? prevRemembered
        : (remaining[0]?.id ?? null);
    record.activeTerminalId = nextActive;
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
    const record = this.projects.get(projectId);
    if (!record || !record.terminals.some((term) => term.id === next.terminal_id)) {
      return false;
    }

    this.snapshot = next;
    record.terminals = record.terminals.map((term) =>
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
    this.projects.delete(projectId);
  }

  disconnect(): void {
    void this.enqueueSubscribe(null, 0);
  }

  private emitState(): void {
    this.onChange(this.getState());
  }

  private findTerminalProject(terminalId: string): string | null {
    for (const [projectId, record] of this.projects.entries()) {
      if (record.terminals.some((term) => term.id === terminalId)) {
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
      const record = this.getOrCreateRecord(projectId);
      if (record.autoCreateInFlight) {
        try {
          await record.autoCreateInFlight;
        } catch {
          // Let listTerminals observe server state and callers surface spawn errors.
        }
      }
      const epochBefore = record.epoch;
      const list = await this.api.listTerminals(projectId);
      lastList = list;
      if (epochBefore === record.epoch && !record.autoCreateInFlight) {
        return list;
      }
    }
    return lastList;
  }

  private async spawnAndRecordTerminal(
    projectId: string,
    cwd?: string,
  ): Promise<TerminalInfo | null> {
    const record = this.getOrCreateRecord(projectId);
    record.epoch += 1;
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

    const current = this.getOrCreateRecord(projectId);
    current.initialized = true;
    if (!current.terminals.some((term) => term.id === created.id)) {
      current.terminals = [...current.terminals, created];
    }
    current.activeTerminalId = created.id;
    current.epoch += 1;
    this.onProjectMetaMutated?.(projectId, current.terminals.length, created.id);
    return created;
  }

  private ensureDefaultTerminal(
    project: ProjectInfo,
  ): Promise<TerminalInfo | null> {
    const record = this.getOrCreateRecord(project.id);
    if (record.autoCreateInFlight) {
      return record.autoCreateInFlight;
    }

    const promise = this.spawnAndRecordTerminal(
      project.id,
      project.root_path,
    ).finally(() => {
      const current = this.projects.get(project.id);
      if (current) {
        current.autoCreateInFlight = null;
      }
    });

    record.autoCreateInFlight = promise;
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
      const record = this.getOrCreateRecord(projectId);
      record.activeTerminalId = terminalId;
      this.onProjectMetaMutated?.(
        projectId,
        record.terminals.length,
        terminalId,
      );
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
