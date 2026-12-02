import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { createInput, runSchema, type resumeInput, type Run } from "./contracts.ts";
import { boundOutput, completionEnvelope, OUTPUT_LIMIT, selectFinalOnly, selectOutput, type OutputSelection } from "./output.ts";
import { compareQueueOrder, extractOneSentenceSummary, queuePositions } from "./status.ts";
import {
  defaultSummarizer,
  SUMMARY_EXCERPT_LIMIT,
  SUMMARY_INTERVAL_MS,
  SUMMARY_MIN_INTERVAL_MS,
  type StatusSummarizer,
} from "./summarizer.ts";
import { SummaryScheduler } from "./summary-scheduler.ts";
import { declaresComplete, graceMsFor, noticeMessage, resumeMessage, scheduleTimeout, windDownMessage } from "./timeout.ts";
import { readRecentTurns, type TurnFacts } from "./transcript.ts";

const WORKING = ["starting", "running", "winding-down"] as const;
const WORKING_SQL = WORKING.map(status => `'${status}'`).join(", ");
const MAX_QUEUED_PER_ROOT = 64;
const MAX_SPAWN_ATTEMPTS = 3;
const CONTINUATION_GRACE_MS = 60_000;
const DEFAULT_QUIET_MS = 1_500;
const WOUND_DOWN = "Time limit reached; the worker wrapped up when asked but reported the task incomplete.";
const RESTATEMENT_PROMPT =
  "Your last reply was empty or unreadable, so your owner received no report. Reply now with your complete final report as a single message, and call no tools after it.";
const isWorking = (run: Run) => (WORKING as readonly string[]).includes(run.status);

interface SettingsValue {
  maxDepth: number;
  maxConcurrent: number;
  defaultTimeout: number;
}

export interface SubagentsOptions {
  summarizer?: StatusSummarizer;
  summaryMinIntervalMs?: number;
  quietMs?: number;
}

interface Harvest {
  selection: OutputSelection;
  latestTurn: TurnFacts | null;
  continuationLapsed?: string;
}

export class Subagents {
  private db;
  private locks = new Map<string, Promise<unknown>>();
  /** Worker threadId -> runId for agent-controlled working runs. */
  private watched = new Map<string, string>();
  /** Run IDs currently inside an active launch/spawn call. */
  private launching = new Set<string>();
  /** Roots scheduled for a microtask queue drain. */
  private pendingDrains = new Set<string>();
  private drainScheduled = false;
  private lastQueuedAt = 0;
  private summaries: SummaryScheduler;
  private summarizer: StatusSummarizer;
  private quietMs: number;
  private disposed = false;

  constructor(
    private bb: BbPluginApi,
    private settings: () => Promise<SettingsValue>,
    options: StatusSummarizer | SubagentsOptions = {},
  ) {
    const resolved: SubagentsOptions = typeof options === "function" ? { summarizer: options } : options;
    this.summarizer = resolved.summarizer ?? defaultSummarizer;
    this.quietMs = resolved.quietMs ?? (process.env.VITEST ? 0 : DEFAULT_QUIET_MS);
    const minIntervalMs = resolved.summaryMinIntervalMs ?? SUMMARY_MIN_INTERVAL_MS;

    this.db = bb.storage.database();
    bb.storage.migrate(this.db, [
      "CREATE TABLE runs (id TEXT PRIMARY KEY, data TEXT NOT NULL)",
      "CREATE INDEX runs_thread ON runs(json_extract(data, '$.threadId'))",
      "CREATE INDEX runs_root ON runs(json_extract(data, '$.rootThreadId'))",
      "CREATE INDEX runs_owner ON runs(json_extract(data, '$.ownerThreadId'))",
      "CREATE INDEX runs_status ON runs(json_extract(data, '$.status'))",
    ]);

    this.summaries = new SummaryScheduler({
      minIntervalMs,
      now: () => Date.now(),
      current: runId => {
        try {
          const run = this.get(runId);
          return run.control === "agent" && isWorking(run) ? run : undefined;
        } catch {
          return undefined;
        }
      },
      readOutput: async threadId => (await this.bb.sdk.threads.output({ threadId })).output ?? "",
      summarize: (run, excerpt) => this.summarize(run, excerpt),
      commit: (runId, basis, full, summary) => this.commitSummary(runId, basis, full, summary),
      warn: message => this.bb.log.warn(`Subagent summary: ${message}`),
    });

    this.reindex(
      this.query(`json_extract(data, '$.control') = 'agent' AND json_extract(data, '$.status') IN (${WORKING_SQL})`),
    );
  }

  private query(where: string, args: unknown[] = [], limit?: number): Run[] {
    return (
      this.db
        .prepare(`SELECT data FROM runs WHERE ${where} ORDER BY rowid DESC${limit ? ` LIMIT ${limit}` : ""}`)
        .all(...args) as { data: string }[]
    ).map(row => runSchema.parse(JSON.parse(row.data)));
  }

  get(id: string): Run {
    const row = this.db.prepare("SELECT data FROM runs WHERE id = ?").get(id) as { data: string } | undefined;
    if (!row) throw new Error("Subagent run not found.");
    return runSchema.parse(JSON.parse(row.data));
  }

  byThread(threadId: string) {
    return this.query("json_extract(data, '$.threadId') = ?", [threadId], 1)[0];
  }

  private track(run: Run) {
    if (run.threadId && run.control === "agent" && isWorking(run)) {
      this.watched.set(run.threadId, run.id);
    } else {
      if (run.threadId && this.watched.get(run.threadId) === run.id) {
        this.watched.delete(run.threadId);
      }
      this.summaries.forget(run.id);
    }
  }

  private reindex(runs: readonly Run[]) {
    const next = new Map<string, string>();
    for (const run of runs) {
      if (run.threadId && run.control === "agent" && isWorking(run)) {
        next.set(run.threadId, run.id);
      }
    }
    this.watched = next;
  }

  private save(run: Run, options?: { publish?: boolean }) {
    this.db
      .prepare("INSERT INTO runs (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data")
      .run(run.id, JSON.stringify(run));
    this.track(run);
    if (options?.publish !== false) {
      this.publishRunsChanged([run]);
    }
  }

  private publishRunsChanged(runs: readonly Pick<Run, "rootThreadId" | "ownerThreadId">[]) {
    const threadIds = new Set(runs.flatMap(run => [run.rootThreadId, run.ownerThreadId]));
    for (const threadId of threadIds) this.bb.realtime.publish("changed", { threadId });
  }

  async list(threadId: string) {
    const rawRuns = this.query(
      "(json_extract(data, '$.rootThreadId') = ? OR json_extract(data, '$.ownerThreadId') = ?) AND json_extract(data, '$.control') = 'agent'",
      [threadId, threadId],
      100,
    );
    const runs = await Promise.all(rawRuns.map(run => this.hydrateExecution(run)));
    return { runs };
  }

  private async hydrateExecution(run: Run): Promise<Run> {
    const updatedSummary = run.statusSummary
      ? run.statusSummary
      : extractOneSentenceSummary(run.output || run.error || run.task, run.title);
    if (run.providerId && run.model && run.reasoningLevel) {
      if (updatedSummary === run.statusSummary) return run;
      this.patchHydratedFields(run, { statusSummary: updatedSummary });
      return { ...run, statusSummary: updatedSummary };
    }
    const candidates = [run.threadId, run.ownerThreadId, run.rootThreadId].filter(
      (id, index, all): id is string => Boolean(id) && all.indexOf(id) === index,
    );
    let providerId = run.providerId;
    let model = run.model;
    let reasoningLevel = run.reasoningLevel;
    for (const candidateId of candidates) {
      if (!providerId) {
        try {
          const thread = await this.bb.sdk.threads.get({ threadId: candidateId });
          if (thread?.providerId) providerId = thread.providerId;
        } catch {
          // Try next candidate thread.
        }
      }
      if (!model || !reasoningLevel) {
        try {
          const defaults = await this.bb.sdk.threads.defaultExecutionOptions({ threadId: candidateId });
          if (defaults) {
            if (!model && defaults.model) model = defaults.model;
            if (!reasoningLevel && defaults.reasoningLevel) reasoningLevel = defaults.reasoningLevel;
          }
        } catch {
          // Try next candidate thread.
        }
      }
      if (providerId && model && reasoningLevel) break;
    }

    const patch: Record<string, string | null> = {};
    if (providerId !== run.providerId) patch.providerId = providerId;
    if (model !== run.model) patch.model = model;
    if (reasoningLevel !== run.reasoningLevel) patch.reasoningLevel = reasoningLevel;
    if (updatedSummary !== run.statusSummary) patch.statusSummary = updatedSummary;

    if (Object.keys(patch).length > 0) {
      this.patchHydratedFields(run, patch);
    }

    return {
      ...run,
      providerId,
      model,
      reasoningLevel,
      statusSummary: updatedSummary,
    };
  }

  /**
   * Patches only hydrated metadata fields in SQLite so an unlocked `list()`
   * hydration never overwrites concurrent status transitions.
   */
  private patchHydratedFields(run: Run, patch: Record<string, string | null>) {
    const entries = Object.entries(patch);
    if (entries.length === 0) return;
    const setters = entries.map(([key]) => `'$.${key}', ?`).join(", ");
    const values = entries.map(([, value]) => value);
    this.db.prepare(`UPDATE runs SET data = json_set(data, ${setters}) WHERE id = ?`).run(...values, run.id);
    this.publishRunsChanged([run]);
  }

  /** Per root thread: active background subagent counts, for sidebar row glyphs. */
  activeRoots() {
    const roots = new Map<string, { threadId: string; working: number; queued: number }>();
    for (const run of this.query(
      `json_extract(data, '$.control') = 'agent' AND json_extract(data, '$.status') IN (${WORKING_SQL}, 'queued')`,
    )) {
      const entry = roots.get(run.rootThreadId) ?? { threadId: run.rootThreadId, working: 0, queued: 0 };
      if (run.status === "queued") entry.queued++;
      else entry.working++;
      roots.set(run.rootThreadId, entry);
    }
    return [...roots.values()].map(({ threadId, working, queued }) =>
      queued > 0 ? { threadId, working, queued } : { threadId, working },
    );
  }

  private async serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    this.locks.set(id, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(id) === next) this.locks.delete(id);
    }
  }

  private owns(caller: string, run: Run): boolean {
    let owner = run.ownerThreadId;
    const visited = new Set<string>();
    while (!visited.has(owner)) {
      if (owner === caller) return true;
      visited.add(owner);
      const parent = this.byThread(owner);
      if (!parent) break;
      owner = parent.ownerThreadId;
    }
    return false;
  }

  private async summarize(run: Run, excerptSource = run.output): Promise<string> {
    return this.summarizer({
      title: run.title,
      task: run.task,
      status: run.status,
      error: run.error,
      excerpt: excerptSource.slice(-SUMMARY_EXCERPT_LIMIT),
    });
  }

  private commitSummary(runId: string, basis: Run, full: string, summary: string): Promise<boolean> {
    return this.serial(runId, async () => {
      if (this.disposed) return true;
      let fresh: Run;
      try {
        fresh = this.get(runId);
      } catch {
        return true;
      }
      if (fresh.control !== "agent" || !isWorking(fresh)) return true;
      if (fresh.status !== basis.status || fresh.resumeCount !== basis.resumeCount) return false;
      fresh.output = full.slice(0, OUTPUT_LIMIT);
      fresh.statusSummary = summary;
      fresh.summaryUpdatedAt = Date.now();
      this.save(fresh);
      return true;
    });
  }

  /** Fast synchronous entry for `experimental_thread.events`; ignores non-subagent threads in O(1). */
  noteThreadActivity(threadId: string): void {
    if (this.disposed) return;
    const runId = this.watched.get(threadId);
    if (runId) this.summaries.request(runId, threadId);
  }

  /** Clears a pending continuation marker when BB starts the worker's next turn. */
  observeActive(threadId: string): void {
    if (this.disposed) return;
    const runId = this.watched.get(threadId);
    if (!runId) return;
    void this.serial(runId, async () => {
      if (this.disposed) return;
      const run = this.get(runId);
      if (run.control !== "agent" || !isWorking(run)) return;
      if (run.status === "starting" && !run.pendingResume) {
        run.awaitingDispatch = null;
        this.startClock(run);
        run.statusSummary = "Working in the background.";
        run.summaryUpdatedAt = Date.now();
        this.save(run);
        return;
      }
      if (run.continuation) {
        run.continuation = null;
        run.statusSummary = "Working in its next turn.";
        run.summaryUpdatedAt = Date.now();
        this.save(run);
      }
    }).catch(cause => this.bb.log.warn(`Subagent active transition: ${String(cause)}`));
  }

  /** Starts the timeout clock when BB dispatches a held first or resumed turn. */
  observeMessageDispatched(entry: { id: string; threadId: string }): void {
    if (this.disposed) return;
    const runId = this.watched.get(entry.threadId);
    if (!runId) return;
    void this.serial(runId, async () => {
      if (this.disposed) return;
      const run = this.get(runId);
      if (run.control !== "agent" || !isWorking(run)) return;
      if (run.status === "starting" || (run.awaitingDispatch && run.awaitingDispatch === entry.id)) {
        run.awaitingDispatch = null;
        if (run.status === "starting" && !run.pendingResume) {
          this.startClock(run);
          run.statusSummary = "Working in the background.";
          run.summaryUpdatedAt = Date.now();
        }
        this.save(run);
      }
    }).catch(cause => this.bb.log.warn(`Subagent dispatch transition: ${String(cause)}`));
  }

  queuePositionFor(run: Pick<Run, "id" | "rootThreadId" | "status">): number | null {
    if (run.status !== "queued") return null;
    const queued = this.query(
      "json_extract(data, '$.rootThreadId') = ? AND json_extract(data, '$.control') = 'agent' AND json_extract(data, '$.status') = 'queued'",
      [run.rootThreadId],
    );
    return queuePositions(queued).get(run.id) ?? null;
  }

  status(caller: string, id?: string) {
    const root = this.byThread(caller)?.rootThreadId ?? caller;
    const allRootRuns = this.query("json_extract(data, '$.rootThreadId') = ?", [root]);
    const positions = queuePositions(allRootRuns);
    const runs = id
      ? [this.get(id)]
      : allRootRuns.filter(run => this.owns(caller, run)).slice(0, 100);
    if (runs.some(run => !this.owns(caller, run))) throw new Error("This subagent belongs to another thread.");
    return id
      ? runs.map(run => ({ ...run, queuePosition: positions.get(run.id) ?? null }))
      : runs.map(
          ({
            id: runId,
            title,
            status,
            control,
            threadId,
            depth,
            createdAt,
            queuedAt,
            admittedAt,
            error,
            outputWarning,
            statusSummary,
          }) => ({
            id: runId,
            title,
            status,
            control,
            threadId,
            depth,
            createdAt,
            queuedAt,
            admittedAt,
            queuePosition: positions.get(runId) ?? null,
            error,
            outputWarning,
            statusSummary,
          }),
        );
  }

  /**
   * Chooses the worker's reasoning level. A requested level must appear in the
   * selected model's catalog entry; an inherited level that the selected model
   * does not support falls back to that model's default. When the catalog cannot
   * confirm either way, the level passes through and spawn validates it.
   */
  private async resolveReasoningLevel(
    owner: { environmentId: string | null; providerId: string },
    model: string | undefined,
    input: z.infer<typeof createInput>,
    inherited: string | undefined,
  ): Promise<string | undefined> {
    const requested = input.reasoningLevel;
    if (!model || !owner.environmentId || (!requested && !input.model)) return requested ?? inherited;
    let entry;
    try {
      const catalog = await this.bb.sdk.providers.models({
        environmentId: owner.environmentId,
        providerId: owner.providerId,
      });
      if (catalog.modelLoadError === null) {
        entry = [...catalog.models, ...catalog.selectedOnlyModels].find(
          candidate => candidate.id === model || candidate.model === model,
        );
      }
    } catch (cause) {
      this.bb.log.warn(`Subagent model catalog: ${String(cause)}`);
    }
    if (!entry) return requested ?? inherited;
    const supported = entry.supportedReasoningEfforts.map(effort => effort.reasoningEffort);
    if (!requested) {
      return !inherited || supported.length === 0 || supported.includes(inherited)
        ? inherited
        : entry.defaultReasoningEffort;
    }
    if (supported.includes(requested)) return requested;
    const unverifiable = entry.reasoningDiscovery === "unknown" || requested === entry.defaultReasoningEffort;
    if (supported.length === 0 && unverifiable) return requested;
    throw new Error(
      `Reasoning level "${requested}" is not supported by ${owner.providerId}/${model}. Supported reasoning levels: ${
        supported.length > 0 ? supported.join(", ") : entry.defaultReasoningEffort
      }.`,
    );
  }

  /** Deadline fields for a budget of `timeoutMs` starting at `startedAt`; null means unlimited. */
  private budget(startedAt: number, timeoutMs: number | null) {
    if (timeoutMs === null || timeoutMs <= 0) {
      return { deadline: null, timeoutMs: null, graceDeadline: null, notices: [] as number[] };
    }
    const schedule = scheduleTimeout(startedAt, timeoutMs);
    return {
      deadline: schedule.deadline,
      timeoutMs,
      graceDeadline: null,
      notices: schedule.notices,
    };
  }

  /** Starts the run's execution clock once BB has accepted and started the turn. */
  private startClock(run: Run, now = Date.now()) {
    Object.assign(run, this.budget(now, run.timeoutMs), { status: "running" as const });
  }

  /** Monotonic queue timestamp so bursts within the same millisecond keep deterministic FIFO order across SQLite and UI. */
  private nextQueuedAt(now = Date.now()): number {
    this.lastQueuedAt = Math.max(now, this.lastQueuedAt + 1);
    return this.lastQueuedAt;
  }

  private queuedForRoot(rootThreadId: string): Run[] {
    const rows = this.db
      .prepare(
        `SELECT data FROM runs
         WHERE json_extract(data, '$.rootThreadId') = ?
           AND json_extract(data, '$.control') = 'agent'
           AND json_extract(data, '$.status') = 'queued'
         ORDER BY json_extract(data, '$.depth') DESC,
                  COALESCE(json_extract(data, '$.queuedAt'), json_extract(data, '$.createdAt')) ASC,
                  rowid ASC`,
      )
      .all(rootThreadId) as { data: string }[];
    return rows.map(row => runSchema.parse(JSON.parse(row.data)));
  }

  private workingForRoot(rootThreadId: string): Run[] {
    return this.query(
      `json_extract(data, '$.rootThreadId') = ? AND json_extract(data, '$.control') = 'agent' AND json_extract(data, '$.status') IN (${WORKING_SQL})`,
      [rootThreadId],
    );
  }

  /**
   * True when every working run in this root sits in the owner chain of at
   * least one queued run, indicating a nested-delegation deadlock risk.
   */
  private allSlotHoldersBlocked(working: readonly Run[], queued: readonly Run[]): boolean {
    if (working.length === 0 || queued.length === 0) return false;
    const byThread = new Map<string, Run>();
    for (const run of working) {
      if (run.threadId) byThread.set(run.threadId, run);
    }
    const ancestorsWithQueued = new Set<string>();
    for (const q of queued) {
      let owner = q.ownerThreadId;
      const seen = new Set<string>();
      while (owner && !seen.has(owner)) {
        seen.add(owner);
        ancestorsWithQueued.add(owner);
        const parent = byThread.get(owner) ?? this.byThread(owner);
        if (!parent) break;
        owner = parent.ownerThreadId;
      }
    }
    return working.every(run => run.threadId !== null && ancestorsWithQueued.has(run.threadId));
  }

  private claimInTx(rootThreadId: string, settings: SettingsValue): Run[] {
    if (this.disposed) return [];
    const working = this.workingForRoot(rootThreadId);
    const queue = this.queuedForRoot(rootThreadId);
    const claimed: Run[] = [];
    const now = Date.now();
    const breakerCeiling = settings.maxConcurrent + Math.max(0, settings.maxDepth - 1);

    while (queue.length > 0) {
      let pickIndex = -1;
      if (working.length < settings.maxConcurrent) {
        pickIndex = 0;
      } else if (working.length < breakerCeiling && this.allSlotHoldersBlocked(working, queue)) {
        const workingThreads = new Set(working.map(r => r.threadId).filter((id): id is string => Boolean(id)));
        pickIndex = queue.findIndex(r => workingThreads.has(r.ownerThreadId));
      } else {
        break;
      }
      if (pickIndex < 0) break;

      const [pick] = queue.splice(pickIndex, 1);
      if (!pick) break;
      pick.status = "starting";
      pick.admittedAt = now;
      pick.statusSummary = pick.pendingResume ? "Resuming worker thread." : "Starting worker thread.";
      pick.summaryUpdatedAt = now;
      this.save(pick, { publish: false });
      working.push(pick);
      claimed.push(pick);
    }
    return claimed;
  }

  private claim(rootThreadId: string, settings: SettingsValue): Run[] {
    if (this.disposed) return [];
    const claimed = this.db.transaction(() => this.claimInTx(rootThreadId, settings)).immediate();
    this.publishRunsChanged(claimed);
    return claimed;
  }

  private enqueue(run: Run, settings: SettingsValue): Run[] {
    const claimed = this.db
      .transaction(() => {
        const queued = this.db
          .prepare(
            `SELECT count(*) AS count FROM runs
             WHERE json_extract(data, '$.rootThreadId') = ?
               AND json_extract(data, '$.control') = 'agent'
               AND json_extract(data, '$.status') = 'queued'
               AND id != ?`,
          )
          .get(run.rootThreadId, run.id) as { count: number };
        if (queued.count >= MAX_QUEUED_PER_ROOT) {
          throw new Error(`Subagent queue for this thread is full (${MAX_QUEUED_PER_ROOT} waiting).`);
        }
        this.save(run, { publish: false });
        return this.claimInTx(run.rootThreadId, settings);
      })
      .immediate();
    this.publishRunsChanged([run, ...claimed]);
    return claimed;
  }

  private scheduleDrain(rootThreadId: string) {
    if (this.disposed) return;
    this.pendingDrains.add(rootThreadId);
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      const roots = [...this.pendingDrains];
      this.pendingDrains.clear();
      void this.drainRoots(roots).catch(cause => this.bb.log.warn(`Subagent drain: ${String(cause)}`));
    });
  }

  private async drainRoots(rootThreadIds: readonly string[]) {
    if (this.disposed || rootThreadIds.length === 0) return;
    const settings = await this.settings();
    for (const rootThreadId of rootThreadIds) {
      if (this.disposed) return;
      const claimed = this.claim(rootThreadId, settings);
      for (const run of claimed) {
        void this.launch(run, { inline: false }).catch(cause =>
          this.bb.log.warn(`Subagent background launch ${run.id}: ${String(cause)}`),
        );
      }
    }
  }

  async drainAll() {
    if (this.disposed) return;
    const queuedRuns = this.query(
      "json_extract(data, '$.control') = 'agent' AND json_extract(data, '$.status') = 'queued'",
    );
    if (queuedRuns.length === 0) return;

    // Cancel queued runs whose owner or root thread has been archived or deleted.
    const checked = new Map<string, boolean>();
    const isGone = async (threadId: string) => {
      if (checked.has(threadId)) return checked.get(threadId)!;
      try {
        const thread = await this.bb.sdk.threads.get({ threadId });
        const gone = Boolean(thread.archivedAt || thread.deletedAt);
        checked.set(threadId, gone);
        return gone;
      } catch {
        checked.set(threadId, false);
        return false;
      }
    };

    const roots = new Set<string>();
    for (const run of queuedRuns) {
      if (this.disposed) return;
      const ownerGone = (await isGone(run.ownerThreadId)) || (await isGone(run.rootThreadId));
      if (ownerGone) {
        await this.serial(run.id, async () => {
          const fresh = this.get(run.id);
          if (fresh.status !== "queued" || fresh.control !== "agent") return;
          this.cancelQueuedInPlace(fresh, "Owner thread archived before the subagent started.");
        });
      } else {
        roots.add(run.rootThreadId);
      }
    }

    await this.drainRoots([...roots]);
  }

  private cancelQueuedInPlace(run: Run, reason: string) {
    if (run.pendingResume) {
      run.status = run.pendingResume.previous;
      run.pendingResume = null;
      run.queuedAt = null;
      run.admittedAt = null;
      run.statusSummary = extractOneSentenceSummary(run.output || run.error || run.task, run.title);
      run.summaryUpdatedAt = Date.now();
      this.save(run);
      return;
    }
    run.status = "killed";
    run.error = reason;
    run.queuedAt = null;
    run.admittedAt = null;
    run.statusSummary = "Stopped before it started.";
    run.summaryUpdatedAt = Date.now();
    this.save(run);
  }

  async create(ownerThreadId: string, input: z.infer<typeof createInput>) {
    const owner = await this.bb.sdk.threads.get({ threadId: ownerThreadId });
    if (!owner.environmentId || owner.archivedAt || owner.deletedAt) {
      throw new Error("Subagents need an active thread with an existing environment.");
    }
    const parent = this.byThread(ownerThreadId);
    const depth = (parent?.depth ?? 0) + 1;
    const settings = await this.settings();
    if (depth > settings.maxDepth) throw new Error(`Maximum subagent depth (${settings.maxDepth}) reached.`);
    const defaults = await this.bb.sdk.threads.defaultExecutionOptions({ threadId: ownerThreadId });
    if (!defaults) throw new Error("The original thread has no resolved execution settings yet.");

    const rootThreadId = parent?.rootThreadId ?? ownerThreadId;
    const timeout = input.timeout ?? settings.defaultTimeout;
    const timeoutMs = timeout === 0 ? null : timeout * 1000;
    const now = Date.now();
    const title = input.title ?? input.task.slice(0, 80);
    const model = input.model ?? defaults.model;
    const reasoningLevel = await this.resolveReasoningLevel(owner, model, input, defaults.reasoningLevel);

    const run: Run = {
      id: randomUUID(),
      ownerThreadId,
      rootThreadId,
      threadId: null,
      title,
      task: input.task,
      depth,
      providerId: owner.providerId,
      model,
      reasoningLevel: reasoningLevel ?? null,
      statusSummary: extractOneSentenceSummary(input.task, `Queued worker thread for ${title}.`),
      summaryUpdatedAt: now,
      createdAt: now,
      queuedAt: this.nextQueuedAt(now),
      admittedAt: null,
      deadline: null,
      timeoutMs,
      graceDeadline: null,
      notices: [],
      resumeCount: 0,
      status: "queued",
      control: "agent",
      output: "",
      error: null,
      notifications: [],
      cleanupPending: false,
      launch: {
        projectId: owner.projectId,
        environmentId: owner.environmentId,
        permissionMode: defaults.permissionMode,
        serviceTier: defaults.serviceTier ?? null,
      },
      pendingResume: null,
      awaitingDispatch: null,
      spawnAttempts: 0,
      sinceSeq: 0,
      outputCheck: null,
      outputWarning: null,
      continuation: null,
      restatementRequested: false,
    };

    const claimed = this.enqueue(run, settings);
    const claimedSelf = claimed.find(candidate => candidate.id === run.id);
    for (const other of claimed) {
      if (other.id === run.id) continue;
      void this.launch(other, { inline: false }).catch(cause =>
        this.bb.log.warn(`Subagent background launch ${other.id}: ${String(cause)}`),
      );
    }
    if (claimedSelf) {
      return this.launch(claimedSelf, { inline: true });
    }
    return this.get(run.id);
  }

  private async launch(initial: Run, options: { inline: boolean }): Promise<Run> {
    return this.serial(initial.id, async () => {
      if (this.disposed) return this.get(initial.id);
      const run = this.get(initial.id);
      if (run.control !== "agent" || run.status !== "starting") return run;
      if (run.pendingResume) {
        return this.deliverResumeLocked(run, options);
      }
      return this.spawnWorkerLocked(run, options);
    });
  }

  private async spawnWorkerLocked(run: Run, options: { inline: boolean }): Promise<Run> {
    this.launching.add(run.id);
    try {
      const launch = run.launch;
      if (!launch) throw new Error("Missing launch parameters for queued subagent.");
      const child = await this.bb.sdk.threads.spawn({
        projectId: launch.projectId,
        environment: { type: "reuse", environmentId: launch.environmentId },
        lifecycleOwnerThreadId: run.rootThreadId,
        visibility: "hidden",
        prompt: run.task,
        title: run.title,
        pluginMetadata: { runId: run.id },
        providerId: run.providerId ?? undefined,
        model: run.model ?? undefined,
        reasoningLevel: run.reasoningLevel ?? undefined,
        permissionMode: launch.permissionMode as "accept-edits" | "auto" | "full",
        serviceTier: launch.serviceTier ?? undefined,
      });

      run.threadId = child.id;
      run.queuedAt = null;
      if (child.status === "pending") {
        run.status = "starting";
        run.statusSummary = "Waiting for BB to start the worker.";
      } else {
        this.startClock(run);
        run.statusSummary = extractOneSentenceSummary(run.task, `Working on ${run.title}.`);
      }
      run.summaryUpdatedAt = Date.now();
      this.save(run);

      if (child.status !== "pending") {
        await this.reconcileOne(run).catch(cause => this.bb.log.warn(`Subagent reconciliation: ${String(cause)}`));
      }
      return this.get(run.id);
    } catch (cause) {
      run.status = "failed";
      run.error = String(cause);
      run.statusSummary = extractOneSentenceSummary(run.error, run.title);
      run.summaryUpdatedAt = Date.now();
      this.save(run);
      if (run.threadId) {
        run.cleanupPending = true;
        this.save(run);
        await this.cleanup(run);
      }
      this.scheduleDrain(run.rootThreadId);
      if (options.inline) throw cause;
      this.queue(run, `Subagent ${JSON.stringify(run.title)} (${run.id}) failed to start: ${String(cause)}`);
      await this.notify(run);
      return this.get(run.id);
    } finally {
      this.launching.delete(run.id);
    }
  }

  private async deliverResumeLocked(run: Run, options: { inline: boolean }): Promise<Run> {
    if (!run.threadId || !run.pendingResume) throw new Error("Subagent resume state is incomplete.");
    const pending = run.pendingResume;
    const before = { ...run, status: pending.previous, pendingResume: null, queuedAt: null, admittedAt: null };
    this.launching.add(run.id);
    try {
      let sinceSeq: number | null = null;
      try {
        const latest = await this.bb.sdk.threads.events.list({
          threadId: run.threadId,
          order: "desc",
          limit: "1",
        });
        sinceSeq = latest[0]?.seq ?? 0;
      } catch {
        sinceSeq = null;
      }

      await this.bb.sdk.threads.unarchive({ threadId: run.threadId });
      const sent = await this.bb.sdk.threads.send({
        threadId: run.threadId,
        mode: "auto",
        input: [{ type: "text", text: resumeMessage(pending.previous, pending.message ?? undefined), mentions: [] }],
      });

      const now = Date.now();
      run.resumeCount += 1;
      run.error = null;
      run.cleanupPending = false;
      run.pendingResume = null;
      run.queuedAt = null;
      run.sinceSeq = sinceSeq;
      run.outputCheck = null;
      run.outputWarning = null;
      run.continuation = null;
      run.restatementRequested = false;

      if (sent && typeof sent === "object" && "delivery" in sent && sent.delivery === "queued") {
        run.status = "starting";
        run.awaitingDispatch = sent.queuedMessage?.id ?? "queued";
        run.deadline = null;
        run.graceDeadline = null;
        run.notices = [];
        run.statusSummary = "Waiting for BB to start the resumed worker.";
      } else {
        run.awaitingDispatch = null;
        this.startClock(run, now);
        run.statusSummary = "Resumed; continuing where it left off.";
      }
      run.summaryUpdatedAt = now;
      this.save(run);
      return this.get(run.id);
    } catch (cause) {
      // The worker never received the message: restore the settled run and release it again.
      Object.assign(run, before, { awaitingDispatch: null, cleanupPending: true });
      this.save(run);
      await this.cleanup(run).catch(failure => this.bb.log.warn(`Subagent resume rollback: ${String(failure)}`));
      this.scheduleDrain(run.rootThreadId);
      if (options.inline) throw cause;
      this.queue(run, `Subagent ${JSON.stringify(run.title)} (${run.id}) failed to resume: ${String(cause)}`);
      await this.notify(run);
      return this.get(run.id);
    } finally {
      this.launching.delete(run.id);
    }
  }

  private async cleanup(run: Run) {
    if (!run.threadId) return;
    try {
      await this.bb.sdk.threads.archive({ threadId: run.threadId });
    } finally {
      await this.bb.sdk.threads.stop({ threadId: run.threadId });
    }
    run.cleanupPending = false;
    this.save(run);
  }

  private queue(run: Run, text: string) {
    run.notifications.push(text);
    this.save(run);
  }

  private async notify(run: Run) {
    while (run.notifications.length) {
      const owner = await this.bb.sdk.threads.get({ threadId: run.ownerThreadId });
      if (owner.deletedAt || owner.archivedAt) {
        run.notifications = [];
        this.save(run);
        return;
      }
      await this.bb.sdk.threads.send({
        threadId: run.ownerThreadId,
        mode: "auto",
        input: [{ type: "text", text: run.notifications[0]!, mentions: [] }],
      });
      run.notifications.shift();
      this.save(run);
    }
  }

  private async harvest(run: Run, fallbackText?: string | null): Promise<Harvest> {
    if (!run.threadId) {
      return { selection: selectFinalOnly(fallbackText ?? run.output ?? null, run.task), latestTurn: null };
    }
    try {
      const window = await readRecentTurns(this.bb.sdk, run.threadId, run.sinceSeq);
      if (window.turns.length > 0) {
        return { selection: selectOutput(window, run.task), latestTurn: window.turns[0]! };
      }
    } catch (cause) {
      this.bb.log.warn(`Subagent transcript read: ${String(cause)}`);
    }
    let text: string | null = null;
    try {
      text = (await this.bb.sdk.threads.output({ threadId: run.threadId })).output;
    } catch (cause) {
      this.bb.log.warn(`Subagent output: ${String(cause)}`);
      text = fallbackText ?? null;
    }
    if ((text === null || text === "") && typeof fallbackText === "string" && fallbackText.trim()) {
      text = fallbackText;
    }
    return { selection: selectFinalOnly(text, run.task), latestTurn: null };
  }

  private applyHarvest(run: Run, harvest: Harvest) {
    const bounded = boundOutput(harvest.selection.text);
    run.output = bounded.text;
    run.outputCheck = {
      source: harvest.selection.source,
      final: harvest.selection.final,
      originalLength: bounded.originalLength,
      truncated: bounded.truncated,
    };
    const warnings = [harvest.selection.warning, harvest.continuationLapsed].filter((part): part is string =>
      Boolean(part && part.trim()),
    );
    run.outputWarning = warnings.length > 0 ? warnings.join(" ") : null;
  }

  private directoryContinuation(
    turn: TurnFacts | null,
    environmentId: string | null,
  ): { reason: "environment-directory"; detail: string | null } | null {
    if (!turn || turn.completion !== "completed" || !environmentId) return null;
    for (let i = turn.operations.length - 1; i >= 0; i--) {
      const op = turn.operations[i]!;
      if (op.operation !== "environment_directory_update" || op.status !== "completed") continue;
      if (op.metadata.nextEnvironmentId === environmentId) {
        const nextPath = typeof op.metadata.nextPath === "string" ? op.metadata.nextPath : null;
        return { reason: "environment-directory", detail: nextPath };
      }
    }
    return null;
  }

  private async queuedContinuation(
    run: Run,
    thread: { queuedMessageCount?: number },
  ): Promise<{ reason: "queued-message"; detail: string | null } | null> {
    if (!run.threadId || !(thread.queuedMessageCount && thread.queuedMessageCount > 0)) return null;
    try {
      const rows = await this.bb.sdk.threads.queuedMessages.list({ threadId: run.threadId });
      const now = Date.now();
      const pending = rows.some(row => {
        if (row.originPluginId === this.bb.pluginId) return false;
        if (row.state === "queued" || row.state === "waiting" || row.state === "claimed") return true;
        if (row.state === "scheduled") {
          return row.sendAt !== null && row.sendAt - now <= CONTINUATION_GRACE_MS;
        }
        return false;
      });
      return pending ? { reason: "queued-message", detail: null } : null;
    } catch (cause) {
      this.bb.log.warn(`Subagent queued-message check: ${String(cause)}`);
      return null;
    }
  }

  private async awaitContinuation(run: Run, harvest: Harvest): Promise<boolean> {
    if (!run.threadId) return false;
    const thread = await this.bb.sdk.threads.get({ threadId: run.threadId });
    const expected =
      thread.status !== "idle"
        ? { reason: "active" as const, detail: null }
        : this.directoryContinuation(harvest.latestTurn, thread.environmentId) ??
          (await this.queuedContinuation(run, thread));
    const turnId = harvest.latestTurn?.turnId ?? null;
    if (!expected) {
      run.continuation = null;
      return false;
    }
    const now = Date.now();
    if (
      run.continuation &&
      run.continuation.turnId === turnId &&
      expected.reason !== "active" &&
      now - run.continuation.since >= CONTINUATION_GRACE_MS
    ) {
      const lapsed =
        expected.reason === "environment-directory" && expected.detail
          ? `It moved to ${expected.detail} but its next turn never started.`
          : "An expected continuation turn never started.";
      run.continuation = null;
      harvest.continuationLapsed = lapsed;
      return false;
    }
    if (!run.continuation || run.continuation.turnId !== turnId) {
      run.continuation = { ...expected, turnId, since: now };
    }
    run.statusSummary =
      expected.reason === "environment-directory"
        ? `Moved to ${expected.detail ?? "new directory"}; continuing in its next turn.`
        : expected.reason === "active"
          ? "Continuing in its next turn."
          : "Continuing with its next queued turn.";
    run.summaryUpdatedAt = now;
    this.save(run);
    return true;
  }

  private needsRestatement(run: Run, harvest: Harvest): boolean {
    if (run.status !== "running" || run.restatementRequested || !run.threadId) return false;
    const { source, final } = harvest.selection;
    return (source === "none" || source === "final-only") && (final === "empty" || final === "garbled");
  }

  private async requestRestatement(run: Run, harvest: Harvest): Promise<void> {
    if (!run.threadId) {
      await this.finish(run, "completed", null, harvest);
      return;
    }
    run.restatementRequested = true;
    run.statusSummary = "Asked the worker to restate its report.";
    run.summaryUpdatedAt = Date.now();
    this.save(run);
    try {
      await this.bb.sdk.threads.send({
        threadId: run.threadId,
        mode: "auto",
        input: [{ type: "text", text: RESTATEMENT_PROMPT, mentions: [] }],
      });
    } catch (cause) {
      this.bb.log.warn(`Subagent restatement send: ${String(cause)}`);
      await this.finish(run, "completed", null, harvest);
    }
  }

  private cancelQueuedChildrenOf(ownerThreadId: string): number {
    const children = this.query(
      "json_extract(data, '$.ownerThreadId') = ? AND json_extract(data, '$.control') = 'agent' AND json_extract(data, '$.status') = 'queued'",
      [ownerThreadId],
    );
    if (children.length === 0) return 0;
    this.db
      .transaction(() => {
        for (const child of children) {
          this.cancelQueuedInPlace(child, "Owner subagent ended before this run started.");
        }
      })
      .immediate();
    return children.length;
  }

  private async finish(
    run: Run,
    status: Run["status"],
    error: string | null = null,
    preHarvest?: Harvest,
    fallbackText?: string | null,
  ) {
    run.status = status;
    run.error = error;
    run.cleanupPending = Boolean(run.threadId);
    run.graceDeadline = null;
    run.notices = [];
    run.continuation = null;
    run.awaitingDispatch = null;
    run.pendingResume = null;
    run.queuedAt = null;
    this.save(run);

    let harvest = preHarvest;
    try {
      if (status !== "completed" && run.threadId) {
        await this.bb.sdk.threads.stop({ threadId: run.threadId });
      }
      if (!harvest) {
        harvest = await this.harvest(run, fallbackText);
      }
      this.applyHarvest(run, harvest);
      const excerpt = harvest.selection.text || run.outputWarning || error || "";
      run.statusSummary = await this.summarize(run, excerpt);
      run.summaryUpdatedAt = Date.now();
    } finally {
      const cancelledChildren = run.threadId ? this.cancelQueuedChildrenOf(run.threadId) : 0;
      if (cancelledChildren > 0) {
        const note = `${cancelledChildren} queued subagent${cancelledChildren === 1 ? "" : "s"} it created ${
          cancelledChildren === 1 ? "was" : "were"
        } cancelled; resume ${cancelledChildren === 1 ? "it" : "them"} with subagent_resume.`;
        run.outputWarning = run.outputWarning ? `${run.outputWarning} ${note}` : note;
      }
      this.queue(run, completionEnvelope(run));
      await this.cleanup(run);
      this.scheduleDrain(run.rootThreadId);
    }
    await this.notify(run);
  }

  /** Settles a worker that went idle while winding down by the verdict in its wrap-up reply. */
  private async finishWoundDown(run: Run, harvest: Harvest) {
    this.applyHarvest(run, harvest);
    if (declaresComplete(harvest.selection.verdictText)) {
      await this.finish(run, "completed", null, harvest);
    } else {
      await this.finish(run, "timed-out", WOUND_DOWN, harvest);
    }
  }

  /** Settles a worker found idle unless it is about to continue on its own. */
  private async settleIdle(run: Run, lastAssistantText?: string | null, options?: { fromEvent?: boolean }) {
    if (options?.fromEvent && this.quietMs > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, this.quietMs));
      if (this.disposed) return;
      const fresh = this.get(run.id);
      if (fresh.control !== "agent" || !isWorking(fresh)) return;
      run = fresh;
    }
    const harvest = await this.harvest(run, lastAssistantText);
    if (await this.awaitContinuation(run, harvest)) return;
    if (this.needsRestatement(run, harvest)) {
      await this.requestRestatement(run, harvest);
      return;
    }
    if (run.status === "winding-down") {
      await this.finishWoundDown(run, harvest);
    } else {
      await this.finish(run, "completed", null, harvest);
    }
  }

  async settle(threadId: string, failed?: string, lastAssistantText?: string | null) {
    if (this.disposed) return;
    const runId = this.watched.get(threadId);
    if (!runId) return;
    await this.serial(runId, async () => {
      if (this.disposed) return;
      const run = this.get(runId);
      if (run.control !== "agent" || !isWorking(run)) return;
      if (failed) {
        await this.finish(run, "failed", failed, undefined, lastAssistantText);
      } else {
        await this.settleIdle(run, lastAssistantText, { fromEvent: true });
      }
    });
  }

  async kill(caller: string, id: string, reason: string) {
    return this.serial(id, async () => {
      const run = this.get(id);
      if (!this.owns(caller, run)) throw new Error("This subagent belongs to another thread.");
      if (run.control !== "agent") {
        throw new Error("The user detached this session; it cannot be killed by an agent.");
      }
      if (run.status === "queued") {
        const wasResume = Boolean(run.pendingResume);
        this.cancelQueuedInPlace(run, reason);
        if (!wasResume && caller !== run.ownerThreadId) {
          this.queue(
            run,
            `Subagent ${JSON.stringify(run.title)} (${run.id}) killed before starting. ${reason}`,
          );
          await this.notify(run);
        }
        return this.get(id);
      }
      if (isWorking(run)) await this.finish(run, "killed", reason);
      return this.get(id);
    });
  }

  /**
   * Detaches a background subagent from the subagents harness and converts its
   * worker thread into a visible child thread of its parent (`ownerThreadId`).
   */
  async detach(id: string) {
    return this.serial(id, async () => {
      const run = this.get(id);
      if (!run.threadId) {
        if (run.status === "queued") {
          throw new Error("This subagent is queued and has no session yet; kill it instead.");
        }
        throw new Error("Subagent is still starting.");
      }
      if (run.control !== "agent") {
        await this.notify(run);
        return { threadId: run.threadId };
      }
      await this.bb.sdk.threads.unarchive({ threadId: run.threadId });
      await this.bb.sdk.threads.update({
        threadId: run.threadId,
        visibility: "visible",
        parentThreadId: run.ownerThreadId,
      });
      const wasWorking = isWorking(run);
      if (run.pendingResume) {
        run.status = run.pendingResume.previous;
        run.pendingResume = null;
        run.queuedAt = null;
        run.admittedAt = null;
      }
      run.control = "user";
      run.deadline = null;
      run.graceDeadline = null;
      run.notices = [];
      run.continuation = null;
      run.awaitingDispatch = null;
      run.cleanupPending = false;
      this.queue(
        run,
        `The user detached subagent ${JSON.stringify(run.title)} (${run.id}) into child thread @thread:${run.threadId}.`,
      );
      if (wasWorking) this.scheduleDrain(run.rootThreadId);
      await this.notify(run);
      return { threadId: run.threadId };
    });
  }

  private async reconcileOne(initialRun: Run) {
    const run = await this.hydrateExecution(initialRun);
    if (run.status === "queued") return;
    if (this.launching.has(run.id)) return;

    if (!run.threadId) {
      if (run.status !== "starting") return;
      // A server crash can happen after spawn commits but before the returned ID is saved.
      let offset = 0;
      while (!run.threadId) {
        const page = await this.bb.sdk.threads.list({
          originPluginId: this.bb.pluginId,
          includeHidden: true,
          archived: false,
          limit: 100,
          offset,
        });
        for (const candidate of page) {
          const metadata = await this.bb.sdk.threads.getPluginMetadata({ threadId: candidate.id });
          if (metadata.runId === run.id) {
            run.threadId = candidate.id;
            if (candidate.status === "pending") {
              run.status = "starting";
              run.statusSummary = "Waiting for BB to start the worker.";
            } else {
              this.startClock(run);
            }
            this.save(run);
            break;
          }
        }
        if (page.length < 100) break;
        offset += 100;
      }
      if (!run.threadId) {
        if (run.launch && run.spawnAttempts < MAX_SPAWN_ATTEMPTS) {
          run.status = "queued";
          run.queuedAt = run.queuedAt ?? run.createdAt;
          run.admittedAt = null;
          run.spawnAttempts += 1;
          run.statusSummary = "Re-queued after interruption before worker attached.";
          run.summaryUpdatedAt = Date.now();
          this.save(run);
          this.scheduleDrain(run.rootThreadId);
          return;
        }
        run.status = "failed";
        run.error = "Interrupted before the worker thread was attached.";
        run.statusSummary = extractOneSentenceSummary(run.error, run.title);
        run.summaryUpdatedAt = Date.now();
        this.queue(run, `Subagent ${JSON.stringify(run.title)} (${run.id}) failed before its worker attached.`);
        this.scheduleDrain(run.rootThreadId);
        await this.notify(run);
        return;
      }
    }

    if (run.control !== "agent") {
      await this.notify(run);
      return;
    }
    if (!isWorking(run)) {
      if (run.cleanupPending) await this.cleanup(run);
      await this.notify(run);
      return;
    }

    const child = await this.bb.sdk.threads.get({ threadId: run.threadId });
    if (child.deletedAt) {
      run.status = "failed";
      run.error = "Worker thread deleted.";
      run.statusSummary = extractOneSentenceSummary(run.error, run.title);
      run.summaryUpdatedAt = Date.now();
      this.queue(run, `Subagent ${JSON.stringify(run.title)} (${run.id}) failed: worker thread deleted.`);
      this.scheduleDrain(run.rootThreadId);
      await this.notify(run);
      return;
    }

    // Recover a crash mid-resume while `pendingResume` is still set.
    if (run.status === "starting" && run.pendingResume) {
      if (child.archivedAt || child.status === "idle") {
        await this.deliverResumeLocked(run, { inline: false });
        return;
      }
      if (child.status === "active" || child.status === "starting") {
        run.pendingResume = null;
        run.resumeCount += 1;
        this.startClock(run);
        run.statusSummary = "Resumed; continuing where it left off.";
        run.summaryUpdatedAt = Date.now();
        this.save(run);
      }
    }

    if (child.archivedAt) {
      await this.finish(run, "killed", "Worker archived before completion.");
      return;
    }

    // While BB holds a first or resumed turn in its queue, do not settle or start the clock.
    if (run.awaitingDispatch) {
      let stillQueued = false;
      try {
        const rows = await this.bb.sdk.threads.queue.list({ threadId: run.threadId });
        stillQueued = rows.some(row => row.id === run.awaitingDispatch || row.threadId === run.threadId);
      } catch {
        stillQueued = child.status === "idle" && Boolean(child.queuedMessageCount && child.queuedMessageCount > 0);
      }
      if (stillQueued) return;
      run.awaitingDispatch = null;
      if (run.status === "starting") this.startClock(run);
      this.save(run);
    }

    if (run.status === "starting") {
      if (child.status === "pending") return;
      this.startClock(run);
      this.save(run);
    }

    // A worker that finished on its own before the clock ran out completed; one that
    // went idle while winding down did what it was asked.
    if (child.status === "idle") {
      await this.settleIdle(run);
      const updated = this.get(run.id);
      if (isWorking(updated)) await this.enforceTimeout(updated);
      return;
    }
    if (child.status === "error") {
      await this.finish(run, "failed", "Worker failed; inspect its transcript.");
      return;
    }
    if (await this.enforceTimeout(run)) return;

    if (Date.now() - Math.max(run.summaryUpdatedAt, this.summaries.unchangedAt(run.id)) >= SUMMARY_INTERVAL_MS) {
      this.summaries.request(run.id, run.threadId, { immediate: true });
    }
  }

  /**
   * Advances the timeout state machine: heads-up notices, the wind-down order at
   * the deadline, and the hard stop when the grace period ends. Returns whether
   * the run settled.
   */
  private async enforceTimeout(run: Run): Promise<boolean> {
    const now = Date.now();
    if (run.status === "winding-down") {
      if (run.graceDeadline === null || now < run.graceDeadline) return false;
      await this.finish(
        run,
        "timed-out",
        "Time limit reached; the worker did not wrap up within its grace period and was stopped.",
      );
      return true;
    }
    if (run.deadline === null) return false;
    if (now >= run.deadline) {
      const graceMs = run.timeoutMs === null ? 0 : graceMsFor(run.timeoutMs);
      if (!run.threadId || graceMs === 0) {
        await this.finish(run, "timed-out", "Subagent timeout exceeded.");
        return true;
      }
      // Record the wind-down before sending the order: delivering a steer to a worker in the
      // middle of a tool call can take many seconds, and the run should not read as running
      // while the worker is already being told to stop.
      run.status = "winding-down";
      run.graceDeadline = now + graceMs;
      run.notices = [];
      run.statusSummary = "Time limit reached; waiting for the worker to wrap up.";
      run.summaryUpdatedAt = now;
      this.save(run);
      try {
        await this.steer(run.threadId, windDownMessage(graceMs));
      } catch (cause) {
        this.bb.log.warn(`Subagent wind-down notice: ${String(cause)}`);
        await this.finish(run, "timed-out", "Subagent timeout exceeded; the worker could not be asked to wrap up.");
        return true;
      }
      // The order says "about <grace>": count that from delivery, not from the attempt.
      run.graceDeadline = Date.now() + graceMs;
      this.save(run);
      return false;
    }
    const due = run.notices.filter(at => at <= now);
    if (due.length > 0 && run.threadId && run.timeoutMs !== null) {
      // Several notices can fall due while the plugin was down; one message covers them all.
      run.notices = run.notices.filter(at => at > now);
      this.save(run);
      // Not awaited: a slow delivery must not hold up this run's lock or the other runs' checks.
      void this.steer(run.threadId, noticeMessage(run.deadline - now, run.timeoutMs, graceMsFor(run.timeoutMs))).catch(
        cause => this.bb.log.warn(`Subagent time notice: ${String(cause)}`),
      );
    }
    return false;
  }

  private async steer(threadId: string, text: string) {
    await this.bb.sdk.threads.send({
      threadId,
      mode: "steer-if-active",
      input: [{ type: "text", text, mentions: [] }],
    });
  }

  /**
   * Continues a settled worker in its existing session with a fresh time budget,
   * optionally steering it with new instructions. At capacity, the resume queues
   * cleanly and starts when a working slot frees.
   */
  async resume(caller: string, input: z.infer<typeof resumeInput>) {
    return this.serial(input.id, async () => {
      const run = this.get(input.id);
      if (!this.owns(caller, run)) throw new Error("This subagent belongs to another thread.");
      if (run.control !== "agent") throw new Error("The user detached this session; it cannot be resumed by an agent.");
      if (run.status === "queued") {
        throw new Error(
          run.pendingResume
            ? "This subagent is already queued to resume."
            : "This subagent is queued and has not started yet.",
        );
      }
      if (run.status === "starting" || run.status === "running" || run.status === "winding-down") {
        throw new Error(`Subagents that are still working cannot be resumed; this one is ${run.status}.`);
      }
      if (run.status === "completed" && !input.message) {
        throw new Error("A completed subagent needs a message saying what to do next.");
      }

      const settings = await this.settings();
      const timeoutSeconds = input.timeout ?? settings.defaultTimeout;
      const timeoutMs = timeoutSeconds === 0 ? null : timeoutSeconds * 1000;
      const now = Date.now();

      // A run stopped while still queued (never spawned) can be re-queued as a fresh start.
      if (!run.threadId) {
        if (!run.launch) throw new Error("This subagent never attached a worker thread.");
        if (input.message) {
          run.task = `${run.task}\n\nNew instructions from your owner:\n${input.message}`;
        }
        run.status = "queued";
        run.queuedAt = this.nextQueuedAt(now);
        run.admittedAt = null;
        run.deadline = null;
        run.graceDeadline = null;
        run.notices = [];
        run.timeoutMs = timeoutMs;
        run.error = null;
        run.cleanupPending = false;
        run.pendingResume = null;
        run.awaitingDispatch = null;
        run.spawnAttempts = 0;
        run.sinceSeq = 0;
        run.outputCheck = null;
        run.outputWarning = null;
        run.continuation = null;
        run.restatementRequested = false;
        run.statusSummary = "Queued to start.";
        run.summaryUpdatedAt = now;

        const claimed = this.enqueue(run, settings);
        const claimedSelf = claimed.find(candidate => candidate.id === run.id);
        for (const other of claimed) {
          if (other.id === run.id) continue;
          void this.launch(other, { inline: false }).catch(cause =>
            this.bb.log.warn(`Subagent background launch ${other.id}: ${String(cause)}`),
          );
        }
        if (claimedSelf) {
          return this.spawnWorkerLocked(this.get(run.id), { inline: true });
        }
        return this.get(run.id);
      }

      const child = await this.bb.sdk.threads.get({ threadId: run.threadId });
      if (child.deletedAt) throw new Error("The worker thread was deleted; it cannot be resumed.");

      const previous = run.status;
      run.pendingResume = { previous, message: input.message ?? null };
      run.status = "queued";
      run.queuedAt = this.nextQueuedAt(now);
      run.admittedAt = null;
      run.deadline = null;
      run.graceDeadline = null;
      run.notices = [];
      run.timeoutMs = timeoutMs;
      run.statusSummary = "Queued to resume.";
      run.summaryUpdatedAt = now;

      const claimed = this.enqueue(run, settings);
      const claimedSelf = claimed.find(candidate => candidate.id === run.id);
      for (const other of claimed) {
        if (other.id === run.id) continue;
        void this.launch(other, { inline: false }).catch(cause =>
          this.bb.log.warn(`Subagent background launch ${other.id}: ${String(cause)}`),
        );
      }
      if (claimedSelf) {
        return this.deliverResumeLocked(this.get(run.id), { inline: true });
      }
      return this.get(run.id);
    });
  }

  async reconcile() {
    for (const run of this.query("json_extract(data, '$.model') IS NULL", [], 100)) {
      if (this.disposed) return;
      await this.serial(run.id, () => this.hydrateExecution(this.get(run.id))).catch(cause =>
        this.bb.log.warn(`Subagent ${run.id}: ${String(cause)}`),
      );
    }
    const activeAndPending = this.query(
      `(json_extract(data, '$.control') = 'agent' AND (json_extract(data, '$.status') IN (${WORKING_SQL}) OR json_extract(data, '$.cleanupPending') = 1)) OR json_array_length(data, '$.notifications') > 0`,
    );
    this.reindex(activeAndPending);
    for (const run of activeAndPending) {
      if (this.disposed) return;
      if (
        (run.control === "agent" && (isWorking(run) || run.cleanupPending)) ||
        run.notifications.length
      ) {
        await this.serial(run.id, () => this.reconcileOne(this.get(run.id))).catch(cause =>
          this.bb.log.warn(`Subagent ${run.id}: ${String(cause)}`),
        );
      }
    }
    if (!this.disposed) {
      await this.drainAll().catch(cause => this.bb.log.warn(`Subagent queue drain: ${String(cause)}`));
    }
  }

  async dispose() {
    this.disposed = true;
    this.pendingDrains.clear();
    await this.summaries.dispose();
    await Promise.allSettled(this.locks.values());
  }
}

export { compareQueueOrder };
